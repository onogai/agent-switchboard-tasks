#!/bin/sh
set -eu
cd "$(dirname "$0")"
test -f switchboard_shared/deployment.py || { echo 'Initialize switchboard_shared submodule first' >&2; exit 1; }
exec python3 -B deploy.py --standalone
