# R1–R4 review resolution and Core handoff

Date: 2026-11-30. Source review: [R1–R4](change-requests/shared-postgres-consumer-review.md), commit `66d1bd7bc005643ee70914426cf069d394c06f16`. Tasks PR #2 remains stacked on PR #1. **Changes submitted for review; not final implementation acceptance or release approval.**

## Disposition

| Finding | Changes / evidence | Remaining |
| --- | --- | --- |
| R1 | Existing non-restorable queue and runner gates retained; new Executor gate. Explicit worker quiescence, native attempt invalidation and manual reconciliation procedure below. Independent external worker and old-attempt rejection E2E added. | Core offline restore dependency remains open. No accepted offline-restore Core SHA was identified at this handoff; no Core repo changed. Final offline recovery E2E must be adapted and run on that accepted revision. |
| R2 | Removed process-local-only uncertainty decision: separate /tmp Executor activation file, cleared synchronously at startup and on ambiguous claim, heartbeat, settlement or runner response; explicit enable/status/disable CLI. Runner not ready or explicit disabled-queue claim is not an ambiguous execution. | New CI/ARM64 regression results below; deliberate reapproval after every Executor restart is required. |
| R3 | Real pre-commit DB settlement fault, crash/restart/recreate after lost claim/complete/fail response, active heartbeat outage/restart, independent worker with persistent external effect and stale retry fencing, actual restore interruption after DB + local mutation and before service startup. Existing post-commit tests retained. | Final Core offline/intermediate-mutation recovery tests still depend on Core. Real OAuth/actual Codex crash recovery remains manual. |
| R4 | Strict expected-error assertions, exact missing-tool and corrupt-snapshot diagnostics, sanitized state type inventory on missing snapshot; three full E2E runs on same pinned Tasks/Core checkout, separate logs and mandatory evidence. | Previous one-off StateSnapshotError remains unexplained; no claimed fix. Repeat tests must pass, any recurrence investigated before release. |

## R2: minimal lifecycle gate

The Executor owns one empty mode-0600 marker in its existing private /tmp, not persistent state. Its startup clears it before connecting/polling; uncertainty clears it immediately. A known disabled-queue claim returns no job, while unconfirmed calls fence the local worker. No new database table, state machine, queue contract or privilege. No automatic reactivation after crash, Docker restart policy, recreate or ordinary restart. An operator can explicitly re-enable a running paused Executor after reconciling; restart alone never enables it.

Run in the **verified owned** service containers:

- Queue: `node queue-control.mjs status|enable|disable`.
- Runner: `node auth.mjs status|enable|disable` (enable requires real login).
- Executor: `node executor-control.mjs status|enable|disable`.

Enable queue first after reconciliation, runner next if wanted, then Executor last. Disable Executor to stop future local claims; disable runner for future direct executions; neither cancels an already-running job. Stop polling/drain/abandon active attempts deliberately before disabling queue settlements. Do not use marker creation directly in production. A lost response is not proof that the work or settlement failed. pg-boss still owns expiry, retry, and attempt fencing; a native retry is not exactly-once execution.

## R1: Core handoff — separate change, not implemented here

Accepted compatibility baseline: Core PR #165, `2a259a5ddc53d831dd550622e0d3f8bd562541be`. This revision restores and immediately starts scheduler/supervisor. It is **not** an offline-restore acceptance baseline. The Tasks consumer cannot solve this with execution gates alone. Coordinate the separate generic Core change with its author using these requirements:

1. Stop and verify all owned writers; validate code, installation, allocation, credentials and snapshot identity.
2. Provide a restore-without-start mode (proposed CLI `restore-state --no-start`, final syntax determined by Core). Keep durable recovery-required state across DB/local mutations and interruptions. Retain and validate recovery material.
3. Reconcile container mounts to the restored state without starting any service; no start/restart/recover shortcut may bypass the offline fence. Provide an authorized read-only offline inspection path with no DB privileges given to Tasks/Executor/Runner.
4. Explicit verified resume/start after operator reconciliation. No auto-start of pg-boss before offline inspection. Revalidate ownership, identity, mounts and recovery phase before clearing fence.
5. Generic Core tests must cover interruption after database switch, after local state mutation and before/after container reconciliation, durable fence on separate CLI invocations, retained recovery material and safe approved continuation. Tasks E2E must then verify no services/scheduler running before explicit resume, unchanged restored schedules/job/attempt state while offline, and all three runtime gates still disabled after resume.

