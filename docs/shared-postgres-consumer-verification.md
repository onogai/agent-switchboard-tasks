# Shared PostgreSQL consumer — verification and recovery

Accepted Core SHA: `2a259a5ddc53d831dd550622e0d3f8bd562541be` (PR #165 merged). Code is unchanged from the previous development pin `11eee16230cc5d50a544f7607100514acc78e401`; only the change-request documentation differs. This is Core acceptance, not Tasks release acceptance. JavaScript and the literal internal queue `tasks2`, pg-boss schema, session directory `tasks2-sessions`, tool names and attempt fencing are retained. Application service keys: tasks, tasksexecutor, tasksrunner. Use only instance-scoped DNS aliases, not shared Compose service keys. Node base image is pinned to 22.16.0-bookworm-slim, PostgreSQL test fixture to 17.12-bookworm, Codex CLI to 0.172.0. Tags are not immutable digests.

## Implementation and acceptance report — 2026-11-29

**Status: implementation and the executed automated integration scenarios passed; independent review and release gates remain open.** This is not an authorization to merge, deploy, migrate legacy rules, or enable unattended production work.

### Scope and implementation decisions

- CR: [shared-postgres-consumer.md](change-requests/shared-postgres-consumer.md), revision 2. Tasks PR #2 is stacked on PR #1, feature/codex-executor, reviewed baseline `b8f7a8fd6a459b91948490252c70984175a3483b`. PR #1 remains draft/unmerged at report time.
- Core PR #165 merged at `2a259a5ddc53d831dd550622e0d3f8bd562541be`. The comparison to the CR's development pin shows documentation-only changes; the E2E ran against the accepted SHA, not a moving branch.
- Removed the embedded DB, switched to Core-managed allocation and file credentials, preserved JavaScript, pg-boss internal queue/schema and public MCP upstream contracts. Only the queue service receives DB settings and a read-only password mount. No automatic legacy state migration.
- Runtime queue and runner gates are separate and non-restorable. Both require deliberate re-enable after restart. Executor suspends further claims after ambiguous claim/heartbeat/settlement results; native pg-boss owns retry/expiry. This is not exactly-once delivery.
- VM failures prompted explicit image source modes (0644 files, traversable directories), bounded noninteractive Docker probes, and a startup-outage assertion using actual container exit/restart state rather than executing into a restart loop. Core E2E diagnostics were expanded without modifying Core. These decisions preserve runtime isolation and do not weaken test assertions.

### Evidence and exact revisions

| Layer | Tasks revision | Result |
| --- | --- | --- |
| GitHub Actions unit, lockfile, standalone | `d3c0ab1545a17a83a73cc57cbed7e7ab7d83b3e8` | [3/3 jobs successful](https://github.com/onogai/agent-switchboard-tasks/actions/runs/46311186168) |
| Native ARM64 unit and standalone | `6c87c39a42730a38e5d2d09932f40ef16083ac8f` | Unit 5/5 (zero failures/skips), standalone exit 0; operator-provided VM logs |
| Real Core installer E2E on ARM64 | `d3c0ab1545a17a83a73cc57cbed7e7ab7d83b3e8` | 1 test passed in 308.686 s, zero failures/skips; operator-provided VM output |

Only `tests/core-e2e.py` changed between the two ARM64 revisions (snapshot diagnostics/inventory). No runtime changes between these tested revisions. The complete combined VM suite was not rerun to a single aggregate exit 0: the standalone layer passed in the earlier run, and the Core layer passed in a separate diagnostic rerun. The earlier aggregate run failed on its second safe-state snapshot. The final rerun's explicit fixture uninstall/status calls succeeded; final Docker inventory was not supplied for that rerun. The earlier full VM run reported an empty final inventory (only default networks). CI is separate from private Core E2E.

Environment: isolated Lima Linux VM, aarch64; Python 3.14.4, Docker 29.10.1 arm64, Compose 5.8.1, Node 22.16.0, PostgreSQL 17.12 and Codex CLI 0.172.0. Native Node/PostgreSQL images verified as linux/arm64. Image tags are version-pinned but not digest-pinned. Committed registry-generated npm lockfile: Actions run 46300049241, artifact 15325064295, Git blob 4c1f31129645e09aefcd896c9d14ad70d296b036. Clean npm ci builds passed.

### Acceptance evidence by requirement

| Requirement | Observed evidence / limitation |
| --- | --- |
| Managed configuration and credentials | PASS: five unit tests include strict required settings, invalid/inherited settings, sanitized errors and independent runtime gates; actual wrong-password startup fails with sanitized diagnostics. Non-root source readability and builds passed. |
| Restricted role / provisioning / isolation | PASS: actual Core installs in portable and production layouts plus a second portable peer; distinct allocations, denied cross-DB access, preserved identity after restart, instance-scoped Registry routing. |
| Initialization and real migration | PASS: empty allocated DB initialized; real pg-boss 12.0.0 seeded jobs/schedules at schema 26; restricted-role upgrade to pinned 12.40.0 advanced schema to 48 and preserved representative data. Historical package is test-only. |
| Existing MCP and executor behavior | PASS: scheduling, claim, heartbeat, completion, retry, stale attempt rejection; synthetic Codex first invocation, session reuse and failure/retry; installed real CLI version checked, no real model call. |
| Connectivity and attempt fencing | PASS: startup failure/recovery, idle DB outage, active synthetic execution outage with cancellation and native retry/stale fencing. Test-only proxy drops successful real claim/complete/fail acknowledgements after upstream commits; Executor pauses, no runtime replay or subsequent claim of sentinel. **Partial**: DB disconnect immediately before settlement commit and irreversible external-effect simulation not demonstrated. |
| Registry and update | PASS: real discovery, review, grants, denied unattended, stable tool identities/grants on safe-state update. |
| Backup/restore | PASS on rerun: actual stopped-writer snapshot with enabled runner marker, claimed and queued jobs; deliberately missing-tool candidate rejected and stopped; previous source prepared for recovery; corrupt snapshot rejected; verified snapshot restored; historical marker ignored; external MCP claim/settlement and authenticated runner fenced; queued job claim allowed only after explicit enable. **Partial**: no real OAuth-authenticated runner in this fixture, no independent already-running external worker shutdown test, no interruption mid-restore, scheduler starts automatically. |
| Collision / legacy transition | Documented, no automatic migration or production action. Reviewer should verify full collision handling against the CR; not all collision variants were independently exercised. |
| Lockfile / builds | PASS: clean npm ci, all three images build and execute natively on ARM64; latest CI green. |

The intentional negative Core operations in the final passing run were expected: failed candidate was stopped and previous code restored without starting; corrupt snapshot rejected with static diagnostic "Snapshot belongs to another add-on"; original snapshot then restored successfully. These are assertions in the passing E2E, not unhandled failures.

### Unresolved observation and release blockers

An earlier ARM64 E2E at `6c87c39` failed on the second safe-state snapshot with `StateSnapshotError` before candidate activation. No completed snapshot was created. The same scenario subsequently passed with diagnostic-only changes; root cause was not captured. Do not claim a fix or infer that a symlink caused the failure. Reviewer should consider recurrence/diagnostic strategy and whether repeat runs are required.

Core auto-starts scheduler/supervisor on restore. Queue and runner gates block job claims/execution, but do not freeze pg-boss scheduling or attempt state. The CR explicitly makes missing safe restore coordination a release blocker. A generic Core restore-without-start capability is proposed below, not implemented or approved here. Additional incomplete scenarios: mid-restore interruption, independent external worker shutdown, pre-commit settlement disconnect, irreversible external side effects, real Codex/Switchboard OAuth and crash recovery. Real OAuth is separate from automated synthetic tests, not silently counted as passed. Dependent PR #1 and Tasks PR #2 require acceptance. TypeScript migration remains out of scope.

### Reproduction

- `npm run check && npm test`: syntax and unit checks (5 tests).
- `TASKS_DISPOSABLE_DOCKER=1 bash tests/standalone.sh </dev/null`: standalone restricted-role fixture, real pg-boss schema upgrade and synthetic execution. Requires an authorized disposable non-root Docker host.
- `TASKS_DISPOSABLE_DOCKER=1 TASKS_CORE_CHECKOUT=/private/clean/core PYTHONDONTWRITEBYTECODE=1 python3 -B tests/core-e2e.py </dev/null`: actual Core installer/Registry on clean accepted SHA; private Core checkout remains outside public repo.
- Full VM entry point below. Preserve exit codes and private logs; do not publish raw credentials, private Core source or real task data.

## ARM64 Lima test entry point

On the dedicated `lima-switchboard-test` VM (non-root, Python 3.12+, Git, OpenSSL, Docker and Compose), check out clean detached Tasks and Core revisions. Run `TASKS_DISPOSABLE_DOCKER=1 TASKS_EXPECTED_SHA=<exact Tasks SHA> TASKS_CORE_CHECKOUT=<absolute accepted Core checkout> TASKS_LOG_DIR=<new absolute log directory outside the repos> bash tests/run-vm-suite.sh`. This validates host, local daemon, native ARM64 images, exact revisions, at least six passing unit tests and zero skips, standalone PASS evidence, three mandatory real Core E2E runs, cleanup, and aggregate exit status. It refuses a nonempty Docker daemon; no global prune or production resource access. A failed fixture cleanup blocks the next layer rather than deleting unknown resources. Real OAuth is optional/manual and excluded from automated results. Return the private log files after reviewing for credentials; never send auth/config/snapshot archives.

## Transition and collision check

Inspect Core addon list, installation metadata, Registry source IDs (hyphens normalize away), Docker project ownership and legacy DNS aliases before installation. Intended name tasks only if free; do not rebind or replace an existing source. Side-by-side uses unique explicit names. With accepted Core, use the repository URL in README, explicit target and accepted revision (--ref). Fresh source tasks has ordinary public names tasks_create_job, tasks_upsert_task, tasks_get_task, tasks_delete_task, tasks_list_tasks, tasks_preview_task, tasks_claim_job, tasks_heartbeat_job, tasks_complete_job, tasks_fail_job, tasks_get_job (Registry may resolve a name collision; inspect actual discovery before approvals). Approve and grant only the intended profile. No legacy aliases or automatic migration.

If an old test instance occupies the name, stop all workers after draining/reconciliation and get operator approval for non-purge uninstall. Verify the archived state, then install as a new instance. Never purge to upgrade; no automatic reuse of archived data/credentials/sessions/grants.

## Restore safety and Core dependency (release blocker)

All three runtime gates are in container-local /tmp, not restorable state; each is cleared synchronously before its process starts serving or polling. Queue gate denies every claim, heartbeat, complete and fail including external MCP clients; runner gate denies /run including authenticated direct requests. The old codexhome enable-executor marker has no authority. Disable the local Executor gate first to stop future local claims; disable the runner gate to reject future direct invocations. Stop external polling and verify worker shutdown and discarded outstanding attempts. Drain or explicitly abandon active work after reviewing ambiguous effects, then disable queue execution. Disable gates before any restore; do not rely on gate removal to cancel already-running work. Revoke external claim/settlement grants and terminate old worker sessions, including direct MCP clients. A shared bearer token cannot revoke one direct client; if old clients/credentials cannot be reliably excluded, do not reopen execution until an authorized credential/access recovery procedure is agreed.

The pinned Core restore-state rebuilds and starts all services automatically. While restored tasks cannot be claimed until explicit queue approval, pg-boss scheduler and supervisor start immediately and can materialize missed occurrences or advance attempts. This is not an offline reconciliation boundary. Propose a **separate generic Core change**: restore-state --no-start, verified stopped ownership, recreate containers against restored mounts without starting, preserve a durable recovery-required fence across interruptions, and expose a separate explicit verified resume/start operation that checks restored identity/config. Support offline inspection before resume. No Tasks-specific Core hook, privileges or new API. The actual restore/fence scenario passed, but the missing offline coordination remains a production restore/release blocker.

After restore, inspect schedules/jobs/attempt states and external delivery records offline or through the fenced read APIs. Scheduler catch-up follows existing pg-boss semantics; never claim it was undone. Reconcile uncertain effects and stop old workers before granting claims. Explicitly enable the queue gate only for the operator reconciliation window after old attempts are invalidated and old workers are isolated. Enable runner and Executor separately only after reconciliation, if local execution is wanted and operator auth is verified. On any ordinary queue/runner/Executor process restart the corresponding gate is disabled; reapprove deliberately. Executor clears its local gate after an unconfirmed claim/heartbeat/settlement or runner result; explicitly enable it only after reconciliation. A confirmed queue-disabled claim refusal and runner-not-ready are not uncertainty. A restart is never an approval. No automatic reissue of an ambiguous runtime call. Native pg-boss can retry an expired attempt; external effects are at-least-once, not exactly-once. No production activation or migration performed.

## Review follow-up (R1–R4, 2026-11-30)

See [R1–R4 resolution and Core handoff](shared-postgres-consumer-review-resolution.md). Results above describe the earlier approved primary implementation; do not mistake them for a successful rerun of the revised implementation. New tests and remaining release dependencies are tracked in that report.

## Outstanding release gates

Independent review of Tasks PR #2 and acceptance of dependent PR #1; generic safe restore coordination; remaining fault-injection and external-worker cases above; unexplained transient snapshot refusal; real OAuth and crash recovery verification. The automated CI, native standalone and actual Core E2E evidence is recorded above. No merge or deployment until release gates are resolved.
