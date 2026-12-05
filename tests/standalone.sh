#!/usr/bin/env bash
set -Eeuo pipefail
mode="${1:---full}"
[[ "$#" -le 1 && ( "$mode" == --full || "$mode" == --smoke ) ]] || { echo "Usage: $0 [--full|--smoke]" >&2; exit 2; }
trap 'printf "Standalone failed at line %s (exit %s)\n" "$LINENO" "$?" >&2' ERR
cd "$(dirname "$0")/.."
[[ "${TASKS_DISPOSABLE_DOCKER:-}" == 1 && "$(id -u)" != 0 ]] || { echo 'Requires explicitly opted-in disposable non-root Docker host'; exit 1; }
# Disposable test host must support the same AppArmor policy as production.
sudo -n apparmor_parser -r sandbox/codex-security.apparmor
# Own every resource through a random name and private temp state.
export COMPOSE_PROJECT_NAME="tasks-ci-$(openssl rand -hex 6)"
export SWITCHBOARD_ADDON_INSTANCE="$COMPOSE_PROJECT_NAME"
export SWITCHBOARD_ADDONS_NETWORK="$COMPOSE_PROJECT_NAME-net"
fixture_root="$(mktemp -d)"
export SWITCHBOARD_ADDON_STATE="$fixture_root/state"
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
export SWITCHBOARD_POSTGRES_HOST="$COMPOSE_PROJECT_NAME-db" SWITCHBOARD_POSTGRES_PORT=5432
export SWITCHBOARD_POSTGRES_DB="sb_$(openssl rand -hex 16)"
export SWITCHBOARD_POSTGRES_USER="$SWITCHBOARD_POSTGRES_DB"
db="$SWITCHBOARD_POSTGRES_HOST"
dc(){ timeout --foreground -k 10s 600s docker compose -f compose.addon.yaml -f compose.ci.yaml "$@" </dev/null; }
wait_queue(){
  for i in $(seq 1 120); do
    local id
    id="$(dc ps -q tasks)"
    if [[ -n "$id" ]] && timeout --foreground -k 2s 8s docker exec "$id" node -e 'fetch("http://127.0.0.1:8776/health",{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' </dev/null >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Queue did not recover within readiness deadline" >&2; return 1
}
network_created=0; db_created=0; fault_container=""
cleanup(){ local rc=$?; if [[ "$rc" != 0 ]]; then echo "Standalone failed, sanitized Tasks diagnostics:" >&2; dc logs --no-color --tail=50 tasks 2>/dev/null || true; if [[ -n "$fault_container" ]]; then docker logs --tail=30 "$fault_container" 2>/dev/null || true; fi; fi; if [[ -n "$fault_container" ]]; then docker rm -fv "$fault_container" >/dev/null 2>&1 || true; fi; dc down -v >/dev/null 2>&1 || true; if [[ "$db_created" == 1 ]]; then docker rm -fv "$db" >/dev/null 2>&1 || true; fi; if [[ "$network_created" == 1 ]]; then docker network rm "$SWITCHBOARD_ADDONS_NETWORK" >/dev/null 2>&1 || true; fi; rm -rf -- "$fixture_root"; }
trap cleanup EXIT
umask 077
mkdir -p "$SWITCHBOARD_ADDON_STATE"/{secrets,runtime,stepcodexhome/sessions,stepcodexhome/archived_sessions,stepartifacts}
for name in pgpassword mcptoken multisteptoken; do openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/$name"; done
printf '%s\n' 'disposable-fixture-core-token-not-production' > "$SWITCHBOARD_ADDON_STATE/secrets/coretoken"
openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/admintoken"
chmod 600 "$SWITCHBOARD_ADDON_STATE/secrets/admintoken"
adminfile="$SWITCHBOARD_ADDON_STATE/admin"
openssl rand -hex 32 > "$adminfile"
# Official image reads the secret as root then drops to postgres. Mount only to the fixture.
docker network create "$SWITCHBOARD_ADDONS_NETWORK" >/dev/null; network_created=1
docker create --name "$db" --network "$SWITCHBOARD_ADDONS_NETWORK" --mount "type=bind,src=$adminfile,dst=/run/secrets/admin,readonly" -e POSTGRES_PASSWORD_FILE=/run/secrets/admin postgres:17.12-bookworm >/dev/null; db_created=1
docker start "$db" >/dev/null
for i in $(seq 1 60); do
  if docker exec -u postgres "$db" pg_isready -q -h /var/run/postgresql -U postgres && docker exec -u postgres "$db" psql -XAt -U postgres -c 'select 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
