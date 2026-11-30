# Change Request — Tasks: migrate JavaScript to TypeScript

Status: approved sequencing; implementation handoff is conditional on independent JavaScript baseline review. Final integration and release acceptance remain pending.
Revision: 2 (revised sequencing; full manual acceptance deferred to final TypeScript revision).
Date: 2026-11-30
Predecessor: [Shared PostgreSQL consumer](shared-postgres-consumer.md)

## Sequencing and acceptance gates

1. **Stage 1 — JavaScript implementation acceptance (migration baseline only).** Complete the functional changes and automated regression/integration tests for R1–R4 in feat/shared-postgres-consumer (PR #2), including any Tasks-side adaptation required by the separate Core offline-restore change. Independent code review of the exact functional revision and successful available automated CI are sufficient to approve it as the TypeScript migration baseline, provided the reviewer finds no unresolved implementation defect that would make migration unsafe. Record the approved SHA, CI results and any outstanding verification or Core dependency. This is not final integration acceptance, merge authorization or release acceptance. Full operator-run ARM64 integration/recovery acceptance is deliberately deferred to Stage 3. Existing requirements remain mandatory; defer execution of the full live suite, not the implementation or preparation of its tests. Do not treat untested scenarios as passed.
2. **Stage 2 — TypeScript migration.** Create feat/typescript-migration directly from the exact independently reviewed and accepted feat/shared-postgres-consumer revision, as a stacked PR targeting feat/shared-postgres-consumer. PR #2 remains stacked on feature/codex-executor (PR #1) until the predecessor chain is reconciled. Neither predecessor needs to be merged for migration to begin. Keep functional changes and the TypeScript-only refactor independently reviewable; record the JavaScript baseline SHA. Run typecheck, build, unit tests and available automated CI during migration. No unrelated changes or new functionality.
3. **Core dependency and subsequent functional changes.** If the separate generic Core offline-restore change requires further Tasks behavior changes, implement and independently review those changes in the JavaScript branch first, with relevant automated regression checks. Propagate the accepted changes into the TypeScript branch by updating its predecessor baseline (prefer rebase where safe, or a documented merge with equivalent reviewability), adapting them to typed code and updating tests without losing coverage. Record the updated JavaScript SHA and accepted Core SHA; review the adapted changes and rerun affected automated checks. Do not create competing functional implementations or weaken restore/recovery guarantees. Keep the Core change in its own repository/PR; do not patch around Core policy. Migration can proceed on an approved JavaScript baseline while Core acceptance is pending, but any unresolved dependency blocks final acceptance.
4. **Stage 3 — Final integration acceptance.** Run the complete mandatory acceptance suite against the final TypeScript code and the exact final accepted Core revision on the existing isolated ARM64 Lima VM, including all previous R1–R4 scenarios, a full successful aggregate run and required repeat E2E verification. Run real Codex authentication, Switchboard OAuth and actual runtime test execution separately in an authorized isolated environment; synthetic results are not proof of those checks. Supply exact revisions, copy-paste-ready commands, counts, logs, cleanup evidence, and remaining risks. Any functional changes after testing require relevant retesting; final acceptance must apply to the code intended for release.
5. **Release acceptance.** Independent final review, accepted Core offline-restore capability, all mandatory live/automated checks, acceptance of PR #1, PR #2 and the TypeScript PR, and resolution of outstanding blockers are required before release. No predecessor or TypeScript PR is to be merged as part of this assignment. Obtain separate explicit authorization for merge, deployment, production rule migration and activation. Do not modify production resources.

This revision supersedes the earlier sequencing requirement to complete the full JavaScript manual acceptance cycle before migration, and the preference to branch from main after merging. It does not waive any substantive acceptance criterion in the predecessor CR, its implementation review or this CR.

## Objective

Migrate the complete Tasks application codebase from JavaScript ESM (.mjs) to TypeScript while preserving runtime behavior and existing architecture. Use Node.js and pg-boss; this is not a rewrite of the queue engine, API, database contract or execution system. Separate this refactor from the infrastructure migration so regressions can be attributed and reviewed independently.

## Scope

- All maintained application modules, including MCP server, Executor, Runner HTTP service, Codex adapter and operator authentication helper.
- Maintained smoke/integration tests and synthetic Codex test fixture; keep test-only code outside production images.
- TypeScript configuration, dependency lockfile, package scripts, Docker builds, Compose entrypoints, CI and developer/operator documentation.
- Shared explicit types for task/job payload, attempt identity, MCP responses, runner request/result, usage/artifact metadata, config, session state and failure paths. Reuse pg-boss, MCP SDK, Node and Zod types rather than duplicating library internals.

## Implementation requirements

1. Inspect the independently reviewed JavaScript migration baseline and its recorded automated test evidence. Capture current MCP tool contracts and representative success/failure behavior before editing.
2. Use strict TypeScript with appropriate Node ESM module/resolution settings. Pin compatible TypeScript/Node type dependencies and reproducible npm dependency resolution; use the existing runtime major unless a separately justified blocker requires a change. Prefer compile-to-JavaScript with a deterministic build and production runtime running compiled ESM. No reliance on experimental runtime type stripping or development loaders in production. Maintain stable operator commands or explicitly document changed command paths.
3. Convert source modules and tests to .ts. Introduce narrowly scoped shared types and use schema inference where Zod/runtime JSON validation already exists. External MCP/HTTP/JSONL/config data remains untrusted at runtime; parse/validate unknown data at the boundary. Preserve existing schemas and contract semantics. No blanket any, @ts-nocheck, or unsafe type assertions used merely to silence compilation; document and justify unavoidable library boundary casts.
4. Preserve queue configuration, pg-boss scheduling/retry/heartbeat/attempt fencing, MCP names/schema/response shape, execution timeouts, cancellation, session reuse, opt-in behavior, structured results, artifact paths, authentication and existing security boundaries. Preserve the shared PostgreSQL manifest/secret contract; no new DB migrations or changes to data format.
5. Adapt Dockerfiles to build compiled output with pinned build dependencies and retain only runtime dependencies/artifacts in production images. Preserve nonroot UID, read-only root filesystem, private mounts/network, secret access and separation between queue/Executor/Runner. Do not include synthetic Codex or test artifacts in production. Update Compose entrypoints and CI tests to run compiled code, not an unrepresentative parallel implementation.
6. Run strict typecheck, build and available automated checks during migration. At Stage 3 run the complete existing and extended MCP/Executor/Runner integration tests against real disposable PostgreSQL and the final accepted Core installer, including all R1–R4 negative/error-path and recovery tests. Verify operator authentication helper and production command paths; real OAuth/model invocation only with separately authorized credentials/environment. Compare contracts and observable behavior against predecessor baseline. Report unverified cases, do not treat synthetic execution as a real model test.

## Out of scope

No changes to Core, shared database provisioning, queue API redesign, new UI, task rule migration, multi-worker orchestration, new runtime provider or production deployment. Do not use the refactor as an opportunity to change dependency versions or fix unrelated behavioral issues; report such findings separately, or obtain approval for necessary compatibility fixes. No rewrite to Python.

## Acceptance criteria

- All maintained JavaScript source and relevant test fixtures are migrated to TypeScript (compiled JavaScript artifacts may be produced by the build).
- Strict typecheck and deterministic build succeed; no broad type-system suppression.
- Runtime validation remains effective, especially on untrusted external payloads.
- Existing MCP contracts, data persistence and behavior are unchanged and exercised by regression/integration tests.
- Production images execute compiled output, retain existing isolation and contain no fake Codex fixture or unnecessary development dependencies.
- Docs, CI and operator commands match actual build/runtime behavior.
- Report exact approved JavaScript baseline, final TypeScript and accepted Core commits, test counts, evidence, limitations and deviations; mandatory live tests cannot be silently skipped. Stage 1 implementation acceptance is not final integration or release acceptance.

## Delivery

After independent JavaScript implementation acceptance (Stage 1), create feat/typescript-migration from the exact approved feat/shared-postgres-consumer revision and open a dedicated stacked PR against that branch. Keep PR #1 and PR #2 unmerged. Propagate later reviewed JavaScript functional fixes as described above. Preserve the JavaScript baseline for comparison. Report Stage 2 implementation results separately from Stage 3 integration results and final release readiness. Do not merge, deploy or migrate production tasks.
