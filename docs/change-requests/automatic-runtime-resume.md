# Automatic Tasks execution lifecycle

## Goal

Tasks is a self-contained capability for autonomous deferred execution. Normal installation, update and restart must not require an operator to enable the Queue or Worker manually. Preserve genuine recovery safeguards and allow operation from Manager instead of a terminal.

## Required behavior

| Scenario | Queue / Worker |
| --- | --- |
| Fresh installation | Enabled by default. Queue ready after successful startup; local Worker waits for configured runtime readiness/authentication, then starts claiming automatically. |
| Successful managed update | Automatically resume the previous operator intent, without additional approval. |
| Normal service/container restart or host reboot | Automatically resume the previous operator intent, subject to readiness and unresolved recovery conditions. |
| Explicit operator pause | Remains paused across updates, restarts and reboots until explicitly resumed. |
| Uncertain claim, heartbeat, settlement, or interrupted in-flight execution | Persist a recovery block before further claims; no blind replay or automatic clearing after restart. |
| Offline restore / failed or interrupted managed update | Preserve the existing recovery fence and explicit reconciliation/approval requirement. Restoring a backup must not silently re-enable external execution. |

Separate persistent operator intent (enabled by default) from transient readiness, maintenance, and a durable recovery block. Missing/expired runtime authentication is a readiness issue, not an administrative pause. A ready/authenticated worker resumes automatically when the readiness condition is resolved, unless paused or recovery-blocked.

On upgrade from the old container-local gates, treat missing new persistent intent as enabled by default. Do not infer an intentional pause merely from absent tmpfs files. Document this one-time migration behavior and preserve all jobs, credentials, config, artifacts, sessions and grants.

## Execution and lifecycle safety

- Review the current queue and executor startup resets in server.ts, executor.ts and runtime-gate.ts. Replace those unconditional resets.
- A routine operator pause should prevent new claims, not interrupt or prevent settlement/heartbeat of an already claimed attempt. Keep exact-attempt settlement and existing pg-boss behavior. Distinguish graceful draining from a hard recovery block.
- Do not weaken the existing managed-update, backup, offline restore, or explicit resume contract. Candidate services must not claim/execute jobs before the managed update has successfully committed and validated tool contracts. A failed/interrupted candidate must not acquire jobs simply because containers restarted. Cover external worker claims as well as the built-in executor. Review the Core recovery fence lifecycle: it currently lives outside the mounted add-on state and the old temporary gates were part of the safety mechanism. Ensure safety even when an older snapshot contains enabled intent. Use the smallest compatible mechanism; if a generic Core lifecycle change is required, propose it explicitly before implementation. No Tasks-specific logic in Core.
- Persist ambiguous/in-flight recovery information across process/container loss (including a crash between claim and response or settlement and response). Do not create a second queue, duplicate job history, or retry a runtime blindly. Avoid treating a routine known idle restart as a recovery incident.
- Keep Tasks self-contained, existing Worker REST credential isolation, MCP grants and service inventory. Do not expose runtime credentials, arbitrary Docker/host commands, or add an independent orchestration service.

## Manager UI

Provide a compact Tasks panel using the existing managed add-on UI ingress/proxy. Show Queue and Worker separately, their operator intent and effective state (running/enabled, paused, waiting for readiness/authentication, maintenance or recovery-blocked), with a short reason when blocked. Offer pause/resume controls; recovery acknowledgement must be explicit and distinguishable from routine resume. Use existing authenticated Manager access, no new public endpoints or separate login. Keep existing operator CLI commands working against the same state. Authentication setup remains the existing terminal flow; no OAuth UI redesign.

## Acceptance

- Fresh managed installation needs no manual enable; an unauthenticated worker waits, then automatically claims after authentication/readiness.
- Normal update, restart/recreate and host restart (or equivalent durable-state test) resume enabled execution and retain deliberate pause.
- Routine pause drains current work without losing settlement; normal transient readiness loss recovers automatically.
- Lost claim, heartbeat and settlement acknowledgements, interrupted active execution, failed/interrupted managed updates and offline restore do not allow unauthorized/repeated execution across restart. Explicit recovery resumes only after reconciliation.
- Candidate startup/health/MCP probing cannot execute queued work before successful update commit. Check a queued job and external claimant.
- Preserve existing production data and OAuth configuration; run standalone CI and the real managed Core E2E, adapting previous tests that assumed startup is always disabled. Do not remove negative safety tests just to make auto-start pass.
- Test Manager controls and effective-state display. Update README and operator instructions.

Prioritize simplicity. Report any need for a Core change or a material change to the recovery contract before implementation. No unrelated features.
