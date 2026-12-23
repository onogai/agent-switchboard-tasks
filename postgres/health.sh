#!/bin/bash
set -euo pipefail
test -f /var/lib/postgresql/data/.initialized
umask 077
passfile="$(mktemp /tmp/tasks-pgpass.XXXXXXXX)"
trap 'rm -f "$passfile"' EXIT
printf '127.0.0.1:5432:tasks:tasks:%s\n' "$(cat /run/secrets/pgpassword)" > "$passfile"
PGPASSFILE="$passfile" PGCONNECT_TIMEOUT=3 psql -X -w -qAt -h 127.0.0.1 -U tasks -d tasks -c 'SELECT 1' 2>/dev/null | grep -qx 1
