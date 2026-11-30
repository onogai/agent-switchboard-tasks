#!/usr/bin/env bash
# Run from this installed Tasks checkout on the Switchboard Docker host.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
source_dir="$root/source"
name="$(python3 - "$root" <<'PY'
import json,sys,re
from pathlib import Path
root=Path(sys.argv[1])
info=json.loads((root/"installation.json").read_text())
name=info["instance"]
if info.get("addon_id")!="tasks" or name!=root.name or not re.fullmatch(r"[a-z][a-z0-9-]{0,29}",name):
    raise SystemExit("Not an installed Tasks instance")
print(name)
PY
)"
core="$(cd "$root/../.." && pwd -P)/switchboard"
for fence in "$root/lifecycle/postgres-recovery.json" "$root/postgres-recovery.json"; do
  if [[ -e "$fence" || -L "$fence" ]]; then
    echo 'Core recovery is required; local recovery cannot clear it.'
    python3 - "$fence" "$core" "$name" <<'PY'
import json,sys,shlex
f,core,name=sys.argv[1:]
data=json.load(open(f))
phase=data.get("phase")
if phase=="restore-in-progress":
    print("Inspect interrupted restore and retained data before continuing.")
elif phase in ("offline-ready","resume-authorized"):
    print(shlex.join([core,"addon","resume-restore",name]+(["--retry"] if phase=="resume-authorized" else [])))
else:
    print(shlex.join([core,"addon","recover-update",name]))
PY
    exit 1
  fi
done
get_container(){
  local ids
  ids="$(docker ps -aq --filter "label=com.docker.compose.project=switchboard-addon-$name" --filter "label=com.docker.compose.service=$1" --filter "label=com.docker.compose.project.working_dir=$source_dir")"
  [[ "$ids" =~ ^[a-f0-9]{12,64}$ ]] || { echo "Expected exactly one installed $1 container" >&2; return 1; }
  printf '%s\n' "$ids"
}
queue="$(get_container tasks)"
worker="$(get_container tasksworker)"
recovery_status(){
  docker exec "$queue" node queue-control.js recovery-status
}
status="$(recovery_status)" || { echo 'Failed to query local recovery status; no containers changed.' >&2; exit 1; }
case "$status" in
  none) echo 'No actionable local recovery; no containers changed.'; exit 0 ;;
  required) ;;
  *) echo 'Unexpected local recovery status; no containers changed.' >&2; exit 1 ;;
esac
docker exec "$queue" node queue-control.js status
echo 'Previous operation (IDs and reason only):'
cat "$root/state/runtime/inflight.json"; echo
echo 'Review the Job, its attempt and external effects before acknowledging.'
read -r -p "Type $name to confirm reconciliation and resume automatic operation: " answer
[[ "$answer" == "$name" ]] || { echo 'Recovery cancelled'; exit 1; }
status="$(recovery_status)" || { echo 'Failed to recheck local recovery status; no containers changed.' >&2; exit 1; }
[[ "$status" == required ]] || { echo 'Recovery state changed; no containers changed.' >&2; exit 1; }
docker stop "$worker" >/dev/null
docker exec "$queue" node queue-control.js recover --yes
docker start "$worker" >/dev/null
echo 'Recovery acknowledged. Automatic execution resumes subject to readiness and explicit pauses.'
