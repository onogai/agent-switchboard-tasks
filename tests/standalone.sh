#!/usr/bin/env bash
set -Eeuo pipefail
mode="${1:---full}"
[[ "$#" -le 1 && ( "$mode" == --full || "$mode" == --smoke ) ]] || { echo "Usage: $0 [--full|--smoke]" >&2; exit 2; }
trap 'printf "Standalone failed at line %s (exit %s)\n" "$LINENO" "$?" >&2' ERR
cd "$(dirname "$0")/.."
[[ "${TASKS_DISPOSABLE_DOCKER:-}" == 1 && "$(id -u)" != 0 ]] || { echo 'Requires explicitly opted-in disposable non-root Docker host'; exit 1; }
# Host is prepared once by the operator. The installer probes enforce mode.
[[ -z "$(docker ps -aq)" && -z "$(docker volume ls -q)" ]] || { echo 'Disposable daemon must be empty'; exit 1; }
umask 077
export SWITCHBOARD_ADDON_INSTANCE_NAME="tasksci$(openssl rand -hex 5)"
export COMPOSE_PROJECT_NAME="$SWITCHBOARD_ADDON_INSTANCE_NAME"
export SWITCHBOARD_NETWORK="$COMPOSE_PROJECT_NAME-net"
fixture_root="$(mktemp -d)"
export SWITCHBOARD_ADDON_STATE_DIR="$fixture_root/state"
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
api="$SWITCHBOARD_ADDON_INSTANCE_NAME"; worker="${api}worker"
export CORE_MCP_URL="http://$api:8769/mcp"
rendered="$fixture_root/test-compose.yaml"
dc(){ timeout --foreground -k 10s 600s docker compose --project-directory "$PWD" --project-name "$api" --env-file /dev/null -f "$rendered" "$@" </dev/null; }
wait_queue(){
  for i in $(seq 1 120); do
    local id
    id="$(dc ps -q "$api")"
    if [[ -n "$id" ]] && timeout --foreground -k 2s 8s docker exec "$id" node -e 'fetch("http://127.0.0.1:8776/health",{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' </dev/null >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Queue did not recover within readiness deadline" >&2; return 1
}
fault_container=""
cleanup(){
  local rc=$?
  if [[ "$rc" != 0 && -f "$rendered" ]]; then
    echo 'Standalone failed; sanitized Tasks diagnostics:' >&2
    dc logs --no-color --tail=40 tasksdb "$api" "$worker" 2>/dev/null || true
  fi
  if [[ -n "$fault_container" ]]; then docker rm -fv "$fault_container" >/dev/null 2>&1 || true; fi
  if [[ -f "$rendered" ]]; then dc down -v >/dev/null 2>&1 || true; fi
  if docker network inspect "$SWITCHBOARD_NETWORK" >/dev/null 2>&1; then docker network rm "$SWITCHBOARD_NETWORK" >/dev/null 2>&1 || true; fi
  rm -rf -- "$fixture_root"
  [[ -z "$(docker ps -aq)" && -z "$(docker volume ls -q)" ]] || { echo 'Fixture cleanup incomplete'; exit 1; }
}
trap cleanup EXIT
mkdir -p "$SWITCHBOARD_ADDON_STATE_DIR/secrets"
printf '%s\n' 'disposable-fixture-core-token-not-production' > "$SWITCHBOARD_ADDON_STATE_DIR/secrets/coretoken"
# Render only test image targets; topology, initialization and credentials
# remain the native deployment contract. The first install is unmodified.
python3 -B -c 'import os,deploy; print(deploy.render(os.environ,True).replace("target: runtime","target: test"))' > "$rendered"
./install_standalone.sh
# Actual Docker refusal for a nonexistent profile, without altering the host.
if docker run --rm --network none --user "$HOST_UID:$HOST_GID" --read-only \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt "apparmor=tasks-ci-nonexistent-$(openssl rand -hex 8)" \
  node:22.16.0-bookworm-slim true > "$fixture_root/profile-error.log" 2>&1; then
  echo 'Missing AppArmor profile unexpectedly accepted'; exit 1
