# Usage and economics

## Operational telemetry

Tasks, Jobs and Usage are available through the existing authenticated Manager proxy. Pause/resume a Task's schedule with `set_task_paused`; `run_task` explicitly enqueues from the saved definition, even when paused. Existing Jobs and Executor claim permission are unaffected. Upserting a paused Task keeps it paused. The panel supports operational actions, display metadata and profile assignment; definitions remain authored through MCP. Usage supports explicit time ranges, account scope, task and Job drilldown, token usage, completed-Job averages, and account quota snapshots. Codex attributed quota consumption is measured in percentage points within each account/window, not paid credits or monetary cost. Current account gauges are independent of the selected history period and Task. Missing or ambiguous telemetry is unknown, not zero; verified no-runner Jobs do not imply that external MCP calls performed no inference. Historical records without task_id are not inferred or rewritten.

Usage analytics retain execution telemetry, provider observations and compact terminal Job facts for 180 days by default (backend runtime `USAGE_RETENTION_DAYS`, integer 92–3650). Initial Job backfill is limited by pg-boss retention; older execution telemetry can contribute resource totals but does not establish a complete Job denominator. Maintenance is bounded, independent of the Executor and disabled if optional initialization fails. Account identifiers in analytics are opaque; use unique worker identities. Very broad/high-volume requests may require a narrower range or account scope. Existing MCP contracts and the legacy days-only Usage API remain available.


## Economics

Optional Connection pricing defines independent budget pools and model tariffs. Rates are per million uncached input, cached input and output tokens. Daily reference capacity is capacity / period_hours × 24. It is not a provider limit. Currency estimates are separate from quota telemetry.

Current tariffs reprice historical usage; there is no tariff history or seeded pricing. Exact model matching prefers recorded effective model and falls back to requested model where applicable. Mixed or unknown attribution can make estimates unavailable. Hypothetical comparisons reuse observed token counts rather than predict future consumption. Independent Connections and pools are not merged. Unknown values are not zero.

Configure and validate pricing in Manager or through the separately granted pricing MCP tools. Omission preserves pricing; null clears it. Review pricing grants independently from credential management. Use task-level economics detail for alternative comparisons.
