# Change Request — Tasks: migrate JavaScript to TypeScript

Status: proposed follow-up, implement after shared PostgreSQL consumer change is accepted.
Date: 2026-11-29
Predecessor: [Shared PostgreSQL consumer](shared-postgres-consumer.md)

## Objective

Migrate the complete Tasks application codebase from JavaScript ESM (.mjs) to TypeScript while preserving runtime behavior and existing architecture. Use Node.js and pg-boss; this is not a rewrite of the queue engine, API, database contract or execution system. Separate this refactor from the infrastructure migration so regressions can be attributed and reviewed independently.

## Scope

- All maintained application modules, including MCP server, Executor, Runner HTTP service, Codex adapter and operator authentication helper.
- Maintained smoke/integration tests and synthetic Codex test fixture; keep test-only code outside production images.
- TypeScript configuration, dependency lockfile, package scripts, Docker builds, Compose entrypoints, CI and developer/operator documentation.
- Shared explicit types for task/job payload, attempt identity, MCP responses, runner request/result, usage/artifact metadata, config, session state and failure paths. Reuse pg-boss, MCP SDK, Node and Zod types rather than duplicating library internals.

## Implementation requirements

1. Inspect the accepted predecessor code and test baseline. Capture current MCP tool contracts and representative success/failure behavior before editing.
2. Use strict TypeScript with appropriate Node ESM module/resolution settings. Pin compatible TypeScript/Node type dependencies and reproducible npm dependency resolution; use the existing runtime major unless a separately justified blocker requires a change. Prefer compile-to-JavaScript with a deterministic build and production runtime running compiled ESM. No reliance on experimental runtime type stripping or development loaders in production. Maintain stable operator commands or explicitly document changed command paths.
3. Convert source modules and tests to .ts. Introduce narrowly scoped shared types and use schema inference where Zod/runtime JSON validation already exists. External MCP/HTTP/JSONL/config data remains untrusted at runtime; parse/validate unknown data at the boundary. Preserve existing schemas and contract semantics. No blanket any, @ts-nocheck, or unsafe type assertions used merely to silence compilation; document and justify unavoidable library boundary casts.
4. Preserve queue configuration, pg-boss scheduling/retry/heartbeat/attempt fencing, MCP names/schema/response shape, execution timeouts, cancellation, session reuse, opt-in behavior, structured results, artifact paths, authentication and existing security boundaries. Preserve the shared PostgreSQL manifest/secret contract; no new DB migrations or changes to data format.
5. Adapt Dockerfiles to build compiled output with pinned build dependencies and retain only runtime dependencies/artifacts in production images. Preserve nonroot UID, read-only root filesystem, private mounts/network, secret access and separation between queue/Executor/Runner. Do not include synthetic Codex or test artifacts in production. Update Compose entrypoints and CI tests to run compiled code, not an unrepresentative parallel implementation.
6. Run strict typecheck, build, existing MCP/Executor/Runner integration tests against real disposable PostgreSQL and compatible Core installer, and negative/error-path tests. Verify operator authentication helper and production command paths; real OAuth/model invocation only with separately authorized credentials/environment. Compare contracts and observable behavior against predecessor baseline. Report unverified cases, do not treat synthetic execution as a real model test.

## Out of scope

No changes to Core, shared database provisioning, queue API redesign, new UI, task rule migration, multi-worker orchestration, new runtime provider or production deployment. Do not use the refactor as an opportunity to change dependency versions or fix unrelated behavioral issues; report such findings separately, or obtain approval for necessary compatibility fixes. No rewrite to Python.

## Acceptance criteria

- All maintained JavaScript source and relevant test fixtures are migrated to TypeScript (compiled JavaScript artifacts may be produced by the build).
- Strict typecheck and deterministic build succeed; no broad type-system suppression.
- Runtime validation remains effective, especially on untrusted external payloads.
- Existing MCP contracts, data persistence and behavior are unchanged and exercised by regression/integration tests.
- Production images execute compiled output, retain existing isolation and contain no fake Codex fixture or unnecessary development dependencies.
- Docs, CI and operator commands match actual build/runtime behavior.
- Report final commit, test counts, evidence, limitations and deviations; mandatory live tests cannot be silently skipped.

## Delivery

After the predecessor PR has been accepted, create a separate feature branch from its accepted revision (prefer main after merge), e.g. feat/typescript-migration. Keep this a dedicated PR. Do not merge or deploy. The original JavaScript version remains the known behavior baseline until this PR is reviewed.
