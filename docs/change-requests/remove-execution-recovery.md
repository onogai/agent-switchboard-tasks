# Change Request: Remove redundant execution recovery and simplify Executor

**Revision:** 1  
**Priority:** P0 — production reliability regression  
**Base:** `b8e6c4e7d7f256fa8677b8f508aa681d32490f1d` (main)  
**Status:** Proposed for review

## Problem

On 1 December 2026, the production Executor stopped taking Jobs after a successful Chollometro execution at 21:19 Europe/Madrid. The Scheduler, PostgreSQL, Queue container and Worker container remained available. The Worker reported `Claim or local execution not confirmed`; its persistent `inflight.json` contained only phase `recovery` and that reason. No active Jobs were visible when inspected. The system remained blocked overnight, accumulating scheduled Jobs; the operator manually deleted 36 stale unstarted Jobs and acknowledged recovery before resuming execution.

The exact initiating exception was lost because the catch path did not log it. A three-second claim timeout is a plausible cause, not an established fact.

The current implementation writes, synchronizes, renames and removes a durable journal for every claim, including empty polls. It can turn an ordinary transient HTTP or local claim error into an indefinite global execution stop. It also makes an additional HTTP health request before every claim, which reads schedule definitions from PostgreSQL. These mechanisms duplicate responsibilities already owned by pg-boss and do not provide exactly-once external effects.

## Decision

**Delete the entire Tasks-local interrupted-operation recovery mechanism. Do not repair it, narrow it to execution only, or replace it with another protocol.** PostgreSQL/pg-boss is the sole source of truth for Job lifecycle and attempt state. Docker provides process restart. The Executor is a thin, single-slot consumer and the Runner executes one provider invocation.

We explicitly accept native at-least-once semantics for Jobs that permit retries. External effects may already have occurred before a failure or lost settlement; retry policy and application-level idempotency determine acceptable behavior. Do not introduce global queue availability dependencies in an attempt to guarantee exactly-once effects.

## Required changes

### R1 — Delete local recovery state and procedures

Remove all production code for the local attempt journal (`inflight.json`), its claim/execution/recovery phases, `beginAttempt`, `recordAttempt`, `clearAttempt`, `hasAttempt`, `markRecovery`, `recoveryBlock`, `recoverAttempt`, recovery-specific worker-liveness probing, and recovery-specific messages and branches. Delete `recover.sh`, `TASKS_RECOVERY_SCRIPT`, and the local recovery CLI commands `recovery-status` and `recover --yes`. Remove obsolete references from Compose, images, entrypoint, docs and tests.

Remove the journal-dependent branch in `worker-entry.sh`. Retain at most the existing simple kernel-held process lock if needed to enforce single ownership of the local Codex home/artifact state; no per-claim lock probing, recovery condition, or manual acknowledgement. Do not introduce a new locking scheme.

Keep the existing `runtime` state directory and existing operator pause files/mounts for upgrade compatibility. No runtime journal writes, fsyncs or deletions during idle polling or Job execution. Ordinary explicit pause/resume operations may continue to persist operator intent.

### R2 — Simplify Executor

Remove the redundant `queueReady()` preflight from the polling loop. The claim request itself is the availability check. Keep the existing independent Queue health endpoint and Docker healthcheck; do not make manual pause or Core fence a failed liveness probe.

The normal loop is: check existing execution permissions and Runner readiness; claim; if empty, wait; if a Job is returned, execute with heartbeat/deadline and settle the exact attempt; repeat.

- A failed or unconfirmed claim must not launch Runner, fabricate an attempt outcome, or globally block execution. Log a bounded, sanitized operation/error classification and continue after bounded backoff. An orphaned claim is recovered according to native pg-boss heartbeat/expiration/retry rules.
- On heartbeat failure or loss of lease, abort the local Runner and await termination before another local claim. Do not settle an attempt whose ownership is uncertain or retry its execution in the Executor.
- On an unconfirmed settlement, do not replay Runner, send a compensating fail/complete, or change the native retry policy. Log the uncertainty and return to normal polling after bounded backoff, once local execution is finished.
- Preserve graceful shutdown, deadline enforcement, existing Runner cancellation/process-group cleanup, single local invocation, and exact-attempt settlement. Do not claim or start a new local invocation after shutdown begins. If safe local termination cannot be established, do not run another invocation in that process; rely on container/process lifecycle, not durable global recovery state.
- Preserve bounded request timeouts; review the existing three-second limit in light of its failure mode. Do not add a new retry protocol, complex timeout tuning framework, or configurable recovery machinery. No tight error loops or raw exceptions/credentials/prompts in logs.

