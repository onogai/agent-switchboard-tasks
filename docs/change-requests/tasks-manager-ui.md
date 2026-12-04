# Tasks operator console

## Goal

Bring task monitoring and simple operational controls back to Switchboard Manager. Keep authoring schedules and multi-step definitions in MCP. The Tasks add-on owns the UI and business operations; use Core's existing managed add-on UI registration and PIN/CSRF-protected same-origin proxy. Do not revive the legacy Queue UI or create a separate frontend service.

## Scope

- **Tasks:** one list of legacy and multi-step schedules (identity is queue + key), cron/timezone, enabled/paused status, next expected occurrence, last known execution and status; read-only definition; associated job history. Pause, resume, run now and delete with explicit confirmation for deletion.
- **Jobs:** both queues, newest-first bounded pagination and filtering by task, type, state and time range; counts scoped to a clear time window, current active/queued status; job detail including output, step status and timings where recorded, attempt history/artifacts where available. Do not invent missing metadata or conflate a retry with a new job.
- **Usage:** local execution observations from `usage_analytics.executions`, aggregated by day, task and model; input/cached input/output tokens, execution counts, duration. Distinguish missing data from zero; cached input is a subset of input where the provider defines it that way. Do not add cumulative account/thread observations to per-execution totals. Unknown model and standalone work remain visible. Show usage coverage and retention/availability limits; not a billing estimate.

## Pause semantics

- Pause prevents creation of new scheduled jobs only. Existing created/retry/active jobs are unaffected; manual Run now is an explicit enqueue independent of the schedule state. Do not implicitly enable an Executor.
- Preserve the full schedule (including original missed policy and job options). Resume starts with the next future occurrence; no backlog for the pause period, including missed=once. Pause survives service restart; list/get and upsert/delete must understand paused schedules. Upsert of a paused definition leaves it paused. Idempotent pause/resume, unknown key is an explicit error. Schedule identity includes queue; no changes to persisted tasks2/tasks3 names.
- pg-boss 12.40 has no per-schedule pause API. Keep the existing scheduler. Use transactionally moving a schedule between the active pg-boss schedule and a small Tasks-owned paused store, using the public transaction/connection option for schedule/unschedule where possible. Serialize mutations for the same identity; ensure no lost definition, duplicate live schedule, or unintentional replay at resume. Verify behavior at a concurrent scheduler tick and on restart, including the pinned pg-boss cursor semantics; do not make a new scheduler.
- Expose the same pause/resume behavior to MCP and the UI through shared operations. Run now preserves task identity and job options and returns the new Job ID, not a synchronous execution result.

## Integration and limits

Register the panel using the existing schema-v2 UI manifest. Dedicated server-side admin credential; never expose tokens in the browser or grant worker routes admin access. Follow existing Manager session/CSRF contract and use relative same-origin paths. Bound queries and artifact pages. Render stored prompts/results/logs as text, not markup. No direct browser access to PostgreSQL, MCP, or worker services. No UI creation/editor or unrelated Core changes. If an artifact is not available for a particular worker/attempt, say so.

## Acceptance

1. Existing scheduled tasks remain enabled on upgrade; both schedule types and standalone jobs are discoverable; existing MCP contracts and worker boundaries continue to work.
2. Pause/resume: repeated operations, restart, pause across due times (including missed=once), upsert while paused, delete paused, simultaneous mutations and scheduler tick; no lost or duplicated definitions or catch-up run. Already queued/active jobs continue unchanged.
3. Run now uses current definition/options and returns a job that appears in Jobs; no auto-enable.
4. Jobs pagination/filtering/summary across both queues; details and available artifacts; usage aggregates from known fixtures including retries and missing/partial usage.
5. Existing Manager automatically discovers the panel. Authorized session can read and operate; unauthenticated/invalid CSRF/wrong upstream credential cannot; no token leakage. Add tests for direct routes and a representative Manager integration.
6. CI and one representative test on the existing disposable environment before production update. No production changes during development.
