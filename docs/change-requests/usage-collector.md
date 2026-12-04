# Usage Collector — MVP

## Objective
Collect native Codex execution telemetry and original provider quota observations for subsequent task/job/step analytics. No analytics UI, cost estimation, historical import or additional providers in this stage.

## Architecture
Add a background component to each existing Worker process. No new container, service, queue, distributed lock or leader election. Each worker polls its own sessions and its locally authorized account. Duplicate account-level requests across workers are acceptable. Backend owns durable storage in a separate usage_analytics PostgreSQL schema, independent of pg-boss retention. No direct worker database access.

## Execution telemetry
Both legacy and multistep runners report actual agent invocations, including failed attempts where telemetry exists: stable execution identity, job_id, task_id, attempt, nullable step_index/name, worker identity, provider/account identity, session_id, original session creation timestamp (not invocation start), started_at, finished_at, configured model/effort, native usage and status. Capture actual thread.started ID and obtain original creation timestamp from matching local session metadata. Do not enumerate unrelated Codex sessions. Resume must preserve original session creation timestamp. Missing fields remain unknown. Deterministic steps do not create agent executions. Idempotent ingestion keyed by execution identity; do not sum cumulative session snapshots as execution usage.

## Collector
Use existing local Codex OAuth credentials; never send credentials to backend or logs, never independently refresh them. Read current credentials for polling. Use fixed HTTPS provider endpoints with bounded timeouts and no credential-bearing redirects. Poll asynchronously without blocking job execution; prevent overlapping polling cycles within one worker. Stop on worker shutdown.

Defaults, configurable:
- GET https://chatgpt.com/backend-api/wham/usage every 15 minutes.
- POST https://chatgpt.com/backend-api/wham/usage/thread_usage/query_v2 hourly, batches of 20 distinct threads belonging to the worker/account, first eligible 6 hours after execution completion. Retry unavailable/missing results for 48 hours; available observations may be refreshed during that window to study revisions, particularly resumed sessions. Request body {"threads":[{"thread_id":"...","created_at":"...","descendant_thread_ids":[]}]}.
- GET https://chatgpt.com/backend-api/wham/usage/plan_limit_history?days=7 daily.
Use Authorization Bearer and ChatGPT-Account-Id headers. Handle auth failures, rate limits and transient errors with bounded retries/backoff; no tight loops. These are unofficial endpoints and failures must not affect jobs.

Backend provides eligible session references scoped to stable worker identity and provider/account; restart must not depend on in-memory history. No cross-worker takeover in MVP; permanently removed worker may leave incomplete coverage. Stable identity across restart must be documented. No coordination of account polling across workers.

## Backend
Authenticated internal ingestion/read-for-collection endpoints using existing worker authorization patterns; no broad MCP credentials added. Store executions and observations separately. Observation envelope: stable observation ID for retry idempotency, provider/account, worker, endpoint, credential-free request parameters, fetched_at, HTTP status, original JSON response. Preserve distinct observations, including unavailable results and revised values. Deduplicate identical account-level observations only where semantics are identical; do not collapse distinct fetch times or erase provenance. Expose a bounded read-only get_usage_observations MCP tool for operator research, with endpoint, worker, account and time filters and pagination. Keep raw responses access restricted; account responses may contain personal identifiers. No prompts, full session logs or credentials. Unknown/unavailable is not zero. No normalization, quota deltas, per-resume attribution or pricing in collector.

## Acceptance
- Both workers report actual invocation metadata, including multistep index and legacy resume identity; deterministic steps generate no execution record.
- Mock provider tests cover success, unavailable, delayed availability, changed values, repeated ingestion, partial batch, auth/rate-limit/network failures, restart and shutdown.
- Two workers sharing an account poll their own sessions; duplicate account observations do not inflate future analytics. Separate accounts remain isolated.
- Collector or ingestion failure does not change job success/failure or trigger execution replay. Document any telemetry loss on backend outage; do not add a durable local queue in MVP.
- Verify PostgreSQL persistence independently of queue retention, and run existing CI.
- Production acceptance: collect several days of data, verify raw responses and joinable execution identities using SQL. No deployment without operator approval.

## PoC evidence (2026-12-04)
Local CLI thread usage endpoint returned actual included-plan percentages. Batch size 20 worked. Across 383 discovered local sessions, 181 had available data; new stepworker had 38/38 available before 05:00 UTC and 0/19 later. Discovery included all local JSONL sessions, not verified execution identities, so coverage and cross-worker cost comparisons are not conclusive. Provider watermark was 08:00 UTC. Account endpoint worked; history endpoint accepts days=7 or 30 and returned delayed approximate data. Six-hour initial delay and 48-hour retry horizon are MVP defaults, not provider guarantees.
