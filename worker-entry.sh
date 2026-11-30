#!/bin/sh
set -eu
# Never take the live-worker lock for a previous unresolved attempt. This
# lets Queue reject external claims immediately after a crash, even before
# Worker startup. Recovery is acknowledged only with Worker stopped.
if [ -e /runtime/inflight.json ] || [ -L /runtime/inflight.json ]; then
  exec node /app/worker.js
fi
exec flock -n -F /runtime/worker.lock node /app/worker.js
