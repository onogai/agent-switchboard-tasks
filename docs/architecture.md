# Architecture

The addon owns its PostgreSQL database, Tasks API and Executor worker. Core provides the authenticated MCP gateway and Manager proxy. The API owns queue and metadata access; the worker uses the dedicated fenced executor API rather than database credentials. The worker runs one definition engine and invokes the Codex Runner for individual agent steps.

A **Task** is a named saved Definition, input, execution options and schedule. A **Definition** describes the steps, independent of how it is submitted. A **Job** is a queued instance carrying a snapshot of its Definition and input; ad hoc jobs have no Task. A **Job attempt** starts at index 0 and increases on retry. A **Step** is addressed by its zero-based position in the full Definition, including non-agent steps.

Task API identity is `task_id`; Job identity is `job_id`. `create_job` enqueues an ad hoc Definition and returns `job_id`. `preview_schedule` evaluates cron/timezone without creating a Task. The Executor claims and settles fenced Job attempts via the dedicated queue API (`/executor`), not MCP; the definition engine evaluates steps; the Codex Runner executes one agent step per invocation. Artifacts require `job_id` and `step_index`; optional `attempt_index` defaults to the latest recorded attempt. Results include all three identifiers.

Job state belongs to pg-boss; step status describes executed/skipped steps. An agent's technical execution status is independent of its domain result. New successful Jobs store `output: {result, steps, usage}`; older retained Jobs may have `output.output` instead. Historical records are not rewritten. In usage records, `execution_id` identifies an individual agent-step invocation, `attempt` is a zero-based attempt index, and `model` / `reasoning_effort` are requested overrides (null means no explicit override), not confirmed effective values. Provider observations are snapshots, not per-run token totals.

Core's existing `_task_id` correlation contract and jq `$job_id` binding remain unchanged: they carry a hyphenless Job UUID, not a saved Task identifier. The physical pg-boss and filesystem names remain unchanged.


## Source layout

See [AGENTS.md](../AGENTS.md). Production packaging computes separate local dependency closures from the emitted JavaScript entrypoints. API and Executor images do not ship each other's exclusive modules or development dependencies. Keep the four runtime root entrypoints stable.

The Manager UI uses native ES modules and same-origin requests. CSRF, stale-response guards and authenticated proxy routing are part of the operator contract. Job polling is limited to the Jobs view.
