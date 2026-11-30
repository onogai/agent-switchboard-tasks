# Automatic Tasks execution lifecycle

## Goal
Normal installation, successful update, restart and host reboot automatically resume Queue and Worker. No manual enable or UI. Explicit pauses persist; missing old tmpfs intent means enabled. Missing authentication is readiness, not a pause.

## Safety
- Replace startup resets with persistent pause markers. Routine pause prevents new claims, not exact-attempt heartbeat or settlement.
- Record one durable local in-flight marker before claim; clear only after confirmed empty response or settlement. Preserve ambiguous and interrupted attempts across restart, block new Queue and Worker claims until reconciliation. Do not change pg-boss retry behavior or external worker ownership of their own attempts.
- Reuse the existing Core recovery fence through a dedicated read-only lifecycle directory outside snapshots, including legacy fence compatibility. Both internal and external claims remain blocked until verified update/recovery commit. Health and MCP discovery remain available.
- Use the existing CLI commands; log a clear recovery reason and the installed host path to recover.sh. The script identifies the installed containers, asks for explicit reconciliation confirmation, acknowledges local recovery with Worker stopped, and restarts it. It cannot clear Core fences; use existing Core recovery commands. Keep deliberate pauses.
- Preserve service/secret inventory, credentials, jobs, artifacts, native sessions and grants. No UI, API, new service, backup redesign or separate queue.

## Acceptance
Adapt existing CI and managed E2E: automatic startup/readiness, persistent pause and draining, lost acknowledgements and interrupted active execution across restart/recreate, external claims during a real Core candidate fence, restore and explicit recovery, existing exact-attempt tests. Document operator commands and one-time old gate migration.