fi
grep -qi 'apparmor' "$fixture_root/profile-error.log"
echo 'PASS Docker rejects nonexistent AppArmor profile (host profile unchanged)'
db="$(dc ps -q tasksdb)"
[[ -n "$db" ]]
docker exec "$db" /usr/local/bin/health.sh
docker exec "$db" psql -XAt -w -U postgres -d postgres -c "SELECT rolsuper AND rolpassword IS NULL FROM pg_authid WHERE rolname='postgres'" | grep -qx t
docker exec "$db" psql -XAt -w -U postgres -d postgres -c "SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AND rolpassword LIKE 'SCRAM-SHA-256%' FROM pg_authid WHERE rolname='tasks'" | grep -qx t
docker exec "$db" psql -XAt -w -U postgres -d postgres -c "SELECT pg_get_userbyid(datdba)='tasks' FROM pg_database WHERE datname='tasks'" | grep -qx t
docker exec "$db" psql -XAt -w -U postgres -d postgres -c "SELECT current_setting('hba_file')='/etc/tasks/pg_hba.conf' AND NOT EXISTS (SELECT 1 FROM pg_hba_file_rules WHERE error IS NOT NULL OR (type LIKE 'host%' AND auth_method='trust'))" | grep -qx t
if docker exec "$db" psql -XAt -w -h 127.0.0.1 -U postgres -d postgres -c 'SELECT 1' >/dev/null 2>&1; then
    echo 'Administrator unexpectedly reached database via TCP'; exit 1
fi
echo 'PASS native PostgreSQL bootstrap, role privileges, HBA and actual application authentication'
test ! -e "$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgadminpassword"
dc config --quiet
dc build
for service in "$api" "$worker"; do
  image="$COMPOSE_PROJECT_NAME-$service"
  docker run --rm --user "$HOST_UID:$HOST_GID" --entrypoint node "$image" --check "$([[ "$service" == "$worker" ]] && echo /app/executor.js || echo /app/server.js)"
done
echo 'PASS non-root runtime source readability'
# Inspect the actual default production stages, not merely test images.
for dockerfile in Dockerfile Dockerfile.runner; do
  prod="$COMPOSE_PROJECT_NAME-prod-$([[ "$dockerfile" == Dockerfile ]] && echo queue || echo runner)"
  docker build --target runtime -f "docker/$dockerfile" -t "$prod" .
  docker run --rm --user "$HOST_UID:$HOST_GID" --entrypoint sh "$prod" -ec 'test ! -e /app/tests; test ! -e /app/smoke.js; test ! -e /app/fake-multi-step-codex; test ! -d /app/node_modules/typescript; test ! -d /app/node_modules/@types/node; test -z "$(find /app -maxdepth 1 -name "*.ts" -print -quit)"; for f in /app/*.js; do node --check "$f"; done'
  if [[ "$dockerfile" == Dockerfile.runner ]]; then
    # Exercise the pinned real Codex configuration resolver, without account
    # credentials, network, model turns or a fake implementation of TOML merge.
    docker run --rm -i --network none --user "$HOST_UID:$HOST_GID" \
      --read-only --tmpfs /tmp --tmpfs "/codex:mode=0700,uid=$HOST_UID,gid=$HOST_GID" --cap-drop ALL --security-opt no-new-privileges:true \
      --security-opt apparmor=codex-security-container --security-opt "seccomp=$PWD/sandbox/codex-security-seccomp.json" \
      -e HOME=/tmp --entrypoint node "$prod" --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {buildCodexToolOverrides,preflightNativeAppPolicy,switchboardMcpRuntime} from '/app/src/execution/codex-tool-overrides.js';
const home=mkdtempSync('/codex/apps-policy-');
const config=join(home,'config.toml');
// Provide a syntactically valid, disabled transport; the probe never invokes it.
const writeConfig=body=>writeFileSync(config,'[mcp_servers.switchboard]\ncommand="/bin/true"\nenabled=false\n'+body);
const app='connector_947e0d954944416db111db556030eea6';
const probe=()=>preflightNativeAppPolicy({binary:'codex',home,cwd:home,deadline:Date.now()+20000,
  signal:new AbortController().signal,overrides:buildCodexToolOverrides(['codex_apps.google_calendar.search_events'])});
