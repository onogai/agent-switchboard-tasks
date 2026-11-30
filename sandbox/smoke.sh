#!/usr/bin/env bash
# Real Codex sandbox, no model, OAuth, secrets, network or production mounts.
set -euo pipefail
cd "$(dirname "$0")/.."
image="${1:?Usage: bash sandbox/smoke.sh WORKER_IMAGE}"
uid="$(id -u)"
gid="$(id -g)"
[[ "$uid" != 0 && "$gid" != 0 ]]
docker run --rm -i --user "$uid:$gid" --network none --read-only \
  --tmpfs /tmp --tmpfs "/codex:mode=0700,uid=$uid,gid=$gid" \
  --tmpfs "/artifacts:mode=0700,uid=$uid,gid=$gid" \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --security-opt apparmor=codex-security-container \
  --security-opt "seccomp=$PWD/sandbox/codex-security-seccomp.json" \
  -e CODEX_HOME=/codex -e HOME=/tmp --entrypoint /bin/sh "$image" -es <<'SH'
work=/artifacts/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/0/workspace
mkdir -p "$work"
cd "$work"
codex sandbox --permission-profile :workspace --cd "$work" -- /bin/sh -ec '
  printf "<b>Sandbox write OK</b>" > report.html
  if (printf forbidden > /artifacts/outside.txt) 2>/dev/null; then
    echo "Unexpected write outside workspace" >&2
    exit 1
  fi
'
test "$(cat report.html)" = '<b>Sandbox write OK</b>'
test ! -e /artifacts/outside.txt
# Exercise the bundled hook on the actual file, without calling Telegram.
node -e 'console.log(JSON.stringify({tool_name:"mcp__switchboard__telegram_send",cwd:process.cwd(),tool_input:{destination:"test",parse_mode:"HTML",text:"@file:report.html"}}))' |
  node /app/file-artifact-hook.mjs |
  node -e 'const a=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput.updatedInput;if(a.text!=="<b>Sandbox write OK</b>"||a.destination!=="test"||a.parse_mode!=="HTML")process.exit(1)'
echo 'PASS real Codex nested sandbox write and file hook'
SH
