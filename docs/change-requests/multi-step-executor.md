# Change Request: Multi-step Task Execution

**Revision:** 2  
**Date:** 2026-12-03  
**Base:** `8d06b1d1ba36c3a717c3abcdf5a4c918925761af` (main)  
**Status:** Architecture approved; independent Executor direction agreed

Implementation: [Multi-step Executor — implementation plan](multi-step-executor-plan.md).

## Product intent

Today a Task typically asks one agent to collect data, reason, write a report, deliver it and acknowledge processing. Many of these operations are deterministic. They consume model context, turns and output tokens without requiring intelligence. Large prompts also make the actual analytical work harder to control.

Let the Task author define a sequence of deterministic and agent steps. The agent should receive relevant prepared data, perform a focused intellectual operation and return a useful result. It may still use its allowed tools to investigate further. The author decides whether one agent invocation or several specialized invocations are worthwhile; decomposition is not mandatory.

## Product behavior

- **Task Definition:** describes a Task, including its execution steps. A simple agent Task has one Agent Step.
- **Job:** an execution instance in the existing queue. One Job contains the complete execution; a step is not a Job.
- **Multi-step Executor:** executes the steps sequentially, including conditional skips and data transformations.
- **Step:** a deterministic MCP call, an agent invocation, or a data transformation. Zero, one or several agent steps are supported.
- **Runner:** executes one agent invocation. Each agent step may have its own instructions, selected input, model, reasoning effort, tool allowlist and structured output contract.

A successful empty batch can skip all agent calls and still perform a necessary deterministic acknowledgement. An agent result can decide whether a subsequent configured step runs. The author can validate a definition before saving it or creating a Job, using a read-only MCP validation tool. Validation errors identify the offending fields. Supply concise author-facing documentation and validated examples.

## High-level architecture

```text
Task/Job API and pg-boss
                 |
     Multi-step Executor (one Job)
                 |
       Sequential step execution
          /                 \
   MCP client             Runner
   (Core private MCP)      (Codex CLI)
```

Develop the Multi-step Executor independently of the existing Executor. Both consume their own named queues in the same pg-boss installation and can operate concurrently. Reuse useful components without imposing the old execution contract on the new design. The Multi-step Executor owns one Job's claim, heartbeat, deadline, cancellation and settlement; step execution stays in its process.

Use the Open Workflow Specification (OWS) as the notation for multi-step Task Definitions. Target DSL 1.0.3; verify the exact published TypeScript SDK version during the compatibility spike. Use the official SDK for parsing, types and standard validation. Use the tested jq-wasm package for conditions and JSON transformations. Implement only the small sequential execution layer and local MCP/agent bindings that the SDK does not provide. Do not invent a competing DSL or internal model without a concrete reason.

Use a shared validator for preflight, Task save and Job creation: standard OWS validation plus explicit supported-subset and binding validation. Reject unsupported constructs rather than silently ignoring them. Dynamic values and actual permissions are checked when used.

## Representative use cases

| Task | Deterministic work | Agent work | Required result |
|---|---|---|---|
| Telegram Shopping Feedback | Read Inbox; conditionally load profile; update profile and ACK selected processed events | Interpret feedback and propose a profile update | Empty Inbox needs no model; failed update must not ACK |
| Chollometro | Read RSS checkpoint; conditionally load profile; send report; ACK batch | Evaluate all deals, shortlist and investigate relevant ones | No model on empty batch; ACK only after required successful processing/delivery |
| Financial Markets | Read profile, known market data and previous reports; conditionally deliver and archive | Triage, analysis and editing as needed; investigate additional catalysts | A reader-oriented report, novelty check, no unnecessary delivery, archive with confirmed message ID |

These are acceptance scenarios, not product-specific features in the Executor.

## Boundaries

Preserve the existing authorization model and per-agent tool restrictions. Deterministic steps use the existing private MCP connection through Core with installer-provisioned credentials; no arbitrary endpoints or credential overrides. Keep configured operation identity and destination/ACK scope under the definition's control, not arbitrary agent output. Pass only needed data to each agent, without duplicated MCP envelopes or credentials.

A failure stops dependent execution; no automatic step replay, compensation or resume. Native pg-boss retries remain the only retry mechanism. Place acknowledgement steps after all required processing and delivery steps have succeeded. They are ordinary MCP calls; no transactional multi-source ACK or special handling. Unknown delivery outcomes are failures/uncertainty, not grounds for blindly repeating an external effect. Do not promise exactly-once behavior.

**Non-goals:** general-purpose workflow management, parallel execution, event buses, new schedulers or queue infrastructure, persistent step state, recovery journals, arbitrary shell/script/container steps, remote catalogs, or a new UI. Do not implement features merely because they exist in OWS. Keep ordinary single-agent Tasks simple. No compatibility layer or automated conversion of old Tasks; recreate individual Tasks in the new format when ready.

## Acceptance

1. A deterministic-only Job, and a Job whose agent steps are skipped, complete without Codex invocation or dependency on its readiness.
2. Multiple agent steps can exchange selected structured data with independent settings; their artifacts and sessions do not overwrite each other; Job usage is aggregated.
3. Conditional steps and deterministic data transformations work with SDK-validated definitions. Invalid or unsupported definitions fail clearly. Runtime errors never masquerade as empty data.
4. The three scenarios above pass representative tests, including empty inputs, failed delivery/update and correct ACK ordering.
5. Each Executor claims only its own Jobs. The Multi-step Executor has correct Job settlement and cancellation at asynchronous step boundaries. No new queue infrastructure, durable execution protocol or unbounded retry machinery.
6. Compare actual token/turn counts, report quality and Worker memory in representative runs. No predetermined savings target or requirement to optimize away an acceptable small memory cost.

Resolve remaining implementation details in the implementation plan.
