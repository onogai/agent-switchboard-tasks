# Switchboard Tasks

Managed schema-v2 add-on. pg-boss 12.40.0 owns scheduling, queueing, retries, heartbeat supervision and exact-attempt settlement in PostgreSQL.

## Architecture

The original execution path uses two application containers: `tasks` (queue and MCP/Worker APIs) and `tasksworker` (generic single-slot Executor calling one local Codex CLI adapter directly). Core manages the PostgreSQL allocation and credentials. Only Tasks receives the database and public MCP secrets. Both services receive a dedicated `workertoken`; the Worker receives its own private `codexhome` and `artifacts` mounts. No Runner HTTP listener or token, no third gate, no published ports. Read-only roots, non-root UID, dropped capabilities and private add-on network remain.

The Worker uses authenticated POST `/worker/claim`, `/worker/heartbeat`, `/worker/complete`, `/worker/fail` on port 8776. These routes share the existing MCP operations and validation. The Worker credential cannot use public MCP or queue administration; the MCP token cannot authenticate to Worker REST. The runtime may access its own Worker token and settle or claim jobs. Runtime access to other tools is governed by its configured MCP grants. This is the accepted security boundary, not isolation of the runtime from the Worker.

## Installation and authentication

Requires Core with schema-v2 PostgreSQL, nested state directories and writable-state tmpfs child support. After release approval, from the Core checkout:

```sh
./switchboard addon https://github.com/onogai/agent-switchboard-tasks.git --target production --name tasks
```

For a disposable installation of this PR before merge, add `--ref refactor/remove-core-lifecycle-fence` and use an available instance name. Do not update an existing installation across changed service/secret inventory. Preserve archived legacy data; no purge or automatic migration. Approve discovered MCP tools in Manager for the intended profiles. No production schedules are installed by default.

For the instance named `tasks`, authenticate the Worker (interactive terminal):

```sh
worker=$(docker ps -q --filter label=com.docker.compose.project=switchboard-addon-tasks --filter label=com.docker.compose.service=tasksworker)
queue=$(docker ps -q --filter label=com.docker.compose.project=switchboard-addon-tasks --filter label=com.docker.compose.service=tasks)
docker exec -it "$worker" node auth.js codex
docker exec -it "$worker" node auth.js mcp https://YOUR-SWITCHBOARD/mcp/unattended/
docker exec -it "$worker" node auth.js status
```

Open the printed OAuth authorization URL in a local browser and paste the final localhost redirect into the helper's terminal. The existing helper checks listener origin and OAuth state; never paste codes into chat. Reauthorize an existing MCP server with `node auth.js mcp`. Configure model/effort, enabled tools and restricted unattended grants in private Codex configuration. Execution resumes automatically once the configured runtime is ready.

```sh
# Optional deliberate pause/resume; not needed after normal startup or update.
docker exec "$worker" node executor-control.js disable
docker exec "$queue" node queue-control.js disable
docker exec "$queue" node queue-control.js enable
docker exec "$worker" node executor-control.js enable
```

Queue and Worker are enabled by default; ordinary restart, reboot and successful update preserve operator intent. The old container-local enable markers are ignored on upgrade. Pauses are persistent and prevent new claims, not exact-attempt heartbeat or settlement. Worker waits for both Codex account login and an enabled, OAuth-authorized Switchboard MCP server (`codex mcp list --json`). Missing readiness is not a pause. Positive readiness is cached for up to 30 seconds; the CLI's reported OAuth status is a credential-readiness check, not a live tool-call authorization test.

### Execution errors and upgrade from the legacy recovery mechanism

The Executor polls the authenticated claim endpoint directly. pg-boss alone
owns job state, heartbeat expiration, retries and exact-attempt settlement.
A failed or lost claim response never launches the Runner. A lost heartbeat
cancels the local invocation; an uncertain settlement is not replayed or
compensated by the Executor. The next poll follows a bounded delay, after
local execution has terminated. A Runner rejection whose cleanup cannot be
confirmed ends the Worker process; Docker restarts it. The Worker retains
one kernel process lock for its lifetime, not a per-job journal.

