# TypeScript migration — Stage 2 handoff

Approved JavaScript baseline: `069329aff217c3d034578367632d884984881c56` (PR #2). Stacked PR #3 targets `feat/shared-postgres-consumer`. Core compatibility pin: `2a259a5ddc53d831dd550622e0d3f8bd562541be` (PR #165). Final offline restore acceptance requires a separately accepted Core revision and any necessary functional fixes reviewed in JavaScript first.

## Scope and decisions

- Strict NodeNext ESM TypeScript 5.8.3; pinned Node 22.16.0, @types/node 22.15.30, @types/express 5.0.3. skipLibCheck applies to dependency declarations only, not application/test sources. No any or @ts-nocheck. Registry-generated lockfile from Actions run 46335898833, artifact 15339464155; original package entries unchanged, twelve dev-only entries added.
- Shared Zod contracts cover payloads, attempts, MCP responses, runner request/result/readiness, JSONL events and saved session. Indexed schema output cast reflects runtime schema/name correlation; historical pg-boss test validates its dynamically loaded constructor before using the common API. Valid wire data is preserved; invalid boundary data is rejected. Existing MCP registration uses the same raw input shapes.
- Compile maintained application and test modules. Production images run compiled .js modules only, preserve runtime dependencies, UID, mounts, network, read-only root and secret isolation. Separate test stages include smoke scripts and synthetic fixtures. Real Core E2E uses the actual production image and an isolated helper image compiled from the same source. No Core changes.
- Operator commands now use node queue-control.js, node executor-control.js, node auth.js with unchanged arguments. Development: npm ci --include=dev; npm run check; npm run build; npm test. dist is ignored. Earlier reports describe historical .mjs paths.

## Evidence

Local strict typecheck, two clean builds with identical checksums, eight compiled unit tests (zero failures/skips), shell syntax and Python AST checks passed using registry-generated dependencies from the preparation artifact. Exact eleven-tool MCP catalog (names, descriptions, schemas/defaults, annotations and execution metadata) was captured from the approved JavaScript registration using the pinned SDK's in-memory transport; compiled TypeScript registration matched it locally. Standalone tests compare actual HTTP tools/list to the fixture. All baseline fault/recovery tests retained. Local Docker is unavailable; CI and ARM64 live evidence are separate and must not be inferred from unit tests.

## Stage 3 (operator-only isolated acceptance)

Use the existing lima-switchboard-test VM. Do not count the compatibility-pin run as final acceptance. Once offline restore is accepted in Core, review any functional fixes on JS, propagate to TS, pin the exact accepted Core revision in both places and update the offline restore E2E before final testing.

```bash
RUN_ROOT="$HOME/tasks-pg-e2e.dSl3tb"
cd "$RUN_ROOT/tasks"
git fetch origin feat/typescript-migration
# Replace with exact final reviewed TypeScript SHA.
git checkout --detach <FINAL_TYPESCRIPT_SHA>
export TASKS_DISPOSABLE_DOCKER=1
export TASKS_CORE_CHECKOUT="$RUN_ROOT/core"
export TASKS_EXPECTED_SHA="$(git rev-parse HEAD)"
export TASKS_LOG_DIR="$RUN_ROOT/logs-typescript-$(date +%s)"
bash tests/run-vm-suite.sh </dev/null
```

Native ARM64 Node typecheck, build, eight-or-more unit tests, real PG standalone integration (pre-/post-commit faults, historical schema upgrade, production image inventory, exact MCP catalog), three complete Core E2Es, mandatory evidence markers and verified cleanup. Preserve every log, no retry-until-green. Final offline Core acceptance must prove stopped services, retained recovery material, unchanged offline schedules/attempt state, verified explicit resume, and all three gates disabled afterward. Current Core pin does not implement offline restore.

Real runtime check separately on an authorized isolated fixture with restricted profile: use node auth.js codex, node auth.js mcp https://<approved-isolated-switchboard>/mcp/unattended/, node auth.js status in runner with TTY. Verify permitted MCP read in harmless queued job, result/artifacts, a second invocation of same task_id for session reuse, cancellation and actual crash recovery. Approve queue, runner and Executor separately; disable and stop afterward. Never publish credentials, OAuth callbacks, private artifacts or prompts. Not performed here.

Stage 2 is not release acceptance. PR #1/#2 and offline Core dependency remain open. Prior unexplained snapshot failure needs repeat E2E evidence. No merge, deployment, production migration or activation.
