# Independent Task storage

Task is a saved configuration; a pg-boss schedule is one way to create a Job.
Replace the union of live schedules and paused_tasks with tasks_admin.tasks.
Use the existing task_id, data, options, cron, timezone, timestamps and paused_at
(null means not paused). The public Task shape, required cron and execution
behavior remain unchanged in this PR. Webhook/optional cron and coalescing are
separate changes.

Import all active tasks3 schedules and paused records in one transaction at
startup; duplicate IDs fail the migration, and old paused storage is removed
only in the same committed transaction. No changes to active schedule rows or
their cursors, queue identity, existing Jobs, artifacts or usage records.
The canonical record is independent of pg-boss types. Maintain live schedule
projections transactionally on upsert/pause/resume/delete. A paused upsert uses
the native schedule validator then unschedules within the same transaction:
no visible schedule and no copying data back out of pg-boss. Manual run reads
the canonical Task snapshot even when paused. Retain the existing per-Task
transaction lock and unchanged API validation.

Acceptance: fresh DB, representative active/paused legacy migration and restart,
preserved definition/input/options/timestamps/cursor and existing Job, paused
edit/manual run/resume/delete, existing TypeScript and integration CI. Use the
ordinary managed update (no concurrent older Tasks service); rollback to old
code requires the matching pre-upgrade VM snapshot, not merely an old image.
No extra recovery protocol or custom scheduler.