These are native at-least-once queue semantics when retries are enabled,
not exactly-once external effects. A committed operation may have lost its
response. Inspect the Job, retry count, artifacts and external effects
before deciding how to reconcile or enqueue additional work. Jobs with
retry_limit=0 are not retried automatically. Use application-level
idempotency where appropriate. Log messages identify the unconfirmed
operation without dumping credentials, prompts or raw responses.

**Before upgrading an old installation:** pause both the queue and local
Executor using the old control commands; allow existing executions to drain.
Inspect the old recovery status and reconcile any unresolved legacy
inflight.json using the old installed procedure **before** deploying this
revision. Confirm both persistent pauses and that no legacy marker remains.
Then perform the normal managed update. Backup is an external infrastructure responsibility. Deliberate pauses remain in place; enable the desired scopes
only after reviewing the updated installation. Do not silently bypass
unresolved old recovery during upgrade. A known reconciled legacy file
is inert in the new runtime and can be removed manually while stopped;
there is no new migration or cleanup protocol. Rolling back to old code
reintroduces its old journal behavior: inspect legacy state and reconcile
before starting that revision.

Tasks no longer reads Core administrative state or mounts /lifecycle.
During the one-time coordinated upgrade from older Core/Tasks, preserve
deliberate pauses, quiesce claims and independent workers, resolve any real
unfinished old recovery using the old procedure, then upgrade Tasks while
old Core still permits the mount-free manifest. Upgrade Core before resuming
work. Ordinary maintenance does not block active settlement. Backups and
restores are external, cold infrastructure operations: stop all writers
including the queue and independent workers. Restoring historical queue
state can replay work; restore is not an external-effects rollback.

### Linux host prerequisite for the Codex sandbox

The Worker uses the pinned OpenAI `codex-security` AppArmor/seccomp profiles under `sandbox/` so Bubblewrap can create unprivileged nested namespaces. The queue service keeps its original Docker security profile. Both services still drop all capabilities, run non-root, set no-new-privileges and use read-only root filesystems. This is an intentional, worker-specific expansion of the default Docker syscall and AppArmor policy; it is not a claim of identical security to Docker defaults.

On an AppArmor-enabled Linux Docker host (ABI 4.0 support), install the reviewed profile **before** the first installation or upgrade containing this change. From a checkout of this revision:

```sh
sudo install -o root -g root -m 0644 sandbox/codex-security.apparmor /etc/apparmor.d/codex-security-container
sudo apparmor_parser -r /etc/apparmor.d/codex-security-container
```

The persistent file is loaded by AppArmor at boot. For an existing managed installation, obtain the file from the incoming revision before running the managed update. Host provisioning is deliberately explicit; neither the add-on nor the container may write host security policy. The seccomp JSON ships with the add-on and Compose resolves it relative to the source directory. No global sysctl changes, unconfined profiles, privileged mode or added capabilities. A missing/unsupported profile is an installation prerequisite failure, not a reason to silently disable isolation. If the host cannot support the profile, resolve that prerequisite before upgrading.

### Universal file artifact hook

Jobs with `data.file_artifacts: true` run in a private writable `artifacts/<job UUID>/<retry_count>/workspace` while other jobs retain read-only mode. The runner does not add arbitrary writable roots or network access.

A single native Codex PreToolUse hook matches every `mcp__switchboard__*` tool, including new tools. A whole string argument value (also inside JSON objects/arrays) can be one of:

- `@file:report.html` — verbatim UTF-8 content.
- `@file:report.html:markdown` — lightweight Markdown, drop decoration, preserve paragraph breaks and HTTP(S) links.
- `@file:report.html:text` — text only, drop markup and link destinations.

The hook does not know destination tools or argument names. It never changes keys, substrings or ordinary calls, and never recursively interprets substituted content. Raw files must be named with a simple ASCII basename and .html, .md, .txt, .json or .csv extension; HTML conversion is available only for .html. Only regular single-link files in the current real workspace are accepted, with a 16 KiB per-file limit, at most 16 references and 64 KiB total expanded content per call. Invalid references fail with exit 2. No arbitrary file paths or network fetches. Conversion deliberately supports a small HTML fragment subset (formatting tags, paragraph/line breaks, headings/list containers and HTTP(S) anchors with a quoted href); it rejects unsupported markup rather than silently removing it. This is not a full HTML parser.

