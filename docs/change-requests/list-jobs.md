# List job executions through MCP

## Goal

Make scheduled and standalone executions discoverable through MCP without knowing their UUID in advance.

## Requirements

Add a read-only MCP tool `list_jobs` to the existing Tasks API. Return recent job executions, newest first, with optional filters for `task_id` (the value in job data, including the schedule key used by default), job state and creation-time range. Use a bounded limit (default 20, maximum 100) and a simple way to request further results.

Each entry must include the job UUID, task_id when present, state, retry count, and available creation/start/completion timestamps. The UUID must work with the existing `get_job` tool for full output, including the Codex result, usage and session ID where recorded. Keep list responses compact.

Query the existing pg-boss job storage, preferring its supported API where appropriate. Reuse existing database access and MCP authorization. Preserve the four-operation Worker REST permission boundary and the existing eleven MCP tools.

## Acceptance

A scheduled execution and a standalone execution can be found via list_jobs and inspected via get_job. Filtering, newest-first ordering and bounded results work against real PostgreSQL. Update the MCP catalog fixture, README and existing tests as appropriate. Run CI and report the implementation revision.

Implement on the existing simplify-worker branch / PR #4 before the fresh Tasks installation.
