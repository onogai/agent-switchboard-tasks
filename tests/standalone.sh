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
wait_executor(){
  local id="$1" started
  for i in $(seq 1 40); do
    started="$(docker inspect -f '{{.State.StartedAt}}' "$id")"
    if [[ "$(docker inspect -f '{{.State.Running}}' "$id")" == true ]] && docker logs --since "$started" "$id" 2>&1 | grep -q 'Worker ready'; then return 0; fi
    sleep 1
  done
  echo 'Worker did not start in current process lifecycle' >&2; return 1
}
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
mkdir -p "$SWITCHBOARD_ADDON_STATE"/{secrets,codexhome/sessions,codexhome/archived_sessions,artifacts,runtime,stepcodexhome/sessions,stepcodexhome/archived_sessions,stepartifacts}
for name in pgpassword mcptoken workertoken multisteptoken admintoken; do openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/$name"; done
printf '%s\n' 'disposable-fixture-core-token-not-production' > "$SWITCHBOARD_ADDON_STATE/secrets/coretoken"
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
for service in tasks tasksworker; do
  image="$COMPOSE_PROJECT_NAME-$service"
  docker run --rm --user "$HOST_UID:$HOST_GID" --entrypoint node "$image" --check "$([[ "$service" == tasksworker ]] && echo /app/worker.js || echo /app/server.js)"
done
echo 'PASS non-root runtime source readability'
# Inspect the actual default production stages, not merely test images.
for dockerfile in Dockerfile Dockerfile.runner; do
  prod="$COMPOSE_PROJECT_NAME-prod-$([[ "$dockerfile" == Dockerfile ]] && echo queue || echo runner)"
  docker build --target runtime -f "$dockerfile" -t "$prod" .
  docker run --rm --user "$HOST_UID:$HOST_GID" --entrypoint sh "$prod" -ec 'test ! -e /app/tests; test ! -e /app/smoke.js; test ! -e /app/fake-codex; test ! -d /app/node_modules/typescript; test ! -d /app/node_modules/@types/node; test -z "$(find /app -maxdepth 1 -name "*.ts" -print -quit)"; for f in /app/*.js; do node --check "$f"; done'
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
import {buildCodexToolOverrides,preflightNativeAppPolicy} from '/app/codex-tool-overrides.js';
const home=mkdtempSync('/codex/apps-policy-');
const config=join(home,'config.toml');
// Provide a syntactically valid, disabled transport; the probe never invokes it.
const writeConfig=body=>writeFileSync(config,'[mcp_servers.switchboard]\ncommand="/bin/true"\nenabled=false\n'+body);
const app='connector_947e0d954944416db111db556030eea6';
const probe=()=>preflightNativeAppPolicy({binary:'codex',home,cwd:home,deadline:Date.now()+20000,
  signal:new AbortController().signal,overrides:buildCodexToolOverrides(['codex_apps.google_calendar.search_events'])});
