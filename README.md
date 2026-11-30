# Switchboard Tasks2

Experimental schema-v2 managed add-on for Switchboard. pg-boss 12.40.0 owns scheduling, queueing, retries, heartbeat supervision and attempt fencing in PostgreSQL. A stateless MCP adapter exposes its API; an opt-in local Executor and Codex Runner provide execution.

## Installation (after CI passes)

From the Switchboard host checkout:

```sh
./switchboard addon https://github.com/onogai/agent-switchboard-tasks2.git --target production
```

The installer owns private state and three generated secret files. PostgreSQL runs under the installer UID and stores its cluster under the add-on's postgres state directory. No host ports or extra networks are requested. PostgreSQL is reachable on the shared add-ons network, protected by SCRAM authentication (not a separate network or TLS). All containers use read-only root filesystems and drop capabilities.

Initially approve tools for the interactive profile only. Do not enable unattended workers or migrate real schedules yet. No production rules are installed by default.

## MCP tools

- upsert_task / get_task / delete_task / list_tasks / preview_task
- create_job / claim_job / heartbeat_job / complete_job / fail_job / get_job

Claim returns id and retry_count; all outcome operations require both. Heartbeat renews liveness, not the absolute execution timeout. Queue retention is seven days after completion and one day before execution by default; these are pilot defaults. Retry limit counts retries, not total attempts.

## Migration is deliberately separate

Current Tasks rules contain application-specific timing windows, merge_next, stable scheduled occurrences, task correlation IDs and delivery state. The native pg-boss missed policy is not an equivalent of merge_next. No legacy rule, prompt, credential or history belongs in this public repo. Preserve existing Tasks and migrate a single test rule after verifying installation and behavior. No automatic cutover, rule import, dashboard or Manager UI is implemented. The add-on is not yet a drop-in replacement.

## Testing

CI builds the actual add-on images and starts them with installer-like state, credentials, network and UID. The smoke test runs through MCP against an empty test queue only, including authentication, cron, claim, heartbeat, complete, retry and stale attempt rejection. Do not run it on live queues. No database crash/fault-injection test yet. Direct dependency versions are pinned; transitive npm dependencies and base image tags are not locked in this initial version.

## Local executor

The add-on now separates the queue service, PostgreSQL, an executor and a Codex runner. The executor is a single-slot pull worker using the Task/Job MCP contract. The runner accepts one authenticated execution request, starts the pinned Codex CLI (0.172.0), captures JSONL/stderr/final output and usage, and returns structured status. The runner has **no queue or database credential**. It still shares the add-on network and its own runtime credentials are not isolated from the runtime itself; use only a restricted unattended Switchboard profile for Codex MCP. No Docker socket, host mounts or published ports.

Disabled by default: the executor polls runner readiness but does not claim work until the operator creates `/codex/enable-executor` and `codex login status` succeeds. Configure the private `codexhome/config.toml` for the intended model and authenticated unattended Switchboard MCP before enabling it. Authenticate inside the runner with the operator helper below. Never commit these files or secrets. To pause new claims, remove `/codex/enable-executor`; an in-flight job can finish.

When enabled the executor competes with any external worker for the same queue, and accepts jobs whose `data.instructions` contains a nonempty prompt. Supply a stable `data.task_id` for automatic reuse of the last successful Codex session; otherwise a new session is used. Explicit `data.session_mode: "fresh"` disables resume. One active run per runner; no rotation or parallel execution yet. Model/effort/MCP config are operator-owned; jobs cannot supply arbitrary CLI arguments. The maximum local run time is about one hour and is bounded by the job's native expiration. The runner uses read-only Codex sandbox and never bypasses approvals. Real Codex device login, OAuth MCP, resume, timeout, cancellation and successful end-to-end execution have been exercised manually on a separate test stack. Crash recovery and the new OAuth helper still require verification.

Artifacts: private `artifacts/<job UUID>/<retry_count>/` contains events.jsonl, stderr.log, final.json (if produced) and metadata.json. Sessions and authentication persist in codexhome. No artifact upload or analytics service yet; the completed job output contains status, summary, usage, session ID and artifact reference. A model's structured success report is not independent verification of external side effects. A lost response leaves the lease to pg-boss recovery rather than starting a second runtime call; external side effects remain at-least-once. Per-attempt log cap is 8 MiB; artifact retention/cleanup is not implemented.

**Installation blocker:** Core's current schema-v2 update contract forbids service and secret inventory changes. This release is not a drop-in addon update of the two-service installation. Install a separately named instance, or use Core's non-purge uninstall and reinstall only after confirming that existing Tasks2 schedules/jobs can remain archived. This resets the Registry source and requires fresh tool approvals/grants. Never use purge to upgrade. CI uses a synthetic Codex binary in a test-only image stage and checks real CLI installation, not a real model invocation. The production image never contains the fake binary.

### Operator authentication helper

Run these inside the runner container (use `docker exec -it <runner>` or the managed compose equivalent):
```sh
node auth.mjs codex
node auth.mjs mcp https://YOUR-SWITCHBOARD/mcp/unattended/
node auth.mjs status
node auth.mjs enable
```

For MCP OAuth, open the printed authorization URL in a local browser and paste the final localhost redirect into the same terminal. The helper validates the listener origin and OAuth state, forwards the callback internally, and keeps the CLI login process alive. Do not paste authorization codes into chat. Use `node auth.mjs mcp` to reauthorize the configured server. Configure `enabled_tools` and server-side grants before enabling automatic claims. `node auth.mjs disable` pauses future automatic claims; authenticated manual runner requests remain possible. The helper is not a UI, and real OAuth callback testing remains to be done.

Scheduled Tasks are native pg-boss schedules, with a stable `data.task_id` defaulting to their key. Each generated Job is an independent execution instance. `claim_job` returns `{job: ...}`, while `list_tasks` returns `{tasks: [...]}`. No additional task-definition table or legacy compatibility aliases.
