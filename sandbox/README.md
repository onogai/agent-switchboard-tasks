# Codex nested sandbox profiles

Vendored without modification from https://github.com/openai/codex-security/tree/f07b54bcdea0a1eb36303e4dca739da04e5e1c9f/docker . Apache-2.0 license is included. Upstream Git blob IDs:

- codex-security.apparmor: 3513cf7dfe579a20d3686e8ff87b56e981351a29
- codex-security-seccomp.json: 07b63b2521c456505d1b549e1154bec81a25c452

These profiles intentionally permit namespace/mount operations required by unprivileged Bubblewrap. Retain non-root, cap_drop ALL, no-new-privileges, read-only root and restricted mounts. Only tasksstepworker uses them. Review upstream changes before updating; do not fetch mutable profiles during deployment. See main README for one-time host provisioning.