# Test-only cluster administrator, no secret in arguments or output.
{
  printf "CREATE ROLE %s LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD '" "$SWITCHBOARD_POSTGRES_USER"
  tr -d '\n' < "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
  printf "';\nCREATE DATABASE %s OWNER %s;\n" "$SWITCHBOARD_POSTGRES_DB" "$SWITCHBOARD_POSTGRES_USER"
  printf 'REVOKE CONNECT,TEMP ON DATABASE postgres,template1 FROM PUBLIC;\nREVOKE CONNECT,TEMP ON DATABASE %s FROM PUBLIC;\n' "$SWITCHBOARD_POSTGRES_DB"
} | docker exec -i -u postgres "$db" psql -Xq -v ON_ERROR_STOP=1 -U postgres >/dev/null 2>&1
# Match Core's network sameuser policy.
docker exec -u postgres "$db" sh -ec 'printf "%s\n" "local all postgres trust" "host sameuser all 0.0.0.0/0 scram-sha-256" "host sameuser all ::/0 scram-sha-256" "host all all 0.0.0.0/0 reject" "host all all ::/0 reject" > "$PGDATA/pg_hba.conf"; pg_ctl reload -D "$PGDATA"' >/dev/null
dc config --quiet
dc build
# Verify the actual images can load code as the non-root host UID even when
# Git checkout used umask 077. No database or external credentials needed.
for service in tasks tasksstepworker; do
  image="$COMPOSE_PROJECT_NAME-$service"
  docker run --rm --user "$HOST_UID:$HOST_GID" --entrypoint node "$image" --check "$([[ "$service" == tasksstepworker ]] && echo /app/executor.js || echo /app/server.js)"
done
echo 'PASS non-root runtime source readability'
# Inspect the actual default production stages, not merely test images.
for dockerfile in Dockerfile Dockerfile.runner; do
  prod="$COMPOSE_PROJECT_NAME-prod-$([[ "$dockerfile" == Dockerfile ]] && echo queue || echo runner)"
  docker build --target runtime -f "$dockerfile" -t "$prod" .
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
import {buildCodexToolOverrides,preflightNativeAppPolicy,switchboardMcpRuntime} from '/app/codex-tool-overrides.js';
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
  --tmpfs /tmp --tmpfs "/codex:mode=0700,uid=$HOST_UID,gid=$HOST_GID" \
  --tmpfs "/artifacts:mode=0700,uid=$HOST_UID,gid=$HOST_GID" \
  --mount "type=bind,src=$SWITCHBOARD_ADDON_STATE/secrets/coretoken,dst=/run/secrets/coretoken,readonly" \
  --cap-drop ALL --security-opt no-new-privileges:true --security-opt apparmor=codex-security-container \
  --security-opt "seccomp=$PWD/sandbox/codex-security-seccomp.json" \
  -e CODEX_HOME=/codex -e HOME=/tmp --entrypoint /bin/sh "$step_image" -es <<'SH'
test ! -e /app/fake-multi-step-codex
test -r /etc/codex/requirements.toml
test -r /run/secrets/coretoken
echo 'Checking managed credential denial in real read-only sandbox'
mkdir /artifacts/workspace
codex sandbox --permission-profile :read-only --include-managed-config --cd /artifacts/workspace -- /bin/sh -ec '
  test -r /etc/passwd
  if cat /run/secrets/coretoken >/dev/null 2>&1; then exit 1; fi
'
echo 'PASS real Codex sandbox denies private credential reads'
# A token-bearing process outside the nested sandbox must not expose its
# environment through procfs. Use only a disposable fixture, never real auth.
SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production sleep 60 &
probe_pid=$!
trap 'kill "$probe_pid" 2>/dev/null || true' EXIT
grep -aFq 'SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production' "/proc/$probe_pid/environ"
codex sandbox --permission-profile :read-only --include-managed-config --cd /artifacts/workspace -- /bin/sh -ec '
  if grep -aFq "SWITCHBOARD_MCP_TOKEN=disposable-procfs-probe-not-production" "/proc/$1/environ" 2>/dev/null; then exit 1; fi
