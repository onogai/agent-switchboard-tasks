# Switchboard Tasks

One Task definition and one Executor/Runner. Tasks use Serverless Workflow-shaped definitions with deterministic MCP calls, jq transformations, HTML conversion and optional Codex agent steps. A single agent step is an ordinary Task; no separate legacy runtime.

## MCP

`create_job`, `upsert_task`, `get_task`, `list_tasks`, `delete_task`, `preview_schedule`, `validate_definition`, `list_jobs`, `get_job`, `get_job_artifact`, `get_usage_observations`, `set_task_paused`, `run_task`.

A **Task** is a named saved Definition, input, execution options and schedule. A **Definition** describes the steps, independent of how it is submitted. A **Job** is a queued instance carrying a snapshot of its Definition and input; ad hoc jobs have no Task. A **Job attempt** starts at index 0 and increases on retry. A **Step** is addressed by its zero-based position in the full Definition, including non-agent steps.

Task API identity is `task_id`; Job identity is `job_id`. `create_job` enqueues an ad hoc Definition and returns `job_id`. `preview_schedule` evaluates cron/timezone without creating a Task. The Executor claims and settles fenced Job attempts via the dedicated queue API (`/executor`), not MCP; the definition engine evaluates steps; the Codex Runner executes one agent step per invocation. Artifacts require `job_id` and `step_index`; optional `attempt_index` defaults to the latest recorded attempt. Results include all three identifiers.

Job state belongs to pg-boss; step status describes executed/skipped steps. An agent's technical execution status is independent of its domain result. New successful Jobs store `output: {result, steps, usage}`; older retained Jobs may have `output.output` instead. Historical records are not rewritten. In usage records, `execution_id` identifies an individual agent-step invocation, `attempt` is a zero-based attempt index, and `model` / `reasoning_effort` are requested overrides (null means no explicit override), not confirmed effective values. Provider observations are snapshots, not per-run token totals.

Core's existing `_task_id` correlation contract and jq `$job_id` binding remain unchanged: they carry a hyphenless Job UUID, not a saved Task identifier. The physical pg-boss and filesystem names remain unchanged.

## Installation and upgrade

Update an existing single-runtime installation using `./switchboard addon update tasks`. The managed installer provisions the panel credential and discovers the UI. Review new MCP contracts and grants in Manager. Older pre-consolidation installations must first upgrade to the previously accepted single-runtime revision `5462ed3d826cede9a4275a44bcde1aec5c70e701` using its archived instructions; the one-time migration is no longer part of this release. Historical state is not rewritten.

Task configurations live in `tasks_admin.tasks`. pg-boss schedules are execution
projections, not authoritative Task records. On first startup, an atomic migration
imports active schedules and legacy paused Tasks, preserves existing schedule
cursors and timestamps, and removes `tasks_admin.paused_tasks`. The current
MCP/Manager contract and cron behavior are unchanged. Use the normal managed
update with the old Tasks service stopped; keep the usual VM snapshot for rollback
to older code. Jobs, artifacts and usage history are not rewritten.

Use `node executor-control.js status|pause|resume` inside the Tasks service. This controls claims only, not scheduling or active attempt settlement.

## Tests

`npm ci && npm run check && npm run build && npm test`. Real Docker tests require an explicitly disposable non-root environment: `TASKS_DISPOSABLE_DOCKER=1 bash tests/standalone.sh`. Managed upgrade and panel acceptance: `TASKS_DISPOSABLE_DOCKER=1 TASKS_CORE_CHECKOUT=/path/to/core python3 -B tests/operator-manager-e2e.py`. Use the pinned clean Core checkout and an empty disposable Docker daemon. Keep production data and credentials out of fixtures.

## Runtime configuration

Enable the unattended private MCP profile before managed installation; grant only required tools. For a fresh agent runtime, authenticate the pinned Codex CLI interactively inside the `tasksstepworker` container using `codex login`; configure its Switchboard MCP connection in the persistent Codex home using the intended unattended profile, and verify `codex login status` and `codex mcp list`. Deterministic MCP steps use the separately managed Core credential. Never expose credentials in command output or grant artifact reading to unattended agents by default.

Install the reviewed host AppArmor profile before starting the worker: `sudo apparmor_parser -r sandbox/codex-security.apparmor`. Arrange normal host boot persistence as described in sandbox/README.md. Keep the existing seccomp policy and restricted mounts; agents use read-only sandbox only.

## Definitions

See `examples/chollometro-hot.json`, `examples/markets-europe-test.json` and `examples/telegram-approval-test.md`. Supported sequential steps: `switchboard.mcp`, `switchboard.agent`, `switchboard.convert_html`, and `set`. Agent steps require instructions, an explicit enabled_tools allowlist and an inline JSON object output schema. Optional input, model and reasoning_effort; all sessions are fresh. jq expressions use ${ ... } delimiters. Use `validate_definition` before scheduling; use output schemas to enforce domain-level success before ACK or other subsequent effects.

## Manager panel

Tasks, Jobs and Usage are available through the existing authenticated Manager proxy. Pause/resume a Task's schedule with `set_task_paused`; `run_task` explicitly enqueues from the saved definition, even when paused. Existing Jobs and Executor claim permission are unaffected. Upserting a paused Task keeps it paused. The panel is operational only; definitions remain authored through MCP. Usage is recorded agent telemetry, not a billing or quota estimate. Historical records without task_id are not inferred or rewritten.