try{
  // Exercise the real pinned CLI parser with a completely fresh Codex home.
  const token='dummy-ci-only-bearer-token-not-production';
  const runtime=switchboardMcpRuntime(['fixture_read'],'http://mcp:8767/mcp',token);
  const result=spawnSync('codex',[...runtime.overrides,'mcp','get','switchboard','--json'],{
    cwd:home,env:{PATH:process.env.PATH,HOME:'/tmp',CODEX_HOME:home,...runtime.env},
    encoding:'utf8',timeout:15000,maxBuffer:65536
  });
  assert.equal(result.status,0,'Pinned Codex must accept the managed MCP configuration');
  assert(!result.stdout.includes(token)&&!result.stderr.includes(token),'Codex disclosed the fixture credential');
  const resolved=JSON.parse(result.stdout);
  const serialized=JSON.stringify(resolved);
  assert(serialized.includes('http://mcp:8767/mcp'));
  assert(serialized.includes('SWITCHBOARD_MCP_TOKEN'));
  console.log('PASS pinned Codex resolves managed local Bearer MCP without persistent config');
  writeConfig('[features]\napps=false\n');
  try{await probe();}catch(error){
    // Fixture has no credentials; show startup diagnostics only in this test.
    const diagnostic=spawnSync('codex',[...buildCodexToolOverrides(['codex_apps.google_calendar.search_events']),'app-server'],{
      cwd:home,env:{...process.env,CODEX_HOME:home},input:JSON.stringify({id:1,method:'initialize',params:{clientInfo:{name:'diagnostics',version:'1.0'},capabilities:{experimentalApi:true}}})+'\n',
      encoding:'utf8',timeout:5000,maxBuffer:65536
    });
    console.error('Fixture Codex startup:',diagnostic.status,diagnostic.signal,diagnostic.stderr);
    throw error;
  }
  writeConfig('[apps.connector_other]\nenabled=true\n');
  await assert.rejects(probe,/Conflicting native App/);
  writeConfig('[apps.'+app+'.tools.create_event]\nenabled=true\n');
  await assert.rejects(probe,/Conflicting Calendar tool/);
  writeConfig('[apps.'+app+'.tools.read_event]\nenabled=true\n');
  await assert.rejects(probe,/Conflicting Calendar tool/);
  writeConfig('[apps.'+app+'.tools.create_event]\nenabled=false\n');
  await probe();
  console.log('PASS actual Codex merged Apps policy and conflict rejection');
}finally{rmSync(home,{recursive:true,force:true});}
JS
  fi
  if [[ "$dockerfile" == Dockerfile ]]; then docker image rm "$prod" >/dev/null; fi
done
# Test the real pinned Codex sandbox with the exact managed deny-read policy
# on dummy mounted credentials. No actual model call or account is required.
step_image="$COMPOSE_PROJECT_NAME-prod-runner"
docker run --rm -i --network none --user "$HOST_UID:$HOST_GID" --read-only \
  --tmpfs /tmp --tmpfs "/connections:mode=0700,uid=$HOST_UID,gid=$HOST_GID" \
  --tmpfs "/artifacts:mode=0700,uid=$HOST_UID,gid=$HOST_GID" \
  --mount "type=bind,src=$SWITCHBOARD_ADDON_STATE_DIR/secrets/coretoken,dst=/run/secrets/coretoken,readonly" \
  --cap-drop ALL --security-opt no-new-privileges:true --security-opt apparmor=codex-security-container \
  --security-opt "seccomp=$PWD/sandbox/codex-security-seccomp.json" \
  -e CODEX_HOME=/connections/a/codex -e HOME=/connections/a/home --entrypoint /bin/sh "$step_image" -es <<'SH'
test ! -e /app/fake-multi-step-codex
test -r /etc/codex/requirements.toml
test -r /run/secrets/coretoken
echo 'Checking managed credential denial in real read-only sandbox'
mkdir -p /connections/a/codex /connections/a/home /connections/b/codex
printf own > /connections/a/codex/canary
printf other > /connections/b/codex/canary
printf control > /tmp/control
ln -s /connections/b/codex/canary /tmp/private-alias
codex sandbox --permission-profile tasks-agent --include-managed-config --cd /tmp -- /bin/sh -ec '
  test "$(cat /tmp/control)" = control
  for path in /connections/a/codex/canary /connections/b/codex/canary /tmp/private-alias /run/secrets/coretoken; do
    if cat "$path" >/dev/null 2>&1; then exit 1; fi
  done
  (printf changed > /connections/a/codex/canary) 2>/dev/null || true
