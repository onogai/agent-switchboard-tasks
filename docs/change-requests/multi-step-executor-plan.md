# Multi-step Executor — implementation plan

**Revision:** 1  
**Date:** 2026-12-03  
**Status:** Proposed; implementation not started  
**Architecture:** [Multi-step Task Execution](multi-step-executor.md)  
**Baseline:** `8d06b1d1ba36c3a717c3abcdf5a4c918925761af`

The plan is deliberately staged. Keep the product CR stable; record concrete contracts and discoveries here. Stop at review checkpoints. Do not merge or deploy without separate approval.

## 0. Compatibility spike and contracts

Current Tasks uses Node 22.16.0 (Debian Bookworm slim), TypeScript 5.8.3, strict NodeNext/ESM, MCP SDK 1.26.0, pg-boss 12.40.0 and Zod. Both Queue and Worker images use this Node version. Confirm the baseline before implementing.

### OWS SDK

- Target OWS DSL 1.0.3 and the official `@openworkflowspec/sdk`. The GitHub v1.0.3 release exists (23 November 2026), but its tagged source reported package version 1.0.3-alpha8. Do not assume a stable npm publication; inspect npm metadata and test the actual published package. SDK 1.1 alpha is not required.
- Pin a verified compatible release and lockfile. Compile with the current strict TS configuration and run the actual Node import and validation in the existing image. Prefer the SDK's types, parser and validator; use existing validation dependencies where practical. Do not add a duplicate YAML parser or schema validator unnecessarily.
- SDK is not an interpreter. Verify the supported schema against the precise subset and local call syntax. Prepare small SDK-validated Task Definitions for the three scenarios below. Earlier illustrative binding names were not validated.
- If the intended release is unavailable or incompatible, record the blocker and review the smallest viable alternative before changing the DSL version or upgrading the stack.

