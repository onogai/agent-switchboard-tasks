#!/usr/bin/env bash
# Explicit one-time privileged operation on a trusted host checkout.
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(id -u)" == 0 ]] || { echo 'Run sudo ./prepare_host.sh on the Docker host' >&2; exit 1; }
command -v apparmor_parser >/dev/null || { echo 'AppArmor parser is required' >&2; exit 1; }
[[ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" == Y ]] || { echo 'Host AppArmor is not enabled' >&2; exit 1; }
install -m 0644 sandbox/codex-security.apparmor /etc/apparmor.d/codex-security-container
apparmor_parser -r /etc/apparmor.d/codex-security-container
grep -Fxq 'codex-security-container (enforce)' /sys/kernel/security/apparmor/profiles
# Standard AppArmor service loads /etc/apparmor.d at boot.
if command -v systemctl >/dev/null && systemctl cat apparmor.service >/dev/null 2>&1; then
    systemctl enable apparmor.service
fi
sha256sum /etc/apparmor.d/codex-security-container
echo 'Tasks host AppArmor profile loaded in enforce mode'
