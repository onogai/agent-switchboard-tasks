# Review — Tasks shared PostgreSQL consumer (PR #2)

Reviewed head: d70ff8718eef636cdbe2cd42652ec6b3d5c3249f
Accepted Core: 2a259a5ddc53d831dd550622e0d3f8bd562541be
Specification: [Revision 2](shared-postgres-consumer.md)
Evidence: [Verification report](../shared-postgres-consumer-verification.md)

## Verdict

Architecture approved; primary PostgreSQL consumer implementation is sound. Changes requested before merge/release. Preserve the approved JavaScript scope, Core-managed per-installation database/role, file-only credentials, eleven MCP tool contracts, literal queue/schema and session identities, and pg-boss ownership of scheduling/retries/attempt fencing. TypeScript is a separate follow-up.

Accepted evidence: GitHub CI run 46311186168 passed all three jobs (unit, lockfile, standalone) at d3c0ab1545a17a83a73cc57cbed7e7ab7d83b3e8. Operator-reported native ARM64 standalone passed at 6c87c39a42730a38e5d2d09932f40ef16083ac8f; real Core installer/Registry E2E passed at d3c0ab1545a17a83a73cc57cbed7e7ab7d83b3e8. Only E2E diagnostics changed between those revisions, and only documentation changed between the latter and review head. Accept the separate successful runs as evidence for the scenarios actually exercised, not as a successful aggregate VM run. Restricted-role schema upgrade 26 -> 48, DB isolation, provisioning, grants and compatibility are supported by the evidence. Full raw VM logs were not independently retrieved; reviewer did not execute live tests.

## R1 — P1: safe restore coordination (release blocker)

References: server.mjs:24, runtime-gate.mjs:3–7; Core addon_cli.py:1846–1855 at accepted Core revision.

The non-restorable queue/runner gates are an improvement and prevent historical codexhome flags from authorizing execution. However, Core automatically starts all restored services, and pg-boss starts with schedule/supervise/migrate enabled before operator reconciliation. Scheduling, expiry and retry state can therefore change while claims remain disabled.

Coordinate a separate, minimal generic Core Change Request for restore-state --no-start (or an equivalent verified offline recovery boundary). Do not implement Tasks-specific Core hooks or relax Core security. Require stopped owned services, validated restored identity/configuration, durable recovery fence across interruption, containers reconciled to restored mounts without automatic startup, offline inspection and explicit verified resume. Core recovery must not inadvertently start schedulers before reconciliation. Track the Core dependency and pin its accepted revision before final E2E. Do not modify the Core repository under this Tasks implementation assignment.

A stopped restore alone does not undo external actions or fence a worker that already obtained an attempt. Document and verify quiescing all workers, stopping new claims, draining or explicitly abandoning active work, reconciling schedules/jobs/attempts and external effects, and separate approval to resume. Ensure old external worker attempts cannot incorrectly settle restored work after reactivation; test the scenario and choose a justified safe recovery procedure/mechanism consistent with the existing attempt contract. Do not claim exactly-once delivery. Preserve queue and runner opt-in after restore/restart and reject historical activation flags.

## R2 — P2: uncertainty fence lost on Executor restart (implementation defect; merge blocker)

Reference: executor.mjs:10–11, 57–75; compose.addon.yaml:48.

The Executor correctly pauses on unconfirmed claim/heartbeat/settlement or ambiguous runner response. But uncertain is process-local, and restart unless-stopped can recreate the Executor while the queue and runner remain enabled. Automatic restart must not silently discard the safety decision.

Prefer a small fail-closed activation gate tied to the Executor process lifecycle, cleared before any polling, with a deliberate operator enable/resume after reconciliation; an equally safe alternative is acceptable with justification. Do not introduce a complex state subsystem merely for this. Distinguish known disabled/not-ready conditions from genuinely uncertain outcomes where appropriate without automatically resuming ambiguous work. Document ordinary restart behavior and operator commands. Verify crash/restart/recreate of Executor alone while other services remain enabled; no additional claim or runtime invocation until explicit approval. Retain native pg-boss recovery and existing per-attempt fencing.

## R3 — P2: missing fault-injection and recovery verification (acceptance blocker)

References: tests/ack-proxy.mjs:18–28, tests/standalone.sh:120–191, tests/core-e2e.py:192–259.

Retain the meaningful real post-commit acknowledgement-loss tests and active heartbeat outage tests. Extend coverage to:
- DB disconnect during settlement before commit; verify actual job/attempt outcome, no fabricated success and no blind retry.
- Executor crash/restart after an ambiguous claim/heartbeat/settlement, including the R2 gate.
- Interrupted restore after state mutation; verify Core recovery fence, retained recovery material and no execution before approved resume. Coordinate generic Core tests and actual Tasks E2E.
- Independent external worker holding an old attempt, shutdown/quiescence before restore and stale attempts after resume. Verify the documented recovery procedure, not merely repeated fresh claim rejection.
- Harmless externally persisted side-effect counter outside the restored snapshot, followed by lost acknowledgement/cancellation/restore. Demonstrate that rollback cannot undo the effect and that the operator reconciliation gate prevents unintended replay. Explicitly report residual at-least-once risks.

Use disposable resources and deterministic fault synchronization where practical. Do not substitute a lost HTTP response after commit for a pre-commit DB failure or synthetic Codex for real OAuth. No new exactly-once requirement or wholesale queue redesign.

## R4 — P2: unexplained snapshot failure (verification gap)

Reference: tests/core-e2e.py:211–225 and verification report.

One second safe-state snapshot failed with StateSnapshotError; diagnostic-only changes preceded a successful rerun. The cause is unknown; do not call it fixed. Repeat the full E2E multiple times on the final implementation in an isolated VM, retain useful sanitized diagnostics and assert actual intended failure causes rather than accepting arbitrary errors. If the snapshot problem recurs, localize it and resolve it before release. Do not weaken assertions or discard failed runs.

## Final acceptance and handoff

- Primary consumer implementation accepted in principle, not final implementation acceptance. R1–R3 block merge/release under Revision 2; R4 requires repeat verification before release. PR #1 is still a dependency and must be reviewed/accepted before the stacked PR #2 can merge to main.
- Provide exact Tasks and accepted Core SHAs, separate unit/lockfile/standalone and real Core E2E results, and one complete successful VM suite with mandatory tests executed, zero unexpected skips and verified cleanup. Retain existing tests and CI. Prepare copy-paste-ready commands for the operator on lima-switchboard-test; never use production Docker to test.
- Real Codex device login and Switchboard MCP OAuth, and crash recovery with the actual runtime remain unverified. Verify separately in an authorized isolated environment before enabling unattended production work. No private credentials in CI, no required paid calls in public CI. Report residual gaps explicitly.
- Keep PR #2 on the existing branch, report finding-by-finding disposition and remaining dependencies. Do not merge, deploy, migrate real tasks, change production resources, or begin TypeScript migration.
