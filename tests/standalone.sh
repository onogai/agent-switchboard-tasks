#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "${TASKS_DISPOSABLE_DOCKER:-}" == 1 && "$(id -u)" != 0 ]] || { echo 'Requires explicitly opted-in disposable non-root Docker host'; exit 1; }
# Own every resource through a random name and private temp state.
export COMPOSE_PROJECT_NAME="tasks-ci-$(openssl rand -hex 6)"
export SWITCHBOARD_ADDON_INSTANCE="$COMPOSE_PROJECT_NAME"
export SWITCHBOARD_ADDONS_NETWORK="$COMPOSE_PROJECT_NAME-net"
export SWITCHBOARD_ADDON_STATE="$(mktemp -d)"
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
export SWITCHBOARD_POSTGRES_HOST="$COMPOSE_PROJECT_NAME-db" SWITCHBOARD_POSTGRES_PORT=5432
export SWITCHBOARD_POSTGRES_DB="sb_$(openssl rand -hex 16)"
export SWITCHBOARD_POSTGRES_USER="$SWITCHBOARD_POSTGRES_DB"
db="$SWITCHBOARD_POSTGRES_HOST"
dc(){ docker compose -f compose.addon.yaml -f compose.ci.yaml "$@"; }
network_created=0; db_created=0
cleanup(){ dc down -v >/dev/null 2>&1 || true; if [[ "$db_created" == 1 ]]; then docker rm -fv "$db" >/dev/null 2>&1 || true; fi; if [[ "$network_created" == 1 ]]; then docker network rm "$SWITCHBOARD_ADDONS_NETWORK" >/dev/null 2>&1 || true; fi; rm -rf -- "$SWITCHBOARD_ADDON_STATE"; }
trap cleanup EXIT
umask 077
mkdir -p "$SWITCHBOARD_ADDON_STATE"/{secrets,codexhome,artifacts}
for name in pgpassword mcptoken runnertoken; do openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/$name"; done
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
# Actual auth failure against the running restricted-role database. Keep both
# credentials private and verify sanitized output.
cp "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE/valid-password"
openssl rand -hex 32 > "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
status=0
timeout 30s docker compose -f compose.addon.yaml -f compose.ci.yaml run --rm -T --no-deps tasks node server.mjs > "$SWITCHBOARD_ADDON_STATE/auth-failure.log" 2>&1 || status=$?
test "$status" -eq 1
grep -q 'Tasks startup/runtime:' "$SWITCHBOARD_ADDON_STATE/auth-failure.log"
if grep -Fq -f "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword" "$SWITCHBOARD_ADDON_STATE/auth-failure.log" || grep -Fq -f "$SWITCHBOARD_ADDON_STATE/valid-password" "$SWITCHBOARD_ADDON_STATE/auth-failure.log"; then
  echo 'Credential disclosed in startup error'; exit 1
fi
cat "$SWITCHBOARD_ADDON_STATE/valid-password" > "$SWITCHBOARD_ADDON_STATE/secrets/pgpassword"
rm "$SWITCHBOARD_ADDON_STATE/valid-password" "$SWITCHBOARD_ADDON_STATE/auth-failure.log"
echo 'PASS restricted-role authentication failure and sanitized startup'
# Startup failure with the real DB stopped, then automatic recovery.
docker stop "$db" >/dev/null
dc up -d --no-deps tasks
sleep 5
if dc exec -T tasks node -e 'fetch("http://127.0.0.1:8776/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then echo 'Unexpected healthy startup without DB'; exit 1; fi
docker start "$db" >/dev/null
dc up -d --wait --wait-timeout 180
dc exec -T tasks node gate-smoke.mjs
dc exec -T tasks node queue-control.mjs enable
dc exec -T tasks node smoke.mjs --fresh-queue
dc exec -T tasksrunner node --check auth.mjs
dc exec -T tasksrunner codex --version
dc exec -T tasksrunner codex exec --help >/dev/null
# Legacy restored marker must not authorize execution.
dc exec -T tasksrunner touch /codex/enable-executor
dc restart tasksrunner
dc exec -T tasksexecutor node runner-gate-smoke.mjs
dc exec -T tasksrunner touch /tmp/switchboard-tasks-runner-enabled
dc exec -T tasks node executor-smoke.mjs
dc exec -T tasksrunner sh -c 'test "$(find /artifacts -name metadata.json | wc -l)" -eq 4'
# Real DB outage while Codex is running. Wait for proof the child started.
job="$(dc exec -T tasks node outage-job-smoke.mjs seed)"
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
# Runner connection abort must cancel the synthetic process, not report clean success.
node -e 'const m=require(process.argv[1]);if(m.status!=="failed"||!m.summary.includes("Cancelled"))process.exit(1)' "$SWITCHBOARD_ADDON_STATE/artifacts/$job/0/metadata.json"
dc exec -T tasksrunner node auth.mjs disable
docker start "$db" >/dev/null
for i in $(seq 1 60); do
  if dc exec -T tasks node -e 'fetch("http://127.0.0.1:8776/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then break; fi
  sleep 1
done
dc exec -T tasks node outage-job-smoke.mjs recover "$job"
test ! -e "$SWITCHBOARD_ADDON_STATE/artifacts/$job/1"
dc exec -T tasksrunner node auth.mjs disable
dc exec -T tasks node queue-control.mjs disable
dc exec -T tasks node availability-smoke.mjs seed
docker stop "$db" >/dev/null
dc exec -T tasks node availability-smoke.mjs down
docker start "$db" >/dev/null
dc exec -T tasks node availability-smoke.mjs recover
dc restart tasks
dc up -d --wait --wait-timeout 180
dc exec -T tasks node gate-smoke.mjs
dc exec -T tasks node availability-smoke.mjs recover
echo 'PASS standalone startup, queue, executor, gate, idle outage and restart checks'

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
id="$(dc run --rm -T --no-deps tasks sh -ec 'npm install --prefix /tmp/historical --no-audit --no-fund pg-boss@12.0.0 >&2; node tests/schema-upgrade.mjs seed')"
[[ "$id" =~ ^[0-9a-f-]{36}$ ]]
before="$(version)"
dc run --rm -T --no-deps tasks node tests/schema-upgrade.mjs upgrade "$id"
after="$(version)"
[[ "$before" =~ ^[0-9]+$ && "$after" =~ ^[0-9]+$ && "$after" -gt "$before" ]]
echo "PASS real pg-boss 12.0.0 -> 12.40.0 schema $before -> $after"
# Use the application role and credentials to prove cross-database denial.
dc run --rm -T --no-deps -e "CROSS_DB=$old_db" tasks node --input-type=module -e 'import {createRequire} from "node:module"; import {databaseConfig} from "./db-config.mjs"; import assert from "node:assert/strict"; const req=createRequire(import.meta.resolve("pg-boss")); const {Client}=req("pg"); const c=new Client({...databaseConfig(),database:process.env.CROSS_DB}); await assert.rejects(()=>c.connect(),e=>e.code==="28000"||e.code==="42501"); await c.end();'
echo 'PASS cross-database denial'