Install or migrate the one hook group from the host as the add-on state owner:

```sh
python3 addons/tasks/source/poc/install-file-hook-config.py addons/tasks/state/codexhome/hooks.json
```

The script replaces only the previous file-hook command and preserves other hooks. Review and approve the new matcher once in Codex `/hooks` (use `codex --no-daemon` in the slim worker). Trust is operator-owned and persisted in Codex home; do not bypass it. No per-tool registration is required. Native hook trust and successful execution are prerequisites: a missing/untrusted/failing-to-launch hook is not a server-side placeholder validator.

The one-off Job definitions `poc/file-hook-inline-job.json` and `poc/file-hook-artifact-job.json` use identical synthetic input, fresh sessions, the same two MCP tools, and distinct unique pages under `PoC/FileHooks/` in Reports. Both send to the private `oleksandr` destination; run only with operator consent and appropriate existing grants. The inline baseline uses two literal calls; the file variant writes once and uses two references. Compare trace, actual stored content, input/cached/output tokens and runtime, not merely the successful Job status. `poc/reuters-file-hook-job.json` remains a one-off smoke test, not an installed schedule.

## MCP tools and jobs

- upsert_task / get_task / delete_task / list_tasks / preview_task
- create_job / claim_job / heartbeat_job / complete_job / fail_job / get_job / list_jobs / get_job_artifact

The original eleven tools are unchanged; `list_jobs` is a new read-only MCP tool. All outcome calls require both id and retry_count; heartbeat does not extend absolute expiration. Jobs contain `data.instructions`; a stable `data.task_id` reuses the last successful Codex session, or `data.session_mode: "fresh"` requests a new session. Native pg-boss schedule/retry semantics are unchanged; missed=once is not legacy merge_next. The single Worker competes with external MCP workers for the same queue. One active run; one configured Codex provider. Adding independently configured Worker instances later requires separate state and credentials, not scaling this service with shared mounts.

Discover recent retained executions with `list_jobs` (default 20, max 100). Optional `task_id` matches the string in job data (the schedule key by default); `state` matches a native pg-boss state. `created_from` (inclusive) and `created_to` (exclusive) accept ISO 8601 timestamps with timezone. Results are newest first, with UUID as tie-breaker, and contain only id, string task_id (or null), state, retry_count, created_on, started_on and completed_on (null if unavailable). Pass `next_offset` as `offset` with the same filters for the next page; null means no further page. As with other offset pagination, concurrent inserts/deletes can shift pages. Use `get_job` with a listed UUID for full payload, result, usage and session ID. Only retained jobs are listed; no separate history store. Worker REST permissions are unchanged.

The pinned Codex CLI 0.172.0 runs in read-only sandbox by default (workspace-write for file artifact jobs) without approval bypass, with bounded time, operator-owned model/config and fixed arguments. Private artifacts at `artifacts/<job UUID>/<retry_count>/` retain events.jsonl, stderr.log, final.json and metadata.json; results contain status, summary, usage, session ID and artifact reference. Session and authentication persist in codexhome. External effects remain at-least-once; artifact retention/cleanup and legacy rule migration are not implemented.

### Per-job native Apps

`data.enabled_tools` accepts existing Switchboard names plus the explicitly supported native tools `codex_apps.google_calendar.list_calendars`, `codex_apps.google_calendar.search_events`, and `codex_apps.google_calendar.read_event`. The Runner splits the allowlists and generates CLI overrides on every execution attempt, including resumes. Jobs without native tools disable native Apps; omitted `enabled_tools` preserves the existing implicit Switchboard MCP configuration.

Calendar jobs use the pinned Codex app-server `config/read` (no model turn) before execution to check the effective merged Apps policy. If another App or unrequested Calendar tool is explicitly enabled by a lower configuration layer, or the policy cannot be read/verified, the job fails before starting a model turn. Remove conflicting explicit grants from the operator-owned Codex configuration; the Runner never rewrites it. The check is bounded by the job deadline and a 15-second maximum. Treat operator-owned config as immutable during an execution attempt; this is a local tool-exposure control, not an OAuth scope or security boundary against an operator changing config concurrently.

