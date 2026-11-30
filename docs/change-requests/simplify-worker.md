# Simplify the local Worker

## Goal

Reduce deployment and operational complexity and give the Worker only the queue permissions it actually needs.

## Architecture

- A Worker instance contains the generic Executor and exactly one configured and authorized Runner. Keep them separate as code modules, with a direct function-call interface for the local Codex CLI adapter. The Runner interface should also be suitable for a future remote execution adapter.
- Deploy Tasks and Worker as two containers. Each Worker owns its runtime credentials and persistent configuration/session state; credentials of other Worker instances are not mounted into it.
- Tasks exposes an authenticated Worker REST API with four operations: claim, heartbeat, complete and fail. Use a dedicated worker credential accepted only by these endpoints. The existing MCP credential and public MCP API remain separate.
- Reuse the existing queue operations and validation for REST and MCP. Preserve exact-attempt settlement, heartbeat, retry and scheduling semantics.
- Remove the separate Runner HTTP service, its token, its independent activation gate and the corresponding Compose/manifest wiring. Manage local execution at the Worker level; preserve the existing explicit queue and Worker activation semantics.

## Accepted security boundary

The runtime shares the Worker's container and may gain access to its worker credential. This permits claiming jobs, reading claimed payloads, heartbeats and settling attempts, but does not grant schedule management, job creation, general MCP access or database credentials. Runtime access to other tools remains governed by its configured MCP grants.

## Acceptance

- Fresh managed installation has two application containers; the queue service alone receives PostgreSQL credentials.
- Worker credential cannot authenticate to the public MCP API or invoke administrative queue operations. The MCP credential does not grant access to the dedicated Worker API.
- A queued job is claimed, executed through the Codex adapter and settled through REST. Preserve Codex login/OAuth, sessions, result, usage and artifact behavior.
- Existing external MCP workers remain compatible, with the same eleven tools and schemas.
- Adapt existing tests to the new architecture and run CI. Report the resulting simplification, any remaining limitations and the exact installation/authentication commands.

The current three-service Tasks version has not been installed successfully in production; target a fresh managed installation and preserve the existing archived legacy data. Implementation belongs in the Tasks repository.
