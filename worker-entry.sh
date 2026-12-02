#!/bin/sh
set -eu
# One local Worker owns the Codex home and artifacts for its lifetime.
exec flock -n -F /runtime/worker.lock node /app/worker.js