Standalone tests exercise the actual pinned CLI's config merge with clean and conflicting fixtures, plus synthetic Worker execution with a changed allowlist across two invocations sharing a session. A real authenticated Calendar resume/tool-exposure smoke remains an operator acceptance check.

## Read execution artifacts

Approve `tasks_get_job_artifact` in Manager for the **interactive profile only**. Logs and native sessions may contain prompts, tool data, and other sensitive information; content is returned unredacted.

```json
{"job_id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","artifact":"events","offset":0,"limit":50}
```

Artifact values: `events`, `stderr`, `final`, `metadata`, `session`. Omit attempt for the highest recorded execution attempt, or pass the exact retry count. A missing file does not fall back to another attempt. Empty files return empty text and zero lines. Unknown Jobs/attempts and missing files return distinct MCP errors. Artifacts retained on disk remain readable by UUID even after pg-boss deletes the Job.

Returns job_id, attempt, artifact, raw UTF-8 text (with original line endings), total_lines, next_offset and next_line_byte_offset. Default limit 50, max 500; each page contains at most 32 KiB of raw UTF-8. Continue using **both** next_offset as offset and next_line_byte_offset as line_byte_offset, with the same Job and explicit returned attempt; the second cursor may be nonzero for an unusually long line. Concatenate text verbatim. Null next_offset means EOF. Line counts include an unterminated final line, not a phantom trailing blank line. Growing sessions can change between reads; retry from the returned cursor or reread the last incomplete line when inspecting a running Job. Total lines require scanning the file; memory for page output is bounded. Files are expected to contain valid UTF-8.

Session reads use the recorded session UUID (metadata, or thread.started for an unfinished attempt). Codex 0.172.0 stores dated rollout JSONL files in sessions and flat archived_sessions, including compressed .jsonl.zst rollouts. A resumed session is shared growing native history, **not** an isolated per-Job trace. Missing/unpersisted or ambiguous sessions are reported explicitly. No database, copied history, or generic filesystem access is added.

### Installation and update

