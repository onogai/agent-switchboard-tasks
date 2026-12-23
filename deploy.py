"""Tasks-owned database, runner and native deployment."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit

from switchboard_shared import deployment as shared

ROOT = Path(__file__).resolve().parent
SECRETS = ("pgpassword", "mcptoken", "admintoken", "multisteptoken")
DIRECTORIES = ("postgres", "runtime", "stepcodexhome", "stepartifacts",
               "stepcodexhome/sessions", "stepcodexhome/archived_sessions")


def present(path):
    return path.exists() or path.is_symlink()


def prepare_state(state):
    shared.private_directory(state)
    secrets = shared.private_directory(state / "secrets")
    shared.read_bearer(secrets / "coretoken", min_length=32)
    owned_paths = [state / n for n in DIRECTORIES] + [secrets / n for n in SECRETS]
    connections = state / "connections"
    fresh = not any(present(p) for p in [*owned_paths, connections])
    if fresh:
        for directory in DIRECTORIES:
            shared.private_directory(state / directory, create=True)
        for name in SECRETS:
            shared.create_token(secrets / name)
    for directory in DIRECTORIES:
        shared.private_directory(state / directory)
    tokens = [shared.read_bearer(secrets / name, min_length=64) for name in SECRETS]
    if any(not re.fullmatch(r"[A-Za-z0-9_-]{64}", t) for t in tokens) or len(set(tokens)) != 4:
        raise shared.DeploymentError("Invalid or duplicate Tasks credential")
    pg = state / "postgres"
    marker, data = pg / ".initialized", pg / "pgdata"
    if present(marker):
        shared.private_file(marker)
        if marker.read_text() != "17\n":
            raise shared.DeploymentError("Invalid PostgreSQL initialization marker")
        shared.private_directory(data)
        if shared.private_file(data / "PG_VERSION").read_text().strip() != "17":
            raise shared.DeploymentError("Incompatible PostgreSQL version")
    elif not fresh:
        # Never let a retained package silently initialize a replacement DB.
        raise shared.DeploymentError("Incomplete or missing Tasks database; inspect retained state before explicit correction")
    # The only additive directory allowed on a valid retained installation.
    # Do not recreate legacy paths or initialize a missing database.
    shared.private_directory(connections, create=True)


def core_endpoint():
    value = os.environ.get("CORE_MCP_URL", "")
    u = urlsplit(value)
    if (u.scheme not in {"http", "https"} or not u.hostname or u.username or
            u.password or u.query or u.fragment or not u.path.rstrip("/").endswith("/mcp")):
        raise shared.DeploymentError("Provide CORE_MCP_URL and retained secrets/coretoken")
    return value


def verify_profile(values):
    # No root/securityfs read required; enforce the actual loaded profile on
    # a restricted disposable process before creating any Tasks workloads.
    try:
        actual = shared.command("docker", "run", "--rm", "--network", "none",
            "--user", values["HOST_UID"] + ":" + values["HOST_GID"], "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
            "--security-opt", "apparmor=codex-security-container",
            "node:22.16.0-bookworm-slim", "cat", "/proc/self/attr/current")
    except subprocess.CalledProcessError:
        actual = ""
    if actual != "codex-security-container (enforce)":
        raise shared.DeploymentError("Tasks requires enforced AppArmor; run sudo ./prepare_host.sh on the Docker host")


def render(values, standalone):
    name = values["SWITCHBOARD_ADDON_INSTANCE_NAME"]
    template = (ROOT / "compose.addon.yaml").read_text()
    if template.count("  tasksstepworker:\n") != 1:
        raise shared.DeploymentError("Unexpected Tasks worker service template")
    template = template.replace("  tasksstepworker:\n", f"  {name}worker:\n", 1)
    if template.count("\n  tasks:\n") != 1:
        raise shared.DeploymentError("Unexpected Tasks API service template")
    endpoint = f"\n  {name}:\n"
    if standalone:
        endpoint += '    ports: ["127.0.0.1:8776:8776"]\n'
    template = template.replace("\n  tasks:\n", endpoint, 1)
    template = template.replace("seccomp=./sandbox/codex-security-seccomp.json",
        json.dumps("seccomp=" + str(ROOT / "sandbox/codex-security-seccomp.json")))
    return template.replace("      tasks:\n        condition: service_healthy",
                            f"      {name}:\n        condition: service_healthy")


def main():
    standalone = sys.argv[1:] == ["--standalone"]
    if sys.argv[1:] and not standalone:
        raise shared.DeploymentError("Unknown deployment arguments")
    os.umask(0o077)
    values = shared.read_environment(standalone_name="tasks" if standalone else None)
    values["CORE_MCP_URL"] = core_endpoint()
    name = values["SWITCHBOARD_ADDON_INSTANCE_NAME"]
    state = Path(values["SWITCHBOARD_ADDON_STATE_DIR"])
    network = values["SWITCHBOARD_NETWORK"]
    if name == "tasksdb" or network == name + "_private":
        raise shared.DeploymentError("Instance conflicts with Tasks internal namespace")
    rows = shared.inspect_containers()
    owned = shared.check_namespace(rows, name, state, network)
    ids = {r["Id"] for r in owned}
    if any(name + "worker" in shared.shared_aliases(r, network)
           for r in rows if r["Id"] not in ids):
        raise shared.DeploymentError("Tasks worker hostname collides")
    private = name + "_private"
    if private in shared.command("docker", "network", "ls", "--format", "{{.Name}}").splitlines():
        n, = json.loads(shared.command("docker", "network", "inspect", private))
        labels = n.get("Labels") or {}
        if labels.get(shared.OWNERSHIP_LABEL) != str(state) or labels.get("com.docker.compose.project") != name:
            raise shared.DeploymentError("Foreign Tasks private network")
    verify_profile(values)
    prepare_state(state)
    shared.ensure_network(network, standalone=standalone)
    shared.compose_up(ROOT, render(values, standalone), values, wait_timeout=240)
    # A ready application and DB prove actual TCP authentication, not merely
    # existence of an initialized volume or a successful Docker process start.


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        # Never print a failing command containing a credential or SQL.
        message = str(exc) if isinstance(exc, shared.DeploymentError) else type(exc).__name__
        print("Tasks deployment failed: " + message, file=sys.stderr)
        raise SystemExit(1)
