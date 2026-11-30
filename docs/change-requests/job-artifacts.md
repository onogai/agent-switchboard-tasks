# Read Job artifacts through MCP

## Goal

Inspect real Codex executions remotely, without Docker shell access or a separate tracing system. Reuse the existing files, including native Codex session logs.

## MCP tool

Add read-only `get_job_artifact` (public name `tasks_get_job_artifact`):

- `job_id`: UUID.
- `artifact`: `events | stderr | final | metadata | session`.
- `attempt`: optional nonnegative integer; default to the latest recorded execution attempt for this Job.
- `offset`: optional zero-based line offset, default 0.
- `limit`: optional line count, default 50, maximum 500.

Return the selected attempt, artifact type, raw UTF-8 text, total line count and next_offset (null at EOF). Empty files are valid. Apply a bounded response size as well as the line limit, with a documented way to read unusually long JSONL records without losing data. Distinguish unknown Job/attempt, missing artifact, and an empty artifact. Never silently return a different attempt.

## Storage and access

The Worker already writes artifacts/<job UUID>/<retry_count>/{events.jsonl,stderr.log,final.json,metadata.json}. Reuse those files. For session, resolve the actual native Codex rollout JSONL using the session ID recorded for the selected attempt (metadata, or the corresponding thread.started event if metadata is not yet available). Support already recorded Jobs, including the current production installation. A resumed session is a shared, growing history; document that session returns that native history, not an isolated Job trace. Use the pinned Codex 0.172.0 rollout format and handle missing/unpersisted sessions explicitly.

Expose artifacts and the necessary native session directories to the Tasks MCP service read-only. Do not expose the entire Codex home or authentication/config files. Resolve only the fixed artifact types and validated Job/attempt/session IDs under the intended roots; reject symlink escapes. Keep the existing Worker REST API and queue behavior unchanged.

Read the files directly; no duplicate trace database, normalization pipeline, or generic filesystem tool. The existing Switchboard tool grants control access. Document granting the new tool to the interactive profile only. Do not add content redaction or new authorization subsystems.

## Acceptance

- Real or representative existing artifacts, including failed Jobs, are readable by Job ID. Native session lookup works for fresh and resumed runs.
- Attempt selection, pagination, empty/missing files, large records, invalid IDs and path escapes are covered by tests.
- Update the exact MCP catalog fixture, tests and README. Verify the managed add-on update and existing queue/worker behavior; no change in service or secret inventory.
- Preserve the ability to use existing stored artifacts without rebuilding execution history.

Prioritize the simplest implementation; report any architectural concern before introducing additional components.
