# Switchboard Tasks

Experimental schema-v2 managed add-on for Switchboard. pg-boss 12.40.0 owns scheduling, queueing, retries, heartbeat supervision and attempt fencing in PostgreSQL. A stateless MCP adapter exposes its API; an opt-in local Executor and Codex Runner provide execution.

## Installation (blocked pending acceptance)

From the Switchboard host checkout:

```sh
./switchboard addon https://github.com/onogai/agent-switchboard-tasks.git --target production --name tasks
```

Requires accepted Core schema-v2 shared PostgreSQL provisioning; the accepted Core baseline is 2a259a5ddc53d831dd550622e0d3f8bd562541be (Core PR #165); Tasks release approval remains separate. Core provisions one restricted role/database and the private managed pgpassword file. Only the queue service receives it. Core also manages lifecycle and backups. No host ports or extra networks; SCRAM, not TLS. All three application containers retain read-only roots and dropped capabilities.

Initially approve tools for the interactive profile only. Do not enable unattended workers or migrate real schedules yet. No production rules are installed by default.

## MCP tools

- upsert_task / get_task / delete_task / list_tasks / preview_task
- create_job / claim_job / heartbeat_job / complete_job / fail_job / get_job

Claim returns id and retry_count; all outcome operations require both. Heartbeat renews liveness, not the absolute execution timeout. Queue retention is seven days after completion and one day before execution by default; these are pilot defaults. Retry limit counts retries, not total attempts.

## Migration is deliberately separate

Current Tasks rules contain application-specific timing windows, merge_next, stable scheduled occurrences, task correlation IDs and delivery state. The native pg-boss missed policy is not an equivalent of merge_next. No legacy rule, prompt, credential or history belongs in this public repo. Preserve existing Tasks and migrate a single test rule after verifying installation and behavior. No automatic cutover, rule import, dashboard or Manager UI is implemented. The add-on is not yet a drop-in replacement.

## Testing

See [verification and recovery](docs/shared-postgres-consumer-verification.md). Run only against disposable queues. Standalone PostgreSQL/pg-boss tests have passed, including historical schema migration; the npm lockfile is committed. Final clean-image CI and private Core E2E are release gates. TypeScript sources compile to ESM JavaScript; use `npm ci --include=dev`, `npm run check`, `npm run build`, `npm test`. Container commands now use `.js` instead of `.mjs`; production images contain compiled runtime modules only.

## Local executor

The add-on separates the queue service, executor and Codex runner; PostgreSQL belongs to Core. The executor is a single-slot pull worker using the Task/Job MCP contract. The runner accepts one authenticated execution request, starts the pinned Codex CLI (0.172.0), captures JSONL/stderr/final output and usage, and returns structured status. The runner has **no queue or database credential**. It still shares the add-on network and its own runtime credentials are not isolated from the runtime itself; use only a restricted unattended Switchboard profile for Codex MCP. No Docker socket, host mounts or published ports.

Disabled by default: all claim and settlement paths require explicit queue approval, and the runner requires independent explicit authorization plus successful login status for automatic execution. Queue, runner and local Executor each have an independent runtime-only gate reset at process startup. Configure the private `codexhome/config.toml` for the intended model and authenticated unattended Switchboard MCP before enabling it. Authenticate inside the runner with the operator helper below. Never commit these files or secrets. To pause local new claims, use the runner auth helper disable; for external claims, stop external workers and disable the queue gate after draining/reconciling active attempts.

When enabled the executor competes with any external worker for the same queue, and accepts jobs whose `data.instructions` contains a nonempty prompt. Supply a stable `data.task_id` for automatic reuse of the last successful Codex session; otherwise a new session is used. Explicit `data.session_mode: "fresh"` disables resume. One active run per runner; no rotation or parallel execution yet. Model/effort/MCP config are operator-owned; jobs cannot supply arbitrary CLI arguments. The maximum local run time is about one hour and is bounded by the job's native expiration. The runner uses read-only Codex sandbox and never bypasses approvals. Real Codex device login, OAuth MCP, resume, timeout, cancellation and successful end-to-end execution have been exercised manually on a separate test stack. Crash recovery and the new OAuth helper still require verification.

Artifacts: private `artifacts/<job UUID>/<retry_count>/` contains events.jsonl, stderr.log, final.json (if produced) and metadata.json. Sessions and authentication persist in codexhome. No artifact upload or analytics service yet; the completed job output contains status, summary, usage, session ID and artifact reference. A model's structured success report is not independent verification of external side effects. A lost response leaves the lease to pg-boss recovery rather than starting a second runtime call; external side effects remain at-least-once. Per-attempt log cap is 8 MiB; artifact retention/cleanup is not implemented.

**Installation blocker:** Core's current schema-v2 update contract forbids structural dependency, service and secret inventory changes. This release is not a drop-in addon update of the two-service installation. Install a separately named instance, or use Core's non-purge uninstall and reinstall only after confirming that existing Tasks2 schedules/jobs can remain archived. This resets the Registry source and requires fresh tool approvals/grants. A free instance name tasks produces source tasks and ordinary public names tasks_create_job, tasks_claim_job, etc. The internal queue tasks2 and tasks2-sessions storage stay unchanged. Never use purge to upgrade. CI uses a synthetic Codex binary in a test-only image stage and checks real CLI installation, not a real model invocation. The production image never contains the fake binary.

### Operator authentication helper

Run these inside the runner container (use `docker exec -it <runner>` or the managed compose equivalent):
```sh
node auth.js codex
node auth.js mcp https://YOUR-SWITCHBOARD/mcp/unattended/
node auth.js status
node auth.js enable # only after approving queue execution
# In the separate Executor container: node executor-control.js enable
```

For MCP OAuth, open the printed authorization URL in a local browser and paste the final localhost redirect into the same terminal. The helper validates the listener origin and OAuth state, forwards the callback internally, and keeps the CLI login process alive. Do not paste authorization codes into chat. Use `node auth.js mcp` to reauthorize the configured server. Configure `enabled_tools` and server-side grants before enabling automatic claims. `node auth.js disable` pauses future automatic claims; authenticated manual runner requests also require the runtime runner gate. The helper is not a UI, and real OAuth callback testing remains to be done.

Scheduled Tasks are native pg-boss schedules, with a stable `data.task_id` defaulting to their key. Each generated Job is an independent execution instance. `claim_job` returns `{job: ...}`, while `list_tasks` returns `{tasks: [...]}`. No additional task-definition table or legacy compatibility aliases.

### Explicit runtime approval and restore

Use the verified owned Tasks queue container: `node queue-control.js status`, `node queue-control.js enable`, or `node queue-control.js disable`. Enable the queue only after reconciliation; then separately use `node auth.js enable` inside the runner and `node executor-control.js enable` inside the Executor for local automatic execution. Queue, runner and Executor startup reset their own temporary gates; archived Codex enable markers are ignored. A local Executor with an ambiguous claim, heartbeat or settlement clears its local activation gate; after reconciliation explicitly run `node executor-control.js enable` in the owned Executor container. Restart or recreate never authorizes work. `disable` stops new local claims but does not cancel an active attempt. Native scheduling/supervision remains active when the queue process is running, including after restore, but claims and settlements are fenced. See the recovery release blocker and procedure in the verification document. Do not restore production data under the development baseline.