References: [SDK releases](https://github.com/open-workflow-specification/sdk-typescript/releases), [OWS 1.0.3 specification](https://github.com/open-workflow-specification/specification/tree/v1.0.3).

### jq

Use `jq-wasm@3.0.0-jq-1.8.2`, already installed and exercised by the operator in an ephemeral Node 22.16.0 container. No runtime npm dependencies. Benchmark input: 100 events with 500-character text, expression `.events | map(.id)`, 100 iterations, mean 1.5797 ms. RSS in MiB: baseline 42.44, import 44.18, initialized 47.32, first call 84.04, after 100/idle 88.29; idle delta 45.85. External memory 1.47 -> 17.82 MiB. This is a standalone process measurement, not incremental RSS in the full production Worker. The accepted trade-off is a modest memory cost for a direct library call instead of native jq subprocess management.

Use one lazily initialized instance per process that executes expressions. No worker threads, subprocesses, pools, expression caches or explicit unloading. Typical expressions are small JSON operations. Synchronous evaluation can block the Node event loop on pathological expressions; this is a consciously accepted limitation for trusted, authorized definitions with bounded normal input. Do not claim hard cancellation or hard sandboxing for arbitrary jq programs. Review the trust boundary before exposing definition creation to less-trusted principals. Check actual WASM filesystem/environment behavior; do not make real credentials available in expression variables. No elaborate isolation architecture unless a concrete requirement emerges.

Verify the published API, `--argjson` or equivalent for context variables, expression errors, JSON string input and result cardinality. A condition must produce the agreed boolean result; a value expression must have the documented single-value semantics. Never quietly discard multiple results or treat an error as false/empty. Reuse jq, not a homemade expression parser.

References: [jq-wasm](https://github.com/owenthereal/jq-wasm), [memory limitation report](https://github.com/owenthereal/jq-wasm/issues/17). Do not repeat the standalone benchmark unless needed; measure representative Worker memory after integration.

### Supported subset and definition contract

Start with `document`, top-level sequential `do`, `call`/`with`, `if`, `input.from`, `output.as`, inline `output.schema`, `export.as`; add `set` only if a real example benefits. Preserve OWS strict expression delimiters and raw/transformed input/output/context semantics. Explicitly document available variables and data scope. A skipped step passes through its raw input according to OWS, without calling the binding or exporting a result. Verify defaults and transformation order against the pinned specification. No automatic interpolation or second evaluation of returned text.

Use two local call bindings (MCP and Agent); resolve their exact OWS-compatible notation during the spike. A locally configured Core endpoint replaces arbitrary author-supplied transport/credentials. Tool names and binding names are static. Data values may be computed from results, not execute arbitrary commands. Reject unsupported properties, flow directives, remote schemas/catalogs and constructs. No for/fork/switch/try, wait/listen/emit, shell/script/container execution, or OWS scheduling/retry. This is a supported subset, not a conformant general OWS runtime.

Choose the additive Task/Job payload field and unambiguous legacy dispatch. Retain the current queue storage and immutable execution input for each Job. Define agent step fields and structured result contract using existing Runner conventions where possible. Do not conflate an agent's business output with Job settlement status. Choose stable step identity, session semantics, artifact addressing and usage aggregation. Verify actual tool contracts, permission boundaries and data flow with examples; avoid dynamic tool-name resolution. For dates use only the runtime values required by the acceptance cases, with explicit scheduled vs actual execution time and timezone semantics.

**Exit:** exact dependency pins, working import/compile, validated examples, documented supported subset and agreed binding/legacy/readiness/authorization contracts. Record results here. No production behavior changes during the spike.

## 1. Foundation — deterministic step execution

- Add shared standard + subset validator, used by a read-only MCP tool (name to be agreed, e.g. `tasks_validate_definition`) and by Task upsert/Job creation for new definitions. Reject invalid or unsupported definitions before queueing. Preserve legacy payload validation. Validate static binding/tool contracts where available; jq syntax validation to the extent supported by the selected library, with dynamic arguments/outputs/permissions checked at runtime. Do not promise complete static analysis of arbitrary expressions.
- Build a small sequential evaluator over SDK types, with one execution context per attempt. Keep the current Executor's Job lifecycle, heartbeat, deadline, abort signal, single-slot lock, pause controls and exact-attempt settlement. Check cancellation before starting further steps; asynchronous calls must honor the remaining deadline. Reuse existing error classification and logs. No new persistent state.
- Connect the existing MCP SDK to Core private MCP using the installer `core_mcp_profile` dependency, read-only `coretoken` provisioning and the verified internal endpoint. Tasks currently lacks this dependency; mount it only in Worker, not Queue or the agent's accessible workspace. Keep Worker REST token and Codex OAuth separate. Verify profile grants and actual direct tool exposure. Do not allow arbitrary endpoints or new privilege escalation through Job creation; if the existing authorization contract is insufficient, review the minimum necessary change before enabling this path. Verify that agents cannot read the private credential through the chosen sandbox/mount layout.
- Normalize tool results for step data: prefer structuredContent over duplicate text; preserve nonduplicate information and meaningful errors. Distinguish tool/transport failures and domain failures from successful empty output; no quiet truncation of essential data. Use compact explicit inputs and ordinary size bounds, not a new storage system.
- Address the existing `runner.ready()` pre-claim gate. Deterministic execution and skipped agent calls must not need Codex readiness. Decide how to check readiness at the needed agent step without draining scheduled Jobs on known auth failure or adding a durable waiting state. Preserve legacy behavior where practical. Document the trade-off; no new recovery or requeue protocol without review.

**Exit:** deterministic-only and conditional Jobs, actual MCP integration, validator/API compatibility, empty and failed steps, correct context behavior, lifecycle regression tests.

## 2. Agent step and first acceptance — Telegram Feedback

Reuse the existing Codex Runner. It currently uses one fixed output schema, artifact directory per Job/attempt and a session key based on Task ID. Adapt only what multiple invocations require:

- Each agent step has explicit instructions, selected structured input, allowed tools, model/effort and output contract. Preserve existing native app/MCP overrides, sandbox, OAuth, hooks and file-artifact security. No implicit whole-context transfer and no agent-generated executable step lists.
- Use step-scoped artifacts and independent session identity. Preserve legacy artifact API/session behavior; choose a minimal additive way to inspect new step artifacts. Aggregate actual usage and duration at Job level, retain concise step diagnostics, avoid secrets/raw sensitive data in logs.
- Failure or invalid structured result stops dependent steps. Retain exact-attempt fencing and abort/await semantics for the Runner. The Job shares one deadline and one heartbeat; no per-step lease, retry or settlement.

Telegram Feedback acceptance definition: read Inbox using explicit destination/context/event type; if empty, succeed without profile/agent. Otherwise read Shopping Profile and have the agent interpret the events and propose a scoped change. Update profile using its version/ETag where required (a scoped agent write is acceptable only if justified). ACK only successfully processed IDs from the original batch; no arbitrary IDs from the model. Update failure must not ACK. Handle repeated unacknowledged feedback without duplicating profile changes. Verify actual inbound destination configuration and tool contracts rather than assuming a production feedback Task already exists.

**Exit:** multiple independent agent steps (including a small synthetic example), legacy compatibility, structured result and artifacts, empty Inbox without Codex, failed update without ACK, correct success path.

## 3. Chollometro acceptance

Use the existing `chollometro-hot` Task as a baseline, without changing production. Read RSS with its existing checkpoint and parameters; only read Shopping Profile for a nonempty successful batch. Agent evaluates all entries, shortlists 3–5 where appropriate and may use allowed article/deal tools for targeted research. Fixed delivery to shopping and ACK are deterministic steps. A nonempty processed batch gets the required report even when no recommendation is made. Empty batch needs neither Knowledge nor agent nor Telegram; ACK an empty batch if its contract requires it. Delivery failure/unknown result must not ACK.

Compare current and multi-step behavior using equivalent inputs: turns, input/output/cached tokens, model time, report quality and external effects. Do not require a fixed percentage saving.

## 4. Financial Markets acceptance

Use the existing morning, US-open and preclose editions as baseline. Collect known market overview, batch history/watchlist data, fixed news searches, profile and previous edition reports deterministically where useful. An already-delivered edition should skip duplicate delivery; unavailable history is distinct from an empty result. For MVP, use an explicit configured ticker list aligned with the profile rather than parsing arbitrary Markdown as executable config. Unsupported EURIBOR/DE rates remain unsupported. Use bounded lookback/pagination appropriate for the report; leave dynamic investigation to the agent.

Agent steps may be triage -> analysis -> editor, or fewer steps if sufficient. Each gets the relevant data and can perform necessary additional allowed research. Focus on magnitude, catalysts, novelty and gaps, not a narrative of MCP calls. Preserve the existing business rules for 1D/1W moves and yields. Send to news only when warranted; archive the immutable edition report with confirmed delivery message ID and deterministic date/edition/path. No archive claiming delivery before confirmation.

**Exit:** reader-oriented reports with accurate data and novelty checks; conditional delivery/archive; no duplicate edition delivery in the normal path; compare quality and token usage.

## Shared acceptance and release gates

- Pin and verify the actual dependency lockfile and build both existing images. Run existing unit, standalone integration and representative Core E2E/smoke tests; add focused cases for the new path. Exercise actual ARM64 images and the private MCP connection. Preserve unrelated functional coverage, do not recreate the deleted recovery fault matrix.
- Cover invalid and unsupported definitions, dynamic expression errors, skip/pass-through, MCP errors vs empty success, multiple agent outputs/settings, legacy Tasks, authorization, pause, ordinary deadline/abort and heartbeat loss during asynchronous calls, settlement failure, delivery/update failure without ACK. Explicitly distinguish synchronous jq limitations from asynchronous cancellation tests.
- Native pg-boss retries apply to whole Jobs, never resume from a step. Keep retryLimit=0 for initial side-effect examples as appropriate. Reuse existing idempotent ACK and immutable report APIs; use delivery idempotency only when the actual contract and policy support it. Unknown external effects require ordinary failure reporting and manual reconciliation where necessary, not compensation or a new ledger.
- Measure real Worker RSS and verify no added background activity while idle. No performance tuning for a hypothetical bottleneck.
- Deliver concise Task author documentation and validated examples before declaring the feature complete. Keep existing API clients working. Review each stage before proceeding. No changes to production definitions, merge or deployment without approval.

Job Proposals and Recipes remain separate later initiatives. Do not couple this work to independent PostgreSQL provisioning or RSS cleanup.
