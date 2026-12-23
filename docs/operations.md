# Operations

## Installation and upgrade

Requires the native R1.4 deployment contract (no shared PostgreSQL). Clone with submodules or run `git submodule update --init --recursive`. On each Docker host, an administrator runs `sudo ./prepare_host.sh` from a reviewed checkout once. It installs and loads the pinned AppArmor profile in enforce mode. The normal installer and CI never use sudo.

Integrated: enable the existing unattended private profile, then `./switchboard addon install https://github.com/onogai/agent-switchboard-tasks.git --name tasks`. PostgreSQL, Tasks API and Executor are one add-on-owned Compose project. Core supplies the existing enabled unattended profile credential; if its managed local copy is missing, Core can restore the same shared credential. A different retained credential is rejected; no profile token is regenerated or rotated. In standalone mode the operator must supply or restore the external credential. The four Tasks-owned credentials are generated once and missing retained copies are rejected.

Standalone: choose a private retained state root (default `~/.local/share/switchboard-addons/tasks`), create it and `secrets/` with mode 0700, put the compatible external Core bearer in `secrets/coretoken` with mode 0600, set `CORE_MCP_URL` to the reachable compatible endpoint, and invoke `./install_standalone.sh`. Optional overrides: SWITCHBOARD_ADDON_INSTANCE_NAME, SWITCHBOARD_ADDON_STATE_DIR, SWITCHBOARD_NETWORK. Only the API is published on loopback port 8776. No account login needed for deterministic jobs.

For native retained state update using `./switchboard addon update tasks`. The managed installer registers the existing MCP and UI credentials. Review new MCP contracts and grants in Manager. Legacy shared-PG deployments require a separately rehearsed logical migration; do not pass their old state directly to this installer. Historical state is not rewritten. If initial DB bootstrap fails after state is allocated, keep the directory and inspect it. A genuinely disposable failed first install may be explicitly archived and recreated; never delete existing data or invent a completion marker.

Use `node executor-control.js status|pause|resume` inside the Tasks service. This controls claims only, not scheduling or active attempt settlement.

## Tests

`npm ci && npm run verify`. Real Docker tests require an explicitly disposable non-root environment: `TASKS_DISPOSABLE_DOCKER=1 bash tests/standalone.sh`. The matching Core R1.4 CI runs this package-owned standalone suite and integrated Manager/Gateway acceptance at a pinned Tasks commit on its dedicated Lima runner. Use the dedicated prepared Lima VM and an empty disposable Docker daemon. Keep production data and credentials out of fixtures.

## Runtime configuration

Enable the unattended private MCP profile before managed installation; grant only required tools. Create a Connection in Manager, then authorize it via the isolated maintenance procedure below. Never run raw codex login in a live worker. Both deterministic MCP steps and Codex Agent steps use the installer-provisioned Core credential and the same private Docker endpoint (`http://mcp:8767/mcp`). The Runner supplies the Switchboard MCP URL and Bearer environment variable at execution time, only for agents with Switchboard tools. No `codex mcp add` or `codex mcp login` is required. The new worker does not mount the legacy Codex home. Keep that home untouched for rollback and legacy artifact reads; use freshly authorized Connection homes. The Runner retains the explicit per-step tool allowlist and disables Switchboard when no tools are requested. Never set the managed token globally or in persistent Codex configuration. Never expose credentials in command output or grant artifact reading to unattended agents by default.

The host must have been prepared with `sudo ./prepare_host.sh`. The installer probes the actual enforcing profile before creating workloads. Keep the existing seccomp policy and restricted mounts; agents use the packaged default-deny tasks-agent permission profile, with network disabled for model commands.

## Offline connection maintenance

Maintenance: use the installed instance's Compose project, service names, environment and rendered Compose configuration (the same as installation). In the commands below `API` is the API service and `WORKER` the corresponding worker service, e.g. tasks and tasksstepworker. Define `dc` as docker compose with that project's existing config and environment. Record the existing claim intent using `dc exec -T "$API" node executor-control.js status`, then `dc exec -T "$API" node executor-control.js pause`. Check Jobs for active attempts until they settle; stop the worker with `dc stop "$WORKER"`, confirm it has stopped and no in-flight claim remains. Run `dc run --rm --no-deps "$WORKER" node connection-maintenance.js "$CONNECTION_ID" login` (or status/logout). The one-off container uses the same mounts, image, nonroot identity and security policy. Login is interactive; never paste credentials/device codes into logs or chat. Logout may make dependent profiles unavailable. Restart with `dc start "$WORKER"`, confirm health, and restore the original claim intent with `dc exec -T "$API" node executor-control.js resume` only if originally enabled. Do not delete the lock file. The lifetime lock fails closed when another worker or maintenance owns it.

## Upgrade safety

Before a deployment-sensitive update, record schedule and claim intent, stop new submissions as needed, and let active attempts settle. Preserve retained state, credentials and Connection homes. Verify representative Jobs before restoring schedules and claims. Do not blindly replay uncertain side-effecting Jobs. Legacy shared-PG migration and pre-Connection cutover require a separately rehearsed procedure.

## Recovery and disposable integration

Explicit claim pauses persist; normal startup resumes when ready unless paused or fenced. Manual pause does not stop active attempt settlement. PostgreSQL/pg-boss owns recovery and retry; an uncertain claim or settlement does not authorize replay. External effects are not exactly-once. Core infrastructure recovery fences remain independent. Reconcile uncertain external effects before restore/resume. Legacy inflight.json is obsolete; reconcile any unresolved legacy marker using the old supported procedure before upgrading or rolling back to that version.

On the dedicated non-root ARM64 lima-switchboard-test VM with an empty disposable Docker daemon and clean pinned checkouts, run:

```sh
TASKS_DISPOSABLE_DOCKER=1 TASKS_EXPECTED_SHA=<tasks-sha> TASKS_CORE_CHECKOUT=<absolute-core-checkout> TASKS_LOG_DIR=<new-external-log-dir> bash tests/run-vm-suite.sh
```

Keep logs private and inspect for credentials. Real provider login is not covered by automated synthetic acceptance. Never prune an unknown daemon or run the suite against production.
