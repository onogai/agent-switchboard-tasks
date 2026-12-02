#!/usr/bin/env bash
# Run ONLY in the dedicated Lima test VM. Never against production Docker.
set -euo pipefail
umask 077
mode="${1:---full}"
[[ "$#" -le 1 && ( "$mode" == --full || "$mode" == --smoke ) ]] || { echo "Usage: $0 [--full|--smoke]" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE_PIN="90c7fa297ee459ba936a2a1c84194841b3cc43db"
: "${TASKS_EXPECTED_SHA:?Set TASKS_EXPECTED_SHA to the exact Tasks test commit}"
: "${TASKS_LOG_DIR:?Set TASKS_LOG_DIR to a new directory outside both checkouts}"
CORE=""
if [[ "$mode" == --full ]]; then
  : "${TASKS_CORE_CHECKOUT:?Set TASKS_CORE_CHECKOUT to the clean accepted Core checkout}"
  CORE="$(cd "$TASKS_CORE_CHECKOUT" && pwd)"
fi
[[ "${TASKS_DISPOSABLE_DOCKER:-}" == 1 ]] || { echo 'Explicit disposable opt-in required'; exit 2; }
[[ "$(hostname -s)" == lima-switchboard-test ]] || { echo 'Refusing host other than lima-switchboard-test'; exit 2; }
[[ "$(id -u)" != 0 && "$(id -g)" != 0 && "$(uname -m)" == aarch64 ]] || { echo 'Requires non-root ARM64 Linux'; exit 2; }
for cmd in git docker python3 openssl timeout tee; do command -v "$cmd" >/dev/null || { echo "Missing prerequisite: $cmd"; exit 2; }; done
python3 -c 'import sys; assert sys.version_info >= (3,12), "Python 3.12+ required"'
endpoint="$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')"
[[ "$endpoint" == unix://* && ( -z "${DOCKER_HOST:-}" || "$DOCKER_HOST" == "$endpoint" ) ]] || { echo 'Refusing remote Docker endpoint'; exit 2; }
case "$(docker info --format '{{.Architecture}}')" in aarch64|arm64) ;; *) echo 'Docker daemon is not ARM64'; exit 2;; esac
unset DOCKER_DEFAULT_PLATFORM
[[ "$(git -C "$ROOT" rev-parse HEAD)" == "$TASKS_EXPECTED_SHA" && -z "$(git -C "$ROOT" status --porcelain)" ]] || { echo 'Tasks revision/cleanliness mismatch'; exit 2; }
if [[ "$mode" == --full ]]; then
  [[ "$(git -C "$CORE" rev-parse HEAD)" == "$CORE_PIN" && -z "$(git -C "$CORE" status --porcelain)" ]] || { echo 'Core revision/cleanliness mismatch'; exit 2; }
fi
[[ "$TASKS_LOG_DIR" == /* && ! -e "$TASKS_LOG_DIR" ]] || { echo 'Use a fresh absolute log directory outside both checkouts'; exit 2; }
case "$TASKS_LOG_DIR/" in "$ROOT/"*) echo 'Log directory must be outside checkout'; exit 2;; esac
if [[ "$mode" == --full ]]; then
  case "$TASKS_LOG_DIR/" in "$CORE/"*) echo 'Log directory must be outside Core checkout'; exit 2;; esac
fi
mkdir -m 700 "$TASKS_LOG_DIR"
LOG="$TASKS_LOG_DIR"
export PYTHONDONTWRITEBYTECODE=1
if [[ "$mode" == --full ]]; then export TASKS_CORE_CHECKOUT="$CORE"; fi
baseline_networks="$(docker network ls --format '{{.ID}} {{.Name}}' | sort)"
empty_daemon(){
  local containers volumes networks
  containers="$(docker ps -aq)" || return 1
  volumes="$(docker volume ls -q)" || return 1
  networks="$(docker network ls --format '{{.ID}} {{.Name}}' | sort)" || return 1
  [[ -z "$containers" && -z "$volumes" && "$networks" == "$baseline_networks" && "$networks" != *agent-switchboard_default* ]]
}
{
  echo "Mode: $mode"; echo "Tasks SHA: $TASKS_EXPECTED_SHA"
  if [[ "$mode" == --full ]]; then echo "Core SHA: $CORE_PIN"; fi
  uname -m; python3 --version; docker version --format 'Docker {{.Server.Version}} {{.Server.Arch}}'; docker compose version
  echo 'Initial Docker inventory (names only):'
  docker ps -a --format '{{.Names}}'; docker volume ls -q; docker network ls --format '{{.Name}}'
} | tee "$LOG/environment.log"
empty_daemon || { echo 'Docker daemon is not empty; no cleanup or tests performed'; exit 2; }
# Verify actual native base images before builds. Codex native installation is
# also checked by the standalone suite; do not use QEMU/amd64 override.
for image in node:22.16.0-bookworm-slim postgres:17.12-bookworm; do
  docker pull --platform linux/arm64 "$image" >> "$LOG/environment.log" 2>&1
  arch="$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')"
  echo "$image $arch" | tee -a "$LOG/environment.log"
  [[ "$arch" == linux/arm64 ]] || exit 2
done
fail=0
stage(){
  local name="$1"; shift
  echo "=== $name ==="
  set +e
  "$@" 2>&1 | tee "$LOG/$name.log"
  local status=("${PIPESTATUS[@]}")
  set -e
  local rc="${status[0]}"
  if [[ "${status[1]}" != 0 ]]; then rc=1; fi
  printf '%s exit=%s\n' "$name" "$rc" | tee -a "$LOG/results.log"
  if [[ "$rc" != 0 ]]; then fail=1; fi
}
unit(){
  git -C "$ROOT" archive HEAD | docker run --rm -i --platform linux/arm64 \
    --user "$(id -u):$(id -g)" -e HOME=/tmp node:22.16.0-bookworm-slim \
    sh -ec 'mkdir /tmp/tasks; cd /tmp/tasks; tar xf -; npm ci --include=dev --no-audit --no-fund; npm run check; npm run build; npm test'
}
cd "$ROOT"
stage unit unit
if ! grep -Eq '^# pass ([89]|[1-9][0-9]+)$' "$LOG/unit.log" || ! grep -q '^# skipped 0$' "$LOG/unit.log"; then
  echo 'unit mandatory test count/skip check failed' | tee -a "$LOG/results.log"; fail=1
fi
stage standalone bash "$ROOT/tests/standalone.sh" "$mode"
expected_standalone=(
  'PASS dedicated Worker credential and isolated secret mounts'
  'PASS exact approved MCP catalog'
  'PASS list_jobs scheduled and standalone discovery'
  'PASS existing Worker artifacts and fresh/resumed native session via MCP'
  'PASS ephemeral Codex helper outside persistent state'
  'PASS compiled production images exclude test and development files'
  'PASS restricted-role authentication failure'
  'PASS automatic Queue startup'
  'PASS automatic Worker readiness'
)
if [[ "$mode" == --full ]]; then
  expected_standalone+=(
    'PASS standalone startup'
    'PASS real lost claim_job acknowledgement'
    'PASS real lost complete_job acknowledgement'
    'PASS real lost fail_job acknowledgement'
    'PASS real pg-boss 12.0.0 -> 12.40.0 schema 26 -> 48'
    'PASS cross-database denial'
    'PASS shutdown during committed claim never launches Runner'
    'PASS graceful Worker stop/restart during execution without recovery marker'
    'PASS heartbeat loss cancels Runner; native retry and unrelated job resume automatically'
    'PASS settlement DB backend disconnected before commit'
  )
else
  expected_standalone+=('PASS standalone smoke (functional checks only; fault injection and migration not run)')
fi
for expected in "${expected_standalone[@]}"; do
  if ! grep -Fq "$expected" "$LOG/standalone.log"; then echo "Missing mandatory evidence: $expected" | tee -a "$LOG/results.log"; fail=1; fi
done
if [[ "$mode" == --smoke ]]; then
  echo "core-e2e SKIPPED (smoke mode)" | tee -a "$LOG/results.log"
elif empty_daemon; then
  for i in 1; do
    if ! empty_daemon; then
      echo "core-e2e-$i BLOCKED: residual Docker resources" | tee -a "$LOG/results.log"; fail=1; break
    fi
    stage "core-e2e-$i" python3 -B "$ROOT/tests/core-e2e.py"
    for expected in 'PASS managed artifact update' 'PASS candidate fenced and automatic claims after managed update' 'PASS fresh managed automatic startup and persistent pause' 'PASS reconciled legacy journal inert and never recreated' 'PASS managed legacy recovery removal upgrade preserves data and operator pauses' 'PASS fresh managed artifact installation without manual mkdir' 'PASS ephemeral Codex helper outside persistent state' 'PASS offline restore and explicit resume' 'PASS failed update, real snapshot restore' 'PASS independent external worker quiesced' 'PASS old external attempt rejected' 'PASS interrupted restore after mutation' 'PASS explicit post-restore approval' 'Ran 1 test'; do
      if ! grep -Fq "$expected" "$LOG/core-e2e-$i.log"; then echo "Missing core-e2e-$i evidence: $expected" | tee -a "$LOG/results.log"; fail=1; fi
    done
  done
else
  echo 'core-e2e BLOCKED: standalone left Docker resources; no global cleanup performed' | tee -a "$LOG/results.log"; fail=1
fi
if ! empty_daemon; then
  echo 'Cleanup incomplete: inspect only recorded test resources; no prune performed' | tee -a "$LOG/results.log"; fail=1
fi
{
  echo 'Final Docker inventory (names only):'
  docker ps -a --format '{{.Names}}'; docker volume ls -q; docker network ls --format '{{.Name}}'
} | tee -a "$LOG/environment.log"
printf 'SUITE_EXIT=%s\n' "$fail" | tee -a "$LOG/results.log"
echo "Private logs: $LOG"
exit "$fail"