'
test "$(cat /connections/a/codex/canary)" = own
test "$(cat /connections/b/codex/canary)" = other
echo 'PASS real Codex sandbox denies private credential reads'
# A token-bearing process outside the nested sandbox must not expose its
# environment through procfs. Use only a disposable fixture, never real auth.
SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production sleep 60 &
probe_pid=$!
trap 'kill "$probe_pid" 2>/dev/null || true' EXIT
grep -aFq 'SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production' "/proc/$probe_pid/environ"
codex sandbox --permission-profile tasks-agent --include-managed-config --cd /tmp -- /bin/sh -ec '
  if grep -aFq "SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production" "/proc/$1/environ" 2>/dev/null; then exit 1; fi
' sh "$probe_pid"
echo 'PASS real Codex sandbox cannot read token-bearing outer process environment'
SH
docker image rm "$step_image" >/dev/null
echo 'PASS compiled production images exclude test and development files' 
# Actual auth failure against the running restricted-role database. Keep both
# credentials private and verify sanitized output.
cp "$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE_DIR/valid-password"
openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgpassword"
# Detached run + Docker wait avoids a stuck Compose attach process on failure.
fault_container="$COMPOSE_PROJECT_NAME-auth-probe"
echo 'Checking wrong-password startup (bounded)'
timeout --foreground -k 5s 30s docker compose --project-directory "$PWD" --project-name "$api" --env-file /dev/null -f "$rendered" run -d --no-deps --name "$fault_container" "$api" node server.js </dev/null >/dev/null
status="$(timeout --foreground -k 5s 30s docker wait "$fault_container" </dev/null)"
docker logs "$fault_container" > "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log" 2>&1
if grep -Fq -f "$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log" || grep -Fq -f "$SWITCHBOARD_ADDON_STATE_DIR/valid-password" "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log"; then
  echo 'Credential disclosed in startup error'; exit 1
fi
if [[ "$status" != 1 ]] || ! grep -q 'Tasks startup/runtime:' "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log"; then
  printf 'Wrong-password probe failed: expected exit=1 and sanitized application diagnostic; actual exit=%s\n' "$status" >&2
  # Only print after the credential check above passed. No shell xtrace or SQL.
  tail -n 40 "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log" >&2
  exit 1
fi
docker rm -fv "$fault_container" >/dev/null
fault_container=""
cat "$SWITCHBOARD_ADDON_STATE_DIR/valid-password" > "$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgpassword"
rm "$SWITCHBOARD_ADDON_STATE_DIR/valid-password" "$SWITCHBOARD_ADDON_STATE_DIR/auth-failure.log"
echo 'PASS restricted-role authentication failure and sanitized startup'
if [[ "$mode" == --full ]]; then
# Startup failure with the real DB stopped, then automatic recovery.
echo 'Checking startup failure with PostgreSQL stopped'
docker stop "$db" >/dev/null
dc up -d --no-deps "$api"
queue_id="$(dc ps -aq "$api")"
[[ -n "$queue_id" ]]
# Inspect restart count and the sanitized error rather than sampling ExitCode
# while Docker may already have started the next process.
for i in $(seq 1 30); do
  if [[ "$(docker inspect -f '{{.RestartCount}}' "$queue_id")" -gt 0 ]] && docker logs "$queue_id" 2>&1 | grep -q 'Tasks startup/runtime:'; then break; fi
  sleep 1