try{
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
    bash sandbox/smoke.sh "$prod"
  fi
  docker image rm "$prod" >/dev/null
done
# Test the real pinned Codex sandbox with the exact managed deny-read policy
# on dummy mounted credentials. No actual model call or account is required.
step_image="$COMPOSE_PROJECT_NAME-prod-step"
docker build --target multi-step-runtime -f Dockerfile.runner -t "$step_image" .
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
echo 'Checking managed credential denial in real writable workspace sandbox'
codex sandbox --permission-profile :workspace --include-managed-config --cd /artifacts/workspace -- /bin/sh -ec '
  printf ok > probe.txt
  if cat /run/secrets/coretoken >/dev/null 2>&1; then exit 1; fi
'
test "$(cat /artifacts/workspace/probe.txt)" = ok
echo 'PASS real Codex sandbox denies private credential reads'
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
dc exec -T tasks node queue-control.js status | grep 'Queue execution: enabled'
dc exec -T tasksworker node executor-control.js status | grep 'Local executor: enabled'
# Check the two credentials against the real HTTP routes, without printing them.
dc exec -T tasks node --input-type=module -e '
import assert from "node:assert/strict"; import {readFileSync} from "node:fs";
const m=readFileSync(process.env.MCP_TOKEN_FILE,"utf8").trim(), w=readFileSync(process.env.WORKER_TOKEN_FILE,"utf8").trim();
assert.notEqual(m,w);
const post=async(path,token,data={})=>fetch("http://127.0.0.1:8776"+path,{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(data)});
assert.equal((await post("/mcp",w)).status,401);
for(const op of ["claim","heartbeat","complete","fail"])assert.equal((await post("/worker/"+op,m)).status,401);
for(const op of ["create_job","upsert_task","list_tasks","get_job","list_jobs","get_job_artifact"])assert.equal((await post("/worker/"+op,w)).status,404);
assert.equal((await post("/worker/claim",w)).status,200);
assert.equal((await post("/worker/heartbeat",w,{})).status,400);
'
dc exec -T tasksworker sh -ec 'test ! -e /run/secrets/pgpassword; test ! -e /run/secrets/mcptoken; test -r /run/secrets/workertoken; test ! -e /run/secrets/coretoken; test ! -e /run/secrets/multisteptoken'
dc exec -T tasksstepworker sh -ec 'test ! -e /run/secrets/pgpassword; test ! -e /run/secrets/mcptoken; test ! -e /run/secrets/workertoken; test -r /run/secrets/multisteptoken; test -r /run/secrets/coretoken; test -d /codex; test -d /artifacts'
dc exec -T tasks sh -ec 'test ! -e /codex; test -d /codex-sessions; test -d /codex-archived-sessions; test -d /artifacts; ! touch /artifacts/read-only-probe 2>/dev/null; ! touch /codex-sessions/read-only-probe 2>/dev/null'
echo 'PASS dedicated Worker credential and isolated secret mounts'
# Deliberate pause persists, but an existing attempt can still drain.
drain_job="$(dc exec -T tasks node /app/tests/ack-smoke.js seed sentinel)"
dc exec -T tasks node gate-smoke.js claim "$drain_job"
dc exec -T tasks node queue-control.js disable
dc restart tasks
wait_queue
dc exec -T tasks node gate-smoke.js
dc exec -T tasks node gate-smoke.js settle "$drain_job"
dc exec -T tasks node queue-control.js enable
dc exec -T tasks node smoke.js --fresh-queue
dc exec -T tasks node /app/tests/multi-step-smoke.js
dc exec -T tasks node /app/tests/usage-smoke.js
# Fresh agent invocations have separate persistent logs; failed attempts retain theirs.
# Feedback: 5 metadata, 4 final. Chollometro: 8 metadata, 8 final
# (success, two analysis rejections, four delivery rejections, ACK rejection).
test "$(find "$SWITCHBOARD_ADDON_STATE/stepartifacts" -name metadata.json | wc -l)" -eq 13
test "$(find "$SWITCHBOARD_ADDON_STATE/stepartifacts" -name final.json | wc -l)" -eq 12
echo 'PASS automatic Queue startup, persistent pause and active settlement'
# Do not allow the fixture manual Jobs to reach either worker.
dc exec -T tasks node queue-control.js disable
dc exec -T tasks node multi-step-control.js disable
dc exec -T tasks node /app/tests/operator-smoke.js seed
dc restart tasks
wait_queue
dc exec -T tasks node /app/tests/operator-smoke.js verify
dc exec -T tasks node queue-control.js enable
dc exec -T tasks node multi-step-control.js enable
dc exec -T tasksworker node --check auth.js
dc exec -T tasksworker sh -ec 'test -w /codex/tmp; ln -s /app/worker.js /codex/tmp/snapshot-helper; test -L /codex/tmp/snapshot-helper'
test ! -L "$SWITCHBOARD_ADDON_STATE/codexhome/tmp/snapshot-helper"
echo 'PASS ephemeral Codex helper outside persistent state'
dc exec -T tasksworker codex --version
dc exec -T tasksworker codex exec --help >/dev/null
# Worker starts enabled but waits for readiness without a manual enable.
# Legacy tmpfs intent is ignored. Test a persistent deliberate pause too.
dc exec -T tasksworker touch /codex/enable-executor
dc exec -T tasksworker node executor-control.js disable
dc restart tasksworker
wait_executor "$(dc ps -q tasksworker)"
dc exec -T tasksworker node executor-control.js status | grep 'disabled'
dc exec -T tasksworker node executor-control.js enable
waiting_job="$(dc exec -T tasks node /app/tests/ack-smoke.js seed sentinel)"
sleep 5
dc exec -T tasks node /app/tests/ack-smoke.js check sentinel "$waiting_job"
dc exec -T tasksworker touch /codex/test-login-ready
# Codex account alone is not enough: wait for explicit MCP not_ready.
for i in $(seq 1 20); do
  if dc logs --no-color tasksworker 2>&1 | grep -q 'Runner readiness: switchboard_mcp_oauth_unavailable'; then break; fi
  sleep 1
done
dc logs --no-color tasksworker 2>&1 | grep 'Runner readiness: switchboard_mcp_oauth_unavailable'
dc exec -T tasks node /app/tests/ack-smoke.js check sentinel "$waiting_job"
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/worker.paused"
dc exec -T tasksworker touch /codex/test-mcp-ready
for i in $(seq 1 30); do
  if dc exec -T tasks node /app/tests/ack-smoke.js check complete_job "$waiting_job" >/dev/null 2>&1; then break; fi
  sleep 1
done
dc exec -T tasks node /app/tests/ack-smoke.js check complete_job "$waiting_job"
dc restart tasksworker
wait_executor "$(dc ps -q tasksworker)"
dc exec -T tasks node executor-smoke.js
dc exec -T tasksworker sh -c 'test "$(find /artifacts -name metadata.json | wc -l)" -eq 5'
echo 'PASS automatic Worker readiness and idle restart (Codex login and Switchboard MCP OAuth)'
# Idle polling must neither write a journal nor request /health from Executor.
# An independent healthcheck is still part of the Queue service.
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
runtime_before="$(find "$SWITCHBOARD_ADDON_STATE/runtime" -printf '%f %s %T@\n' | sort)"
sleep 5
test "$runtime_before" = "$(find "$SWITCHBOARD_ADDON_STATE/runtime" -printf '%f %s %T@\n' | sort)"
if [[ "$mode" == --smoke ]]; then
  echo 'PASS standalone smoke (functional checks only; fault injection and migration not run)'
  exit 0
fi
ack(){ dc exec -T tasks node /app/tests/ack-smoke.js "$@"; }
# Real DB outage while Codex is running. Native retry is allowed, but only
# after the first invocation has finished and the lease has expired.
job="$(dc exec -T tasks node outage-job-smoke.js seed)"
[[ "$job" =~ ^[0-9a-f-]{36}$ ]]
for i in $(seq 1 30); do
  if grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl" 2>/dev/null; then break; fi
  sleep 1
done
grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl"
docker stop -t 0 "$db" >/dev/null
for i in $(seq 1 25); do
  if [[ -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json" ]]; then break; fi
  sleep 1
done
python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); assert m["status"]=="failed" and "Cancelled" in m["summary"]' "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
dc exec -T tasksworker node executor-control.js status | grep 'enabled'
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
docker start "$db" >/dev/null
wait_queue
sentinel="$(ack seed sentinel)"
ack wait complete_job "$sentinel"
ack wait retried "$job"
test -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/1/metadata.json"
dc exec -T tasks node outage-job-smoke.js stale "$job"
echo 'PASS heartbeat loss cancels Runner; native retry and unrelated job resume automatically'
dc exec -T tasks node queue-control.js disable
dc exec -T tasks node availability-smoke.js seed
docker stop "$db" >/dev/null
dc exec -T tasks node availability-smoke.js down
docker start "$db" >/dev/null
dc exec -T tasks node availability-smoke.js recover
dc restart tasks
wait_queue
dc up -d --wait --wait-timeout 180
dc exec -T tasks node gate-smoke.js
dc exec -T tasks node availability-smoke.js recover
echo 'PASS standalone startup, queue, Worker, gate, idle outage and restart checks'

# Lost responses before/after real DB operations. No compensating settlement
# or manual recovery. The independent sentinel completes in the same process.
dc stop tasksworker
dc exec -T tasks node queue-control.js enable
for mode in before after; do
  for tool in claim_job complete_job fail_job; do
    job="$(ack seed "$tool")"
    [[ "$job" =~ ^[0-9a-f-]{36}$ ]]
    fault_container="$COMPOSE_PROJECT_NAME-fault-$mode-$tool"
    dc run -d --no-deps --name "$fault_container" -e "TEST_DROP_TOOL=$tool" -e "TEST_DROP_MODE=$mode" tasksworker node /app/tests/ack-proxy.js >/dev/null
    wait_executor "$fault_container"
    for i in $(seq 1 40); do
      if docker exec "$fault_container" test -f /tmp/dropped-ack 2>/dev/null && docker logs "$fault_container" 2>&1 | grep -q "Executor $tool not confirmed"; then break; fi
      sleep 1
    done
    docker exec "$fault_container" test -f /tmp/dropped-ack
    docker logs "$fault_container" 2>&1 | grep "Executor $tool not confirmed"
    sentinel="$(ack seed sentinel)"
    ack wait complete_job "$sentinel"
    # No extra health requests from the actual Executor (proxy records them).
    docker exec "$fault_container" test ! -e /tmp/health-request
    test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
    if [[ "$mode" == after && "$tool" == claim_job ]]; then
      test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job"
      ack wait fail_job "$job"
      test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job"
    elif [[ "$mode" == before && "$tool" != claim_job ]]; then
      ack wait fail_job "$job"
      test -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
    elif [[ "$tool" == fail_job ]]; then
      ack wait fail_job "$job"
      test -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
    else
      ack wait complete_job "$job"
      test -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
    fi
    test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job/1"
    docker exec "$fault_container" node executor-control.js status | grep 'enabled'
    echo "PASS real lost $tool acknowledgement ($mode commit); unrelated job completed"
    docker rm -fv "$fault_container" >/dev/null
    fault_container=""
  done
done
# Graceful stop while a committed claim response is still in flight.
job="$(ack seed claim_job)"
fault_container="$COMPOSE_PROJECT_NAME-fault-shutdown-claim"
dc run -d --no-deps --name "$fault_container" -e TEST_DROP_TOOL=claim_job -e TEST_DROP_MODE=hold tasksworker node /app/tests/ack-proxy.js >/dev/null
for i in $(seq 1 100); do
  if docker exec "$fault_container" test -f /tmp/held-claim 2>/dev/null; then break; fi
  sleep 0.1
done
docker exec "$fault_container" test -f /tmp/held-claim
docker stop "$fault_container" >/dev/null
test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job"
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
docker rm -fv "$fault_container" >/dev/null
fault_container=""
dc up -d --no-deps tasksworker
wait_executor "$(dc ps -q tasksworker)"
sentinel="$(ack seed sentinel)"
ack wait complete_job "$sentinel"
ack wait fail_job "$job"
test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job"
dc stop tasksworker
echo 'PASS shutdown during committed claim never launches Runner'
# Real settlement transaction interrupted before commit. Preserve the existing
# PostgreSQL backend fault, but require ordinary processing to resume.
echo 'Checking settlement interrupted before commit'
job="$(ack seed precommit)"
dc up -d --no-deps tasksworker
wait_executor "$(dc ps -q tasksworker)"
for i in $(seq 1 30); do
  if grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl" 2>/dev/null; then break; fi
  sleep 1
done
grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl"
ack check claim_job "$job"
sql(){ docker exec -u postgres "$db" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d "$SWITCHBOARD_POSTGRES_DB" -c "$1"; }
docker exec -u postgres -e PGAPPNAME=tasks-ci-settlement-lock "$db" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d "$SWITCHBOARD_POSTGRES_DB" -c "BEGIN; SELECT id FROM pgboss.job WHERE name='tasks2' AND id='$job' FOR UPDATE; SELECT pg_sleep(60); ROLLBACK;" > "$SWITCHBOARD_ADDON_STATE/lock.log" 2>&1 &
locker_process=$!
locker=""
for i in $(seq 1 20); do
  locker="$(sql "SELECT pid FROM pg_stat_activity WHERE application_name='tasks-ci-settlement-lock' AND wait_event='PgSleep'")"
  [[ "$locker" =~ ^[0-9]+$ ]] && break
  sleep 0.2
done
[[ "$locker" =~ ^[0-9]+$ ]]
blocked=""
for i in $(seq 1 200); do
  blocked="$(sql "SELECT pid FROM pg_stat_activity WHERE usename='$SWITCHBOARD_POSTGRES_USER' AND $locker = ANY(pg_blocking_pids(pid)) AND query ~* 'update' AND query ~* 'completed'")"
  [[ "$blocked" =~ ^[0-9]+$ ]] && break
  sleep 0.15
done
[[ "$blocked" =~ ^[0-9]+$ ]]
[[ "$(sql "SELECT pg_terminate_backend($blocked,5000)")" == t ]]
[[ "$(sql "SELECT pg_terminate_backend($locker,5000)")" == t ]]
wait "$locker_process" || true
sentinel="$(ack seed sentinel)"
ack wait complete_job "$sentinel"
ack wait fail_job "$job"
test -s "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job/1"
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
echo 'PASS settlement DB backend disconnected before commit; native expiration and unrelated job'
# Terminate during execution: old attempt is left to pg-boss, Docker restart
# can process unrelated jobs without operator acknowledgement.
job="$(ack seed shutdown)"
for i in $(seq 1 30); do
  if grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl" 2>/dev/null; then break; fi
  sleep 1
done
grep -q thread.started "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/events.jsonl"
dc stop tasksworker
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"
sentinel="$(ack seed sentinel)"
dc up -d --no-deps tasksworker
wait_executor "$(dc ps -q tasksworker)"
ack wait complete_job "$sentinel"
ack wait fail_job "$job"
echo 'PASS graceful Worker stop/restart during execution without recovery marker'
# Kernel process lock prevents another worker from sharing the local state.
dc exec -T tasksworker sh -ec 'if flock -n /runtime/worker.lock true; then exit 1; fi'
dc exec -T tasksworker node executor-control.js disable
dc exec -T tasks node queue-control.js disable
test ! -e "$SWITCHBOARD_ADDON_STATE/runtime/inflight.json"

# Actual historical package, separate restricted DB and credential. The
# historical source version is a candidate; fail rather than fake a schema
# advancement if it is unavailable or unsupported by 12.40.0.
dc down -v
old_db="$SWITCHBOARD_POSTGRES_DB"
export SWITCHBOARD_POSTGRES_DB="sb_$(openssl rand -hex 16)"
export SWITCHBOARD_POSTGRES_USER="$SWITCHBOARD_POSTGRES_DB"
openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
{
  printf "CREATE ROLE %s LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20 PASSWORD '" "$SWITCHBOARD_POSTGRES_USER"
  tr -d '\n' < "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
  printf "';\nCREATE DATABASE %s OWNER %s;\nREVOKE CONNECT,TEMP ON DATABASE %s FROM PUBLIC;\n" "$SWITCHBOARD_POSTGRES_DB" "$SWITCHBOARD_POSTGRES_USER" "$SWITCHBOARD_POSTGRES_DB"
} | docker exec -i -u postgres "$db" psql -Xq -v ON_ERROR_STOP=1 -U postgres >/dev/null 2>&1
# The local fixture admin is only used to observe version and test isolation.
version(){ docker exec -u postgres "$db" psql -XAt -U postgres -d "$SWITCHBOARD_POSTGRES_DB" -c 'SELECT version FROM pgboss.version'; }
id="$(dc run --rm -T --no-deps tasks sh -ec 'npm install --prefix /tmp/historical --no-audit --no-fund pg-boss@12.0.0 >&2; node tests/schema-upgrade.js seed')"
[[ "$id" =~ ^[0-9a-f-]{36}$ ]]
before="$(version)"
dc run --rm -T --no-deps tasks node tests/schema-upgrade.js upgrade "$id"
after="$(version)"
[[ "$before" =~ ^[0-9]+$ && "$after" =~ ^[0-9]+$ && "$after" -gt "$before" ]]
echo "PASS real pg-boss 12.0.0 -> 12.40.0 schema $before -> $after"
# Use the application role and credentials to prove cross-database denial.
dc run --rm -T --no-deps -e "CROSS_DB=$old_db" tasks node --input-type=module -e 'import {createRequire} from "node:module"; import {databaseConfig} from "./db-config.js"; import assert from "node:assert/strict"; const req=createRequire(import.meta.resolve("pg-boss")); const {Client}=req("pg"); const c=new Client({...databaseConfig(),database:process.env.CROSS_DB}); await assert.rejects(()=>c.connect(),e=>e.code==="28000"||e.code==="42501"); await c.end();'
echo 'PASS cross-database denial'