Update both hardcoded pins in `tests/core-e2e.py` and `tests/run-vm-suite.sh` **only** after Core acceptance, adapt to the actual approved Core CLI, and rerun the entire suite. Do not introduce a Tasks-specific hook into Core or silently treat the current auto-start compatibility tests as final acceptance. Core repository was inspected read-only; no issue, code or configuration changes were made there.

### Worker quiescence and restoration procedure

This procedure is a release requirement, not a workaround allowing production restore on the current Core.

1. Inventory every local and external worker and authorization path. Disable local Executor, pause external polling and revoke claim/heartbeat/settlement grants; stop direct bearer clients as well. Drain and confirm active work or explicitly abandon uncertain attempts. Record job IDs, retry counts and external effects in a private operator recovery record outside the snapshot. Stop/revoke old workers and verify they have no outstanding RPCs or runnable sessions. Disable runner and queue execution, verify stopped writers.
2. Restore offline using the accepted Core operation. Keep workers isolated. Inspect restored jobs, schedules, retries, and compare with the private delivery/effect records. A snapshot can roll back a retry counter: a job that was queued in a backup and claimed later may have the *same* id/retry_count on replay. Native attempt fencing is not a global restore epoch. Therefore terminate/discard all old worker attempt state and do not restore access to old sessions. If isolation cannot be proven, keep execution closed and coordinate authorized access/credential revocation (shared direct bearer tokens cannot revoke one worker). Do not rely on retryCount alone for the cross-restore boundary.
3. Explicitly authorize Core service startup only after offline reconciliation. Keep queue, runner and Executor disabled. Native pg-boss supervision may then advance expired attempts. Inspect and wait until restored active attempts to be abandoned are no longer active; record terminal/retry state and eligible retry time. No raw SQL edits to pg-boss attempt counters.
4. Keep all workers stopped; approve a controlled queue reconciliation window for an isolated operator client only. Claim any risky retry deliberately (native retry_count advances), settle it against verified external effects without running the runtime again, or handle it per approved policy. If an unrelated job is selected, do not execute it blindly. Reconcile all uncertain or already-delivered work before permitting ordinary claims. For queued snapshot jobs potentially delivered after snapshot, the operator must similarly reconcile them rather than replaying. Close queue execution again on uncertainty.
5. Verify stale attempts cannot settle a newer active attempt. Restore only reviewed access to newly initialized workers after discarding prior attempt context. Approve queue, runner and local Executor separately. Do not assume rollback can undo external effects. Repeated native attempts remain an at-least-once risk.

The added independent-worker test uses a separate disposable container, actual MCP claim, and an append-only counter/attempt record outside add-on state. The worker is stopped and removed before restore without settlement (abandoned attempt). The restore must preserve the external counter. With workers isolated and gates closed, native expiry changes the active attempt to retry; an operator then claims retry_count=1, proves old retry_count=0 heartbeat/complete/fail rejected and settles without repeating the effect. Counter remains exactly one in this fixture. This does not prove universal exactly-once or revoke arbitrary copied credentials. A distinct future offline Core scenario must prove no scheduler state changes before approval.

## R3 deterministic faults and R4 repeat runs

