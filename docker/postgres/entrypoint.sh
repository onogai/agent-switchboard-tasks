#!/bin/bash
set -euo pipefail
# PGDATA is the inner directory of the retained image-volume bind.
marker=/var/lib/postgresql/data/.initialized
if [[ -e "$marker" || -L "$marker" ]]; then
    [[ -f "$marker" && ! -L "$marker" && -f "$PGDATA/PG_VERSION" && "$(cat "$PGDATA/PG_VERSION")" == 17 ]] || {
        echo 'Retained Tasks database is missing or incompatible' >&2; exit 1;
    }
elif [[ -d "$PGDATA" && -n "$(ls -A "$PGDATA")" ]]; then
    echo 'Incomplete PostgreSQL initialization; retain state and inspect before explicit correction' >&2
    exit 1
fi
# The official entrypoint needs the trust exception for an empty bootstrap
# password. The actual hba_file is fixed in the image CMD for BOTH servers.
exec /usr/local/bin/docker-entrypoint.sh "$@"
