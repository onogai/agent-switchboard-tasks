# Task definitions

The authoritative authoring contract is the live MCP `tasks_instructions` response (currently revision 4), implemented in src/tasks/authoring.ts. Consult the live tool schemas before mutation.

## Discovery and validation

Read `instructions` (public `tasks_instructions`) for examples and `search_execution_tools` (public `tasks_search_execution_tools`) for the effective direct execution-profile catalog. The latter is a separately reviewed/granted read-only metadata capability, not a grant to invoke any of the listed tools. The trusted API and worker share the existing managed Core bearer via read-only mounts; no new credential or execution permissions are created.

`validate_definition` preserves local `valid:true` and adds an advisory `preflight`: passed, failed, incomplete, unavailable or not_applicable. Dynamic arguments, unsupported schemas, provider login, runtime jq and upstream outcomes cannot be proven. Creation/replacement use only local validation. The pinned jq-wasm public API has no clean compile-only operation, so syntax checking remains at execution (local delimiter checks still apply).

`list_tasks` returns task_id, cron, timezone, paused, createdOn, updatedOn, pausedAt and optional title and description. Use `get_task` for one complete task or `list_tasks({include_definition:true})` for full task records. Detail responses preserve legacy data/options and include `task.config` for direct upsert. Mapping: data.definition/input -> definition/input; options.priority/retryLimit/heartbeatSeconds/expireInSeconds/retentionSeconds/missed -> priority/retry_limit/heartbeat_seconds/expire_in_seconds/retention_seconds/missed; task_id/cron/timezone stay the same. Omitted settings remain omitted. Edit config.cron (or other desired fields) and submit config; paused state stays unchanged. Grant only needed tools through normal Gateway governance.


## Definitions

See `examples/chollometro-hot.json`, `examples/markets-europe-test.json` and `examples/telegram-approval-test.md`. Supported sequential steps: `switchboard.mcp`, `switchboard.agent`, `switchboard.convert_html`, `switchboard.compact_with_refs`, `switchboard.restore_from_refs`, and `set`. Agent steps require instructions, an explicit enabled_tools allowlist and an inline JSON object output schema. Optional input and literal llm_profile name or llm_profile_id; all sessions are fresh. Inline model/reasoning_effort are rejected before execution. Use tasks_list_llm_profiles to discover by purpose and usually inherit the current default if suitable. jq expressions use ${ ... } delimiters. Use `validate_definition` before scheduling; use output schemas to enforce domain-level success before ACK or other subsequent effects.

Reference compaction: `switchboard.compact_with_refs` accepts `with.data` and optional `with.types` (default `["url"]`), returning `{data, refs}`. It replaces full HTTP(S) string values with deduplicated `[[URL:N]]` markers. Keep `refs` outside agent input. `switchboard.restore_from_refs` accepts `with.data`, `with.refs` and optional `with.escape` (`none` or `html`). It restores markers in string values, rejects unknown or malformed markers, and leaves object keys unchanged. Restore before HTML conversion and delivery.


## Scheduling and expressions

UTC is the default timezone; specify an IANA timezone when needed. Missed policy is skip (default) or once. Resume does not catch up paused time. Full upsert preserves paused state but omission clears the previous profile assignment. Defaults: priority 0, retries 0, heartbeat 600 seconds, expiry 3600 seconds, retention 86400 seconds. Retry only when side effects are safe to repeat.

The current value starts as Job input. input.from selects step input, if must produce a boolean, output.as transforms results, and export.as replaces $context (initially empty). Whole-string jq expressions must produce exactly one value. Check domain success before ACK or further effects.

## Display metadata

Optional `title` (1–160 characters) and `description` (1–1000 characters) are trimmed display text. Omission on upsert preserves existing text; explicit null clears it. Manager can edit both without rescheduling through the authenticated task metadata endpoint. Task identity remains `task_id`.