- Standalone: actual PG row locked after claim during synthetic runtime. Test-only admin observes the actual settlement UPDATE blocked on the row, disconnects that backend and waits for termination before releasing the lock. Assert job remains active at retryCount=0, no second runtime/claim, sentinel untouched; reconcile explicitly. This is pre-commit rollback, not the existing HTTP acknowledgement-loss proxy. The longer heartbeat avoids confusing the heartbeat UPDATE with settlement.
- Existing real committed claim/complete/fail ACK loss: preserve state assertions, kill/restart proxy+Executor, recreate actual Executor with queue and runner still enabled, verify local gate closed and sentinel unclaimed. Explicit local enable must permit work again. Active DB outage separately verifies heartbeat cancellation and Executor-only crash/restart while other gates remain enabled, followed by native retry fencing.
- Current-Core interruption test uses a test-only Python trace in the isolated CLI process to exit with code 79 immediately after successful `postgres_backup.finish_restore` (both DB and local state mutation, before service recreation). Assert the restored live marker is absent, prior local state and PostgreSQL recovery archive retained, allocation journal ready, Core durable fence present, start/restart rejected and all owned services stopped, prepare-only does not start. Explicit recovery starts fenced services. This covers a late interruption, not earlier in-progress PostgreSQL restore stages; latter remain a separate Core dependency. Trace does not modify Core source or print locals/credentials.
- Negative E2E: require both the Core stopped-candidate message and actual missing-required-get_job diagnostic; corrupted snapshot must fail with expected verification error and specific reason. Arbitrary exit 1 is no longer accepted as success. Retain sanitized diagnostics and state type inventory. Run three complete E2Es; each exit and PASS marker is mandatory, failures retained. No retry-until-green or silent skips.

## Verification status

Previous approved baseline results remain in [verification report](shared-postgres-consumer-verification.md). After review:
- R2 initial regression CI [46332413238](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46332413238), Tasks `e850546d7ca2ee073a7ee624171a30c15009b520`: 3/3 jobs passed.
- CI [46332661260](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46332661260), Tasks `1a04b7c450949e9bad65a3f3bf07277bf713d5ae`: unit/lockfile passed; standalone pre-commit assertion failed (actual completed instead of active). A blocked UPDATE could be heartbeat and termination did not wait before releasing the lock. Refined synchronization in `d7052924911b5252657e67b1d11d395c554cd024`: distinguish settlement SQL, extend heartbeat interval, wait for backend termination, and verify current process lifecycle. Do not discard the earlier failure. The intermediate CI [46332711586](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46332711586) also failed standalone before the synchronization refinement.
- Refined regression CI [46332901007](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46332901007), Tasks `d7052924911b5252657e67b1d11d395c554cd024`: **3/3 jobs passed**. Standalone logs explicitly confirm pre-commit DB disconnect with attempt still active/no blind retry, all three lost-ACK crash/restart/recreate cases, heartbeat ambiguity restart, explicit local reapproval, and schema 26 -> 48. Six unit tests, syntax and clean lockfile passed. This is actual CI evidence, not ARM64 or Core E2E evidence.
- Latest implementation revision at report preparation: `8d015d29d1d04c32427b51734e90e227f93c763d`. [CI 46333169117](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46333169117) unit and lockfile jobs passed; standalone was in progress at report preparation. No revised ARM64 or Core E2E test has been run by the assistant; Docker/VM execution is operator-owned.
- Review follow-up is not accepted until latest CI, exact final Tasks/Core pin, all required tests on the dedicated ARM64 VM and three repeated E2Es pass with aggregate exit 0 and empty Docker inventory; offline Core dependency remains a distinct blocker.

## Operator VM command (current compatibility baseline)

On the existing dedicated `lima-switchboard-test` VM, with no other containers or volumes and the accepted Core checkout at the exact SHA above:

```bash
RUN_ROOT="$HOME/tasks-pg-e2e.dSl3tb"
cd "$RUN_ROOT/tasks"
git fetch origin feat/shared-postgres-consumer
git checkout --detach 8d015d29d1d04c32427b51734e90e227f93c763d
export TASKS_DISPOSABLE_DOCKER=1
export TASKS_CORE_CHECKOUT="$RUN_ROOT/core"
export TASKS_EXPECTED_SHA="$(git rev-parse HEAD)"
export TASKS_LOG_DIR="$RUN_ROOT/logs-r1-r4-$(date +%s)"
bash tests/run-vm-suite.sh </dev/null
```

Return `results.log`, `environment.log`, and failing/successful stage logs as needed, after reviewing for secrets. The suite runs six-or-more unit tests, real standalone, then three independent Core E2Es; it refuses a dirty/mismatched checkout, remote Docker, or nonempty daemon and records aggregate status/cleanup. This run tests current Core compatibility and new regressions; it cannot satisfy offline Core acceptance. Repeat at the accepted offline-restore SHA after test adaptation.

No merge, deploy, production migration, real tasks, credential changes, or TypeScript work. PR #1 acceptance, actual Codex device login/MCP OAuth and real runtime crash recovery still outstanding. 