' sh "$probe_pid"
echo 'PASS real Codex sandbox cannot read token-bearing outer process environment'
SH
docker image rm "$step_image" >/dev/null
echo 'PASS compiled production images exclude test and development files' 
# Actual auth failure against the running restricted-role database. Keep both
# credentials private and verify sanitized output.
cp "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE/valid-password"
openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
# Detached run + Docker wait avoids a stuck Compose attach process on failure.
fault_container="$COMPOSE_PROJECT_NAME-auth-probe"
echo 'Checking wrong-password startup (bounded)'
timeout --foreground -k 5s 30s docker compose -f compose.addon.yaml -f compose.ci.yaml run -d --no-deps --name "$fault_container" tasks node server.js </dev/null >/dev/null
status="$(timeout --foreground -k 5s 30s docker wait "$fault_container" </dev/null)"
docker logs "$fault_container" > "$SWITCHBOARD_ADDON_STATE/auth-failure.log" 2>&1
if grep -Fq -f "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE/auth-failure.log" || grep -Fq -f "$SWITCHBOARD_ADDON_STATE/valid-password" "$SWITCHBOARD_ADDON_STATE/auth-failure.log"; then
  echo 'Credential disclosed in startup error'; exit 1
fi
if [[ "$status" != 1 ]] || ! grep -q 'Tasks startup/runtime:' "$SWITCHBOARD_ADDON_STATE/auth-failure.log"; then
  printf 'Wrong-password probe failed: expected exit=1 and sanitized application diagnostic; actual exit=%s\n' "$status" >&2
  # Only print after the credential check above passed. No shell xtrace or SQL.
  tail -n 40 "$SWITCHBOARD_ADDON_STATE/auth-failure.log" >&2
  exit 1
fi
docker rm -fv "$fault_container" >/dev/null
fault_container=""
cat "$SWITCHBOARD_ADDON_STATE/valid-password" > "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
rm "$SWITCHBOARD_ADDON_STATE/valid-password" "$SWITCHBOARD_ADDON_STATE/auth-failure.log"
echo 'PASS restricted-role authentication failure and sanitized startup'
if [[ "$mode" == --full ]]; then
# Startup failure with the real DB stopped, then automatic recovery.
echo 'Checking startup failure with PostgreSQL stopped'
docker stop "$db" >/dev/null
dc up -d --no-deps tasks
queue_id="$(dc ps -aq tasks)"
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
dc restart tasks
wait_queue
echo 'PASS queue recovery after startup outage'
fi
dc up -d --wait --wait-timeout 180
dc exec -T tasks node executor-control.js status | grep 'Job claims: enabled'
# Check the two credentials against the real HTTP routes, without printing them.
dc exec -T tasks node --input-type=module -e '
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
dc exec -T tasksstepworker sh -ec 'test ! -e /run/secrets/pgpassword; test ! -e /run/secrets/mcptoken; test ! -e /run/secrets/workertoken; test -r /run/secrets/multisteptoken; test -r /run/secrets/coretoken; test -d /codex; test -d /artifacts'
dc exec -T tasks sh -ec 'test ! -e /codex; test -d /codex-sessions; test -d /codex-archived-sessions; test -d /artifacts; ! touch /artifacts/read-only-probe 2>/dev/null; ! touch /codex-sessions/read-only-probe 2>/dev/null'
echo 'PASS dedicated Worker credential and isolated secret mounts'
dc exec -T tasks node /app/tests/task-smoke.js
dc exec -T tasks node /app/tests/usage-smoke.js
if grep -R -Fq -f "$SWITCHBOARD_ADDON_STATE/secrets/coretoken" "$SWITCHBOARD_ADDON_STATE/stepartifacts"; then
  echo "Core credential leaked into job artifacts"; exit 1
fi
test "$(find "$SWITCHBOARD_ADDON_STATE/stepartifacts" -name metadata.json | wc -l)" -eq 13
test "$(find "$SWITCHBOARD_ADDON_STATE/stepartifacts" -name final.json | wc -l)" -eq 12
dc exec -T tasks node executor-control.js pause
dc exec -T tasks node /app/tests/operator-smoke.js seed
dc restart tasks
wait_queue
dc exec -T tasks node /app/tests/operator-smoke.js verify
dc exec -T tasks node executor-control.js resume
echo 'PASS single Task runtime and usage'
