# Switchboard Tasks

One Task definition and one Executor/Runner. Tasks use Serverless Workflow-shaped definitions with deterministic MCP calls, jq transformations, HTML conversion and optional Codex agent steps. A single agent step is an ordinary Task; no separate legacy runtime.

## MCP

`create_job`, `upsert_task`, `get_task`, `list_tasks`, `delete_task`, `preview_task`, `validate_definition`, `list_jobs`, `get_job`, `get_job_artifact`, `get_usage_observations`.

Job creation accepts a definition and input. Workers settle fenced attempts through their dedicated HTTP credential, not MCP. Artifacts are selected by Job UUID, attempt and zero-based agent step index. Usage keeps original historical records.

## Installation and upgrade

The remaining service is `tasksstepworker`; its existing Codex home, artifacts, credential, pause marker and pg-boss queue `tasks3` keep their physical names. Fresh installations use the same runtime. No historical database rows or files are removed by this change. Retired state directories and secret declarations remain reserved for compatibility with the existing installer inventory; they are not mounted by the runtime. Old `tasks2` Jobs are not executable or shown in the new Job history.

Existing installations must have zero legacy schedules and no created/retry/active legacy Jobs before upgrading. The server checks this on startup. The installer service contract changes from three services to two and requires a one-time service contraction. After the accepted revision is selected on the tracked upstream ref, copy `scripts/contract-tasks-services.py` from that trusted revision outside the installed checkout. From the Core installation directory run `python3 /path/to/contract-tasks-services.py tasks` (dry run), then the same command with `--apply`. The script only allows the exact service contraction on the inspected Core installer and removes the owned retired container, not its state. Optional `--snapshot` uses Core's existing cold snapshot. Ordinary updates work after the contraction. Review refreshed MCP contracts and grants before resuming automated callers.

Use `node executor-control.js status|enable|disable` inside the Tasks service. This controls claims only, not scheduling or active attempt settlement.

## Tests

`npm ci && npm run check && npm run build && npm test`. Real Docker tests require an explicitly disposable non-root environment: `TASKS_DISPOSABLE_DOCKER=1 bash tests/standalone.sh`. Keep production data and credentials out of fixtures.