done
[[ "$(docker inspect -f '{{.RestartCount}}' "$queue_id")" -gt 0 ]]
docker logs "$queue_id" 2>&1 | grep 'Tasks startup/runtime:'
[[ "$(docker inspect -f '{{.State.Health.Status}}' "$queue_id")" != healthy ]]
echo 'PASS startup failure with PostgreSQL stopped'
echo 'Restarting PostgreSQL and waiting for queue recovery'
docker start "$db" >/dev/null
# Reset restart backoff only after DB is available; no gate is enabled.
dc restart "$api"
wait_queue
echo 'PASS queue recovery after startup outage'
fi
dc up -d --wait --wait-timeout 240
dc exec -T "$api" node executor-control.js status | grep 'Job claims: enabled'
# Check the two credentials against the real HTTP routes, without printing them.
dc exec -T "$api" node --input-type=module -e '
import assert from "node:assert/strict"; import {readFileSync} from "node:fs";
const m=readFileSync(process.env.MCP_TOKEN_FILE,"utf8").trim(), w=readFileSync(process.env.EXECUTOR_TOKEN_FILE,"utf8").trim();
assert.notEqual(m,w);
const post=async(path,token,data={})=>fetch("http://127.0.0.1:8776"+path,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(data)});
assert.equal((await post("/mcp",w)).status,401);
for(const op of ["claim","heartbeat","complete","fail"])assert.equal((await post("/executor/"+op,m)).status,401);
for(const op of ["create_job","upsert_task","list_tasks","get_job","list_jobs","get_job_artifact"])assert.equal((await post("/executor/"+op,w)).status,404);
assert.equal((await post("/executor/claim",w)).status,200);
assert.equal((await post("/executor/heartbeat",w,{})).status,400);
'
dc exec -T "$worker" sh -ec 'test ! -e /run/secrets/pgpassword; test ! -e /run/secrets/mcptoken; test ! -e /run/secrets/workertoken; test -r /run/secrets/multisteptoken; test -r /run/secrets/coretoken; test ! -e /codex; test -d /connections; test -d /artifacts'
dc exec -T "$api" sh -ec 'test ! -e /codex; test ! -e /connections; test -r /run/secrets/coretoken; ! touch /run/secrets/coretoken 2>/dev/null; test -d /codex-sessions; test -d /codex-archived-sessions; test -d /artifacts; ! touch /artifacts/read-only-probe 2>/dev/null; ! touch /codex-sessions/read-only-probe 2>/dev/null'
echo 'PASS dedicated Worker credential and isolated secret mounts'
# Provision synthetic OAuth state only in the disposable fake-Codex worker.
fixture_connection="$(dc exec -T "$api" node --input-type=module -e '
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const response=await fetch("http://127.0.0.1:8776/internal/ui/api/connections/create",{method:"POST",headers:{Authorization:"Bearer "+readFileSync(process.env.ADMIN_TOKEN_FILE,"utf8").trim(),"Content-Type":"application/json"},body:JSON.stringify({name:"Task smoke connection",runtime:"codex-cli",auth_type:"chatgpt-oauth"})});
assert(response.ok);
console.log((await response.json()).connection.id);
')"
[[ "$fixture_connection" =~ ^[0-9a-f-]{36}$ ]]
dc exec -T "$worker" node --input-type=module -e '
import {connectionHome} from "/app/src/connections/connection-home.js";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
const home=connectionHome(process.argv[1],true);
writeFileSync(join(home.codex,"auth.json"),JSON.stringify({auth_mode:"chatgpt",tokens:{access_token:"synthetic-test-only",account_id:"fixture-account"}}),{mode:0o600,flag:"wx"});
' "$fixture_connection"
dc exec -T -e "TASK_SMOKE_CONNECTION_ID=$fixture_connection" "$api" node /app/tests/task-smoke.js
dc exec -T "$api" node /app/tests/usage-smoke.js
if grep -R -Fq -f "$SWITCHBOARD_ADDON_STATE_DIR/secrets/coretoken" "$SWITCHBOARD_ADDON_STATE_DIR/stepartifacts"; then
  echo "Core credential leaked into job artifacts"; exit 1
