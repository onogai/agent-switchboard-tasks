# Switchboard Tasks

One Task definition and one Executor/Runner. Tasks use Serverless Workflow-shaped definitions with deterministic MCP calls, jq transformations, HTML conversion and optional Codex agent steps. A single agent step is an ordinary Task; no separate legacy runtime.

## MCP

`create_job`, `upsert_task`, `get_task`, `list_tasks`, `delete_task`, `preview_task`, `validate_definition`, `list_jobs`, `get_job`, `get_job_artifact`, `get_usage_observations`.

Job creation accepts a definition and input. Workers settle fenced attempts through their dedicated HTTP credential, not MCP. Artifacts are selected by Job UUID, attempt and zero-based agent step index. Usage keeps original historical records.

## Installation and upgrade

The remaining service is `tasksstepworker`; its existing Codex home, artifacts, credential, pause marker and pg-boss queue `tasks3` keep their physical names. Fresh installations use the same runtime. No historical database rows or files are removed by this change. Retired directories and the retired worker credential are no longer declared or mounted. The migration removes only the retired credential's config.env binding, not its file. Old `tasks2` Jobs are not executable or shown in the new Job history.

Existing installations must have zero legacy schedules and no created/retry/active legacy Jobs before upgrading. Disable claims using the old `node multi-step-control.js disable` in the Tasks service and drain pending active attempts before upgrade. Remove references to `/app/file-artifact-hook.mjs` in the active Codex home's hooks configuration if previously configured; agent workspaces and @file expansion are no longer supported. Remove obsolete session_mode/file_artifacts fields from all stored schedules and any queued definitions before upgrading. The server checks this on startup. The installer service contract changes from three services to two and requires a one-time service contraction. After the accepted revision is selected on the tracked upstream ref, copy `scripts/contract-tasks-services.py` from that trusted revision outside the installed checkout. From the Core installation directory run `python3 /path/to/contract-tasks-services.py tasks` (dry run), then the same command with `--apply`. The script only allows the exact service contraction on the inspected Core installer and removes the owned retired container, not its state. Optional `--snapshot` uses Core's existing cold snapshot. Ordinary updates work after the contraction. Review refreshed MCP contracts and grants before resuming automated callers. Enable claims with `node executor-control.js enable` after verifying the upgrade.

Use `node executor-control.js status|enable|disable` inside the Tasks service. This controls claims only, not scheduling or active attempt settlement.

## Tests

`npm ci && npm run check && npm run build && npm test`. Real Docker tests require an explicitly disposable non-root environment: `TASKS_DISPOSABLE_DOCKER=1 bash tests/standalone.sh`. Keep production data and credentials out of fixtures.

## Runtime configuration

Enable the unattended private MCP profile before managed installation; grant only required tools. For a fresh agent runtime, authenticate the pinned Codex CLI interactively inside the `tasksstepworker` container using `codex login`; configure its Switchboard MCP connection in the persistent Codex home using the intended unattended profile, and verify `codex login status` and `codex mcp list`. Deterministic MCP steps use the separately managed Core credential. Never expose credentials in command output or grant artifact reading to unattended agents by default.

Install the reviewed host AppArmor profile before starting the worker: `sudo apparmor_parser -r sandbox/codex-security.apparmor`. Arrange normal host boot persistence as described in sandbox/README.md. Keep the existing seccomp policy and restricted mounts; agents use read-only sandbox only.

## Definitions

See `examples/chollometro-hot.json`, `examples/markets-europe-test.json` and `examples/telegram-approval-test.md`. Supported sequential steps: `switchboard.mcp`, `switchboard.agent`, `switchboard.convert_html`, and `set`. Agent steps require instructions, an explicit enabled_tools allowlist and an inline JSON object output schema. Optional input, model and reasoning_effort; all sessions are fresh. jq expressions use ${ ... } delimiters. Use `validate_definition` before scheduling; use output schemas to enforce domain-level success before ACK or other subsequent effects.
