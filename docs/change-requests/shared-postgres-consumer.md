# Change Request — Tasks: consume Switchboard-managed PostgreSQL

Status: proposed for implementation; production rollout requires Core acceptance.
Date: 2026-11-29

## Context and sequencing

The renamed repository onogai/agent-switchboard-tasks contains the pg-boss-based Tasks implementation. The local Executor and Codex Runner are currently in feature/codex-executor (PR #1, reviewed head b8f7a8fd6a459b91948490252c70984175a3483b). This change is based on that implementation, not the older two-service main branch.

Core's shared PostgreSQL contract is defined in onogai/agent-switchboard, branch feat/shared-postgres-provisioning, docs/change-requests/shared-postgres-provisioning.md. Its implementation is under review; verify the final accepted contract before release. Development may proceed against that feature branch in disposable environments. Do not merge/deploy against an unaccepted Core implementation.

Implement this change independently of the TypeScript migration described in [typescript-migration.md](typescript-migration.md). First stabilize the infrastructure integration in the existing JavaScript implementation, then perform a behavior-preserving language migration separately. Coordinate PR #1 before merging this change; do not silently bypass its review.

## Objective

Tasks becomes a schema-v2 consumer of a deployment-owned PostgreSQL server. Core owns allocation, administration, credentials and lifecycle of a unique database and login role for this add-on installation. Tasks owns only its application schema and pg-boss migrations within that database. No database or credential is shared with other applications.

## Implementation

### Manifest and production Compose

- Add flat `postgres: true` to the existing schema-v2 manifest. Remove the embedded PostgreSQL service from the declared service inventory, Compose, and production build path. Remove the local postgres state directory declaration and the manually generated pgpassword entry from secret_files; Core provisions the reserved managed password itself.
- Keep the MCP service, Executor and Codex Runner. Retain codexhome/artifacts and mcptoken/runnertoken; retain icon, bearer authentication, MCP path/port and existing container hardening. Adjust service names, aliases and references consistently.
- Complete the internal Tasks2 -> Tasks rename where it affects product identity: manifest id/name, Compose services, package name, documentation, test names and current install URL. Preserve MCP tool names, request/response schemas, queue behavior and stable task/session semantics; do not gratuitously rename logical queues or pg-boss schemas. New installation uses the intended instance name tasks. Explicitly document resulting Gateway source/public-name changes and fresh approval/grants; do not rename existing installations implicitly.
- Use required installer-provided values in the queue service:
  - PGHOST = SWITCHBOARD_POSTGRES_HOST
  - PGPORT = SWITCHBOARD_POSTGRES_PORT
  - PGDATABASE = SWITCHBOARD_POSTGRES_DB
  - PGUSER = SWITCHBOARD_POSTGRES_USER
  - PGPASSWORD_FILE = /run/secrets/pgpassword (read-only bind of the managed instance secret).
- Remove the dependency on the embedded PostgreSQL Compose service. Core installer ensures infrastructure readiness; the Tasks process must handle unavailable DB startup/restart safely, report unhealthy until pg-boss initialization succeeds, and recover when DB connectivity returns (using the existing restart policy or bounded reconnect behavior). No unsafe queue recreation or hidden fallback database.
- Only the Tasks MCP service receives DB connection parameters and the password mount. Executor and Runner must not receive DB credentials or administrative privileges. Preserve their existing separate MCP/runner authentication and the Runner's lack of queue credentials. Do not expose host ports, add Docker socket access, use new networks, or relax Compose policy.
- Validate required config at startup; do not print credentials or allow silent defaults to the administrative postgres database. Reuse existing PgBoss connection/migration implementation unless a specific compatibility fix is necessary.
- No database provisioning, role creation, privileged extension setup, credential rotation, or backup service implemented inside Tasks. Use Core lifecycle and safe-state support.

### CI and verification

Replace the embedded production DB dependency with a test-only PostgreSQL fixture or disposable Core deployment. Test-only Compose/config may provision test databases, but must not be used by the production manifest. Keep credentials private, run on an isolated non-production Docker runner, and ensure cleanup is limited to owned test resources. Use pinned compatible versions.

Retain all current MCP and Executor/Runner smoke tests; update service names and test configuration. Add actual tests using the Core shared PostgreSQL contract, not only mock environment values. Use a restricted per-installation role/database; prove that pg-boss initializes and performs schema migrations without elevated PostgreSQL privileges. Run a real installer scenario with a compatible Core revision, registration/discovery, and test profile approvals/grants. Test two independent Tasks installations where feasible, DB isolation, application data persistence after restart, and Core safe-state backup/restore on a disposable queue. Do not let CI silently skip required live coverage. Report any inability to run or verify a case as a release blocker.

Test disabled-by-default executor behavior, actual MCP scheduling, job claim, heartbeat, completion, retries, stale attempt rejection, and synthetic Codex execution/session reuse. Preserve actual CLI installation check; synthetic execution is not proof of real authentication or model execution. Verify operator auth helper with real Codex login and Switchboard OAuth in an authorized isolated test environment before enabling unattended execution; do not require paid model calls or private credentials in public CI. Report outstanding OAuth/crash recovery limitations separately.

## Installation and transition

This is a new-install contract, not an in-place upgrade from the two-service or four-service standalone-DB deployment. Core intentionally rejects structural dependency/service/secret inventory changes. Do not bypass its validation. Document fresh installation with the renamed repository and explicit target, prerequisites and accepted Core revision. For existing test installations, provide a non-destructive archive/reinstall procedure with operator approval. No implicit data copy, deletion or automatic reattachment of old DBs, credentials, schedules, history, grants or sessions.

Production legacy rule migration is a separate operator-approved task. Rules have been backed up privately; do not include them, credentials, real prompts or histories in this public repository. Do not activate unattended jobs, import rules, or perform production deployment. Start with a harmless test rule only after deployment is separately approved.

## Acceptance criteria

- Production manifest contains postgres:true, declares exactly the three application services and no embedded DB state/service/managed-password declaration.
- Core supplies the DB/user/password; actual restricted-role pg-boss initialization and all queue operations pass.
- No DB credential reaches Executor/Runner, logs, Compose environment or Git; password is mounted read-only only into the queue service.
- Actual Core installer, registration/discovery and profile/tool checks pass; restart preserves data and credentials. Two installations use separate allocations; verify negative cross-DB access.
- DB unavailability is handled safely; no fallback or hidden destructive migration; queue state survives restart and Core-supported backup/restore.
- Existing MCP tool contracts, scheduler, attempt fencing, executor opt-in and Codex session/artifact behavior are preserved.
- Updated documentation accurately states install/upgrade limitations and test results; no obsolete repository URL or production embedded PostgreSQL instructions.
- CI and required integration checks pass; all limitations explicitly disclosed. No merge/deploy until Core and dependent PRs are accepted.

## Deliverables

Commit implementation and tests on feat/shared-postgres-consumer. Open a stacked PR against feature/codex-executor if PR #1 remains open; otherwise target main after reconciling with its accepted changes. Report exact revisions of Core and Tasks used for tests, results, residual risks and deviations. Do not merge/deploy. TypeScript migration is the next separate PR, not part of this change.