Requires Core with support for explicitly declared nested `state_dirs` ([Core PR #167](https://github.com/onogai/agent-switchboard/pull/167)). Core creates `codexhome/sessions` and `codexhome/archived_sessions` privately during fresh installation or additive state-directory update. Existing files and authentication are preserved. No manual mkdir or history migration.

Codex's transient `/codex/tmp` is now a private tmpfs owned by the Worker UID/GID. It is not backed up. Before upgrading from an older release, drain/reconcile active work and stop external workers. As the add-on state owner, stop the add-on and remove only the old Codex temporary directory (which can contain leftover helper symlinks). Do not touch sessions, credentials, or artifacts.

```sh
./switchboard addon stop tasks
rm -rf -- addons/tasks/state/codexhome/tmp
./switchboard addon start tasks
./switchboard addon update tasks
```

The temporary directory is regenerated inside the container. Deliberate pauses are preserved; an ordinary update does not add a claim or settlement fence. Pause explicitly if a particular update requires quiescence.

The Tasks service mounts only those two native directories and artifacts read-only; it does not mount the rest of codexhome, auth or config. The service and secret inventories are unchanged. Keep the artifact tool granted only to the interactive profile. Existing grants and operator intent are retained.

## Tests

`npm ci --include=dev && npm run check && npm run build && npm test`. CI standalone exercises the real PostgreSQL queue, exact MCP catalog, restricted credentials, synthetic Codex execution/session reuse/retry through REST, gates, native retry/expiration, lost claim/settlement responses and graceful restart tests. The test-only fake Codex binary is absent from production images; real account login/OAuth and model execution are operator checks, not simulated acceptance. For disposable native ARM64 managed installation, use the existing `tests/run-vm-suite.sh` (one Core E2E). The older migration reports are historical, not current operator instructions.

### Optional lightweight smoke pack

For ordinary local changes on the disposable ARM64 test VM:

```sh
export TASKS_DISPOSABLE_DOCKER=1
export TASKS_EXPECTED_SHA="$(git rev-parse HEAD)"
export TASKS_LOG_DIR="$HOME/tasks-smoke-$(date +%Y%m%d-%H%M%S)"
bash tests/run-vm-suite.sh --smoke
```

Smoke mode needs no Core checkout. It runs unit/type/build checks and the shared standalone functional checks: real PostgreSQL, actual container images, authentication and MCP catalog, scheduling, normal Job/Worker execution, explicit failure/retry, operator gates and ordinary restarts. It skips startup/active database outage injection, lost response and interrupted settlement scenarios, shutdown faults, historical database migration and the entire managed Core E2E (including backup/restore and failed updates). The result explicitly reports the skipped Core stage. No production credentials or real model turns are required. The normal scheduling test still waits for an actual scheduled Job.

The full pack remains the default (`bash tests/run-vm-suite.sh` or `--full`), with the existing pinned Core checkout and full acceptance requirements; CI standalone also retains its default full coverage. Smoke PASS is not full release acceptance. Both modes retain the existing disposable-host, clean checkout, empty Docker and cleanup checks. Do not run these scripts against production.

## Multi-step Executor

The independent `tasksstepworker` consumes `tasks3` via `/multi-step-worker/*`; the existing Executor and `tasks2` are unchanged. The new worker has a separate `multisteptoken` and installer-provisioned unattended `coretoken`, neither mounted in the old Worker. Agent steps use a separate Codex home (`stepcodexhome`) and artifacts (`stepartifacts`); deterministic-only Jobs never invoke Codex. MCP tools: `validate_definition`, `create_multi_step_job`, `upsert_multi_step_task`, `delete_multi_step_task`, `list_multi_step_tasks`, `get_multi_step_task`, `get_multi_step_job`. Definitions are OWS 1.0.3 objects; supply `definition` and optional JSON object `input`. The supported subset is sequential `switchboard.mcp`, `switchboard.agent` and `set` steps, strict jq expressions, conditional skips, input.from/output.as/export.as and inline draft-07 output.schema. The jq variable `$job_id` is the current Job UUID without hyphens; use it explicitly for supported MCP `_task_id` arguments. jq syntax/runtime errors fail the Job at evaluation; admission checks standard schema, supported fields, static binding names and expression delimiters. Use output.schema to require domain-level success; MCP isError/transport failures stop execution. Prefer normalized structured content; a distinct extra-content envelope is retained only when needed. Retry default is zero for this queue. Pause new claims independently via `node multi-step-control.js disable` in `tasks`; `enable` resumes. No effect on already running Jobs or the old queue.

Agent steps require explicit `instructions`, `enabled_tools` and inline JSON object `output.schema` (passed directly to Codex). Optional `input`, `model`, `reasoning_effort`, `file_artifacts`; session mode is fresh only. No `output.as` on agent steps; use a later `set` if needed. Configure login and, when needed, Switchboard MCP in the new Codex home. Agent launches directly without a readiness probe; no tools means no Switchboard MCP server. The managed requirements deny sandbox reads of `/run/secrets`. Agent artifacts are ordinary files under Job UUID/attempt/step index; no automatic recovery from artifacts. Place ACK steps after all required processing and delivery steps have succeeded; no transactional ACK or special handling.

Fresh managed installation requires enabled unattended private Bearer and the new three-service manifest. For an existing installation, run the one-off service expansion script described below. No production activation is part of development. The standalone fixture uses a synthetic HTTP MCP endpoint, not actual Core or production credentials.

### One-off service expansion for an existing installation

Only when the installed Tasks instance tracks an approved revision with the three-service manifest, obtain `scripts/expand-tasks-services.py` from that trusted revision (outside the installed Core checkout). From the installed Core checkout, run:

```sh
python3 /path/to/expand-tasks-services.py tasks           # dry run
python3 /path/to/expand-tasks-services.py tasks --apply   # actual update
```

Optional `--snapshot` uses Core's existing cold snapshot before the update. The unattended private Bearer credential must already be enabled. The script allows only the exact Tasks service addition in Core's in-memory update function; it retains the normal lifecycle lock, manifest/Compose/ownership checks, additive secret and state provisioning, existing PostgreSQL allocation, metadata update and Registry refresh. It refuses incompatible Core code or an unexpected service inventory. No edits to Core source, no uninstall/reinstall, no database or task conversion. After a successful update, ordinary `./switchboard addon update tasks` works again. New tools remain subject to ordinary Registry review/grants.

### Chollometro Task example

[`examples/chollometro-hot.json`](examples/chollometro-hot.json) is a complete `upsert_multi_step_task` request, based on the existing production Task (unchanged). One agent receives RSS rows and the Shopping Profile content, and may use only article and deal tools. Fixed reads, delivery and ACK are ordinary MCP steps. The Definition checks RSS errors, analysis counts, Telegram accepted status and nonempty message IDs, and ACK confirmation. The standalone scenario runs the exact Definition via real pg-boss and the actual Executor/Runner using synthetic MCP data and fake Codex. It does not evaluate real model quality or token savings; do those on representative data with a real Runner, without production delivery or ACK.

### Local HTML conversion

A deterministic `call: switchboard.convert_html` step accepts `with: {html, mode}`; `html` is a string or jq expression and `mode` is the static `markdown` or `text` literal. It reuses `convertHtml` from the existing file-artifact hook, with its intentionally limited report HTML subset (decoration dropped, links retained in Markdown). This is not a full Telegram HTML validator. Unsupported conversion fails the step. Use it before delivery when an archive is required; then pass the converted string to the archive MCP call after confirmed delivery. No agent, file reference, or extra MCP request is involved.

[`examples/markets-europe-test.json`](examples/markets-europe-test.json) is a one-off test request with explicit dates in `input`, not a schedule. It generates only one HTML report and converts it before Telegram, then archives the converted body with the confirmed message ID. Update the example's input dates before later runs. No production Task or Job is installed by this example.

### Codex usage collection (MVP)
Each worker collects its own execution telemetry and account observations. Defaults: account 900s, threads 3600s, history 86400s, initial thread delay 21600s, horizon 172800s. Override via `USAGE_ACCOUNT_SECONDS`, `USAGE_THREADS_SECONDS`, `USAGE_HISTORY_SECONDS`, `USAGE_THREAD_DELAY_SECONDS`, `USAGE_THREAD_HORIZON_SECONDS`. For multiple replicas of the same worker kind, assign a distinct stable `USAGE_WORKER_ID` to each replica (default is the worker kind, sufficient for the standard one-per-kind installation). Keep that identity across restarts. Raw data is stored in `usage_analytics.executions` and `usage_analytics.observations`, independently of queue retention. Raw observations are also available through the read-only MCP tool get_usage_observations; restrict its Core permission to trusted operators because raw provider responses may contain account identifiers. The Manager Tasks panel reads local execution telemetry; provider observations are not summed. Provider endpoints are unofficial. Missing data is not zero. Telemetry is best effort; backend outages or abrupt shutdown may lose reports. Account snapshots from different workers are retained with provenance and must not be summed. No takeover of deleted workers' sessions.

### Tasks operator panel

The existing Manager managed add-on UI registers the Tasks panel on installation/update. Tasks, Jobs and Usage are served under the PIN-protected Manager proxy; no external service port or extra login. Pause and resume operate on one schedule, retain its definition and options, and do not interrupt already enqueued Jobs. Run now enqueues a new Job, even for a paused schedule; it does not change execution gates. MCP exposes pause_task/resume_task/run_task and the corresponding multi_step_task operations. Existing schedules are active by default. Usage uses recorded local executions (including retries and individual agent steps), not account quota snapshots; missing metrics and incomplete telemetry are not zero. Job history is bounded by pg-boss retention.

For the representative managed upgrade test (disposable non-root Docker only), check out clean Core at `a284fb53597e269e4a712223ba272b72b8061e7c` and run `TASKS_DISPOSABLE_DOCKER=1 TASKS_CORE_CHECKOUT=/path/to/core python3 tests/operator-manager-e2e.py` from a clean Tasks checkout. This uses the real production-layout installer and Manager on loopback, not a mock. It starts with Tasks `92765bdd84388babecff4ff79ffc72c2fb570a75`, verifies additive secret provisioning and panel registration on update, and tests login, CSRF, read routes, pause and resume. No real account or model calls.