### R3 — Preserve genuine safety boundaries

Keep Queue and local Executor manual pause semantics and persistent operator intent. Pausing prevents new claims for the corresponding scope; it must not prevent heartbeat or settlement of already active attempts. Preserve Core lifecycle fence checks at claim and settlement boundaries and existing Worker checks. The read-only `/lifecycle/postgres-recovery.json` is Core-owned and is **not** the Tasks-local journal. Missing/unavailable required Core lifecycle state remains fail-closed. No Core changes.

Keep Worker REST credential separation, MCP contracts, permissions, native Apps allowlists, OAuth, sandbox, session handling, job artifacts, schema validation and exact-attempt fencing unchanged. Do not rename `tasks2`, alter PostgreSQL allocation/schema, change retry defaults, or modify schedules.

### R4 — Upgrade and removal

Preserve normal managed update and restore behavior, state directories, credentials, Jobs, schedules and operator pause state. Document that a legacy `inflight.json` is obsolete and no longer read by the new runtime. Do not silently bypass an unresolved legacy recovery during an upgrade: require operator reconciliation before deploying the new revision to an installation with an unresolved marker (use the old supported procedure while the old version is installed). After reconciliation, no migration or runtime cleanup protocol is necessary; a stale inert file can be removed manually while stopped if desired. Do not make old journals a new ongoing prerequisite.

Review rollback implications explicitly: reverting to old code can reintroduce old journal behavior; use the existing managed lifecycle workflow and review any legacy marker before old code starts. Core offline restore and explicit resume approval remain independent and unchanged. State restore can replay historical work; do not claim otherwise.

### R5 — Tests and documentation

Delete tests that require obsolete recovery behavior; retain/rewrite tests of genuine pause, lifecycle, single-slot and exact-attempt behavior. Demonstrate using real PostgreSQL integration and synthetic Runner/transport fault injection where appropriate:

1. Repeated idle/empty claims make no attempt-journal writes or extra per-poll health requests.
2. Transient claim failure and lost claim response (including a committed claim) recover automatically; no Runner launch from an unconfirmed response; native orphan recovery follows configured retry policy; unrelated Jobs continue.
3. Heartbeat loss aborts the Runner, does not settle a lost attempt, and later Jobs execute without manual recovery. No overlapping local invocations.
4. Lost completion/failure response (both committed and uncommitted cases) does not cause Executor replay or permanent global pause. Native pg-boss settles/expires/retries as configured; retryLimit=0 and stale-attempt rejection remain correct.
5. Worker termination/restart during claim or execution does not create local recovery state; ordinary execution resumes when ready. Verify graceful stop and existing process lock where retained.
6. Persistent manual pauses survive restart/update; settlement remains permitted under manual pause. Core fence blocks new claims/settlement as before, and removal does not bypass offline restore/resume or managed update safety.
7. Upgrade of a reconciled installation preserves existing data, schedules, credentials, sessions, artifacts and pause state; obsolete local journal is not recreated. Existing MCP catalog and Worker authorization tests pass.

Update README and operator procedures to remove local recovery commands and describe native retry semantics, uncertainty, limitations and troubleshooting. Run `npm ci --include=dev && npm run check && npm run build && npm test`, existing CI integration jobs and the relevant managed lifecycle E2E on ARM64 before production rollout; report actual results, not assumed coverage.

## Non-goals

No new state machines, tables, journal files, claim request IDs, idempotency protocols, reconciler, custom scheduler, retry engine, or general refactor. No changes to Core, Codex runtime policy or authentication. Pending Job coalescing (legacy merge_next/latest wins), queue freshness/retention policy, operator job cancellation tooling and broader health monitoring are separate CRs. Do not implement them here.

## Acceptance

The implementation must be a net simplification. No Tasks-local execution recovery state or global automatic recovery latch remains. A transient claim, heartbeat or settlement error cannot require operator acknowledgement to allow unrelated Jobs to execute. PostgreSQL/pg-boss remains the single authoritative Job state, with native recovery and retry behavior. Preserve explicit operator and Core infrastructure gates, and all existing security boundaries. Review the diff for deletion of obsolete mechanisms rather than addition of substitute complexity. No production deployment until reviewed and accepted.
