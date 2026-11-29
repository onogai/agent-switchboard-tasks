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
cleanup(){ dc down >/dev/null 2>&1 || true; if [[ "$db_created" == 1 ]]; then docker rm -f "$db" >/dev/null 2>&1 || true; fi; if [[ "$network_created" == 1 ]]; then docker network rm "$SWITCHBOARD_ADDONS_NETWORK" >/dev/null 2>&1 || true; fi; rm -rf -- "$SWITCHBOARD_ADDON_STATE"; }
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
# Startup failure with the real DB stopped, then automatic recovery.
docker stop "$db" >/dev/null
dc build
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