fi
test "$(find "$SWITCHBOARD_ADDON_STATE_DIR/stepartifacts" -name metadata.json | wc -l)" -eq 13
test "$(find "$SWITCHBOARD_ADDON_STATE_DIR/stepartifacts" -name final.json | wc -l)" -eq 12
dc stop "$worker"
dc exec -T "$api" node /app/tests/operator-smoke.js fence
dc start "$worker"
dc exec -T "$api" node executor-control.js pause
dc exec -T "$api" node /app/tests/operator-smoke.js seed
dc restart "$api"
wait_queue
dc exec -T "$api" node /app/tests/operator-smoke.js verify
dc exec -T "$api" node executor-control.js resume
echo 'PASS single Task runtime and usage'
# Compare real fake-agent job/usage/artifact data through MCP before and after
# native redeploy, including when the API no longer contains test files.
agent_snapshot(){
  docker exec -i "$(dc ps -q "$api")" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const token=readFileSync(process.env.MCP_TOKEN_FILE,'utf8').trim();
const job_id=readFileSync('/runtime/agent-fixture-id','utf8');
const c=new Client({name:'retained-agent-fixture',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}));
try{
  const call=async(name,args)=>{const r=await c.callTool({name,arguments:args});assert(!r.isError);return JSON.parse(r.content[0].text);};
  const {job}=await call('get_job',{job_id});
  assert.equal(job.state,'completed');
  assert.deepEqual(job.output.usage,{input_tokens:20,cached_input_tokens:10,output_tokens:4});
  const artifact=await call('get_job_artifact',{job_id,step_index:3,attempt_index:0,artifact:'final'});
  assert.deepEqual(JSON.parse(artifact.text),{changed:true,content:'revised profile'});
  const usage=await call('get_usage_observations',{endpoint:'threads',worker_id:'usage-fixture',account_id:'fixture-account',limit:1});
  assert.equal(usage.observations.length,1);
  console.log(JSON.stringify({job,artifact,usage}));
}finally{await c.close();}
JS
}
agent_snapshot > "$fixture_root/agent-before.json"
# Retained-state check against the actual unmodified package, not only restart.
for name in pgpassword mcptoken admintoken multisteptoken coretoken; do sha256sum "$SWITCHBOARD_ADDON_STATE_DIR/secrets/$name"; done > "$fixture_root/identity.sha256"
dc exec -T "$api" node executor-control.js pause
./install_standalone.sh
sha256sum --status -c "$fixture_root/identity.sha256"
test -f "$SWITCHBOARD_ADDON_STATE_DIR/runtime/multi-step.paused"
agent_snapshot > "$fixture_root/agent-after.json"
cmp -s "$fixture_root/agent-before.json" "$fixture_root/agent-after.json"
echo 'PASS actual retained native redeploy preserves credentials, claim gate, agent history, usage and artifact'
# Corrected retry for missing retained credentials and incompatible database.
secret="$SWITCHBOARD_ADDON_STATE_DIR/secrets/mcptoken"
mv "$secret" "$secret.saved"
if ./install_standalone.sh; then echo 'Missing retained credential accepted'; exit 1; fi
test ! -e "$secret"
mv "$secret.saved" "$secret"
dc stop
marker="$SWITCHBOARD_ADDON_STATE_DIR/postgres/.initialized"
mv "$marker" "$marker.saved"
if ./install_standalone.sh; then echo 'Partial retained bootstrap accepted'; exit 1; fi
test ! -e "$marker"
mv "$marker.saved" "$marker"
version="$SWITCHBOARD_ADDON_STATE_DIR/postgres/pgdata/PG_VERSION"
mv "$version" "$version.saved"
printf '16\n' > "$version"
if ./install_standalone.sh; then echo 'Incompatible retained PostgreSQL accepted'; exit 1; fi
mv "$version.saved" "$version"
./install_standalone.sh
sha256sum --status -c "$fixture_root/identity.sha256"
echo 'PASS retained credential and PG version failures; corrected retry'

# A syntactically valid but wrong password must also fail the actual installer,
# not only a direct API startup. Never repair by changing the database password.
dc stop
secret="$SWITCHBOARD_ADDON_STATE_DIR/secrets/pgpassword"
cp "$secret" "$fixture_root/valid-password"
openssl rand -hex 32 > "$secret"
cp "$secret" "$fixture_root/wrong-password"
if ./install_standalone.sh > "$fixture_root/wrong-redeploy.log" 2>&1; then
  echo 'Native redeploy accepted wrong database credential'; exit 1
fi
if grep -Fq -f "$fixture_root/valid-password" "$fixture_root/wrong-redeploy.log" ||
   grep -Fq -f "$fixture_root/wrong-password" "$fixture_root/wrong-redeploy.log"; then
  echo 'Credential disclosed in native redeploy error'; exit 1
fi
grep -q 'Tasks deployment failed:' "$fixture_root/wrong-redeploy.log"
cmp -s "$secret" "$fixture_root/wrong-password"
test -f "$SWITCHBOARD_ADDON_STATE_DIR/postgres/.initialized"
test -f "$SWITCHBOARD_ADDON_STATE_DIR/runtime/multi-step.paused"
dc stop
cat "$fixture_root/valid-password" > "$secret"
./install_standalone.sh
sha256sum --status -c "$fixture_root/identity.sha256"
test -f "$SWITCHBOARD_ADDON_STATE_DIR/runtime/multi-step.paused"
dc exec -T tasksdb /usr/local/bin/health.sh
dc exec -T "$api" node executor-control.js status | grep 'Job claims: Operator pause'
echo 'PASS wrong database credential rejected by native redeploy; corrected retry'
