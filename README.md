# Switchboard Tasks2

Experimental schema-v2 managed add-on for Switchboard. pg-boss 12.40.0 owns scheduling, queueing, retries, heartbeat supervision and attempt fencing in PostgreSQL. A stateless MCP adapter exposes its API; no agent executor or separate scheduler is implemented.

## Installation (after CI passes)

From the Switchboard host checkout:

```sh
./switchboard addon https://github.com/onogai/agent-switchboard-tasks2.git --target production
```

The installer owns private state and two generated secret files. PostgreSQL runs under the installer UID and stores its cluster under the add-on's postgres state directory. No host ports or extra networks are requested. PostgreSQL is reachable on the shared add-ons network, protected by SCRAM authentication (not a separate network or TLS). Both containers use read-only root filesystems and drop capabilities.

Initially approve tools for the interactive profile only. Do not enable unattended workers or migrate real schedules yet. No production rules are installed by default.

## MCP tools

- pgboss_schedule / pgboss_unschedule / pgboss_list_schedules / pgboss_preview_schedule
- pgboss_send / pgboss_claim / pgboss_heartbeat / pgboss_complete / pgboss_fail / pgboss_get_job

Claim returns id and retry_count; all outcome operations require both. Heartbeat renews liveness, not the absolute execution timeout. Queue retention is seven days after completion and one day before execution by default; these are pilot defaults. Retry limit counts retries, not total attempts.

## Migration is deliberately separate

Current Tasks rules contain application-specific timing windows, merge_next, stable scheduled occurrences, task correlation IDs and delivery state. The native pg-boss missed policy is not an equivalent of merge_next. No legacy rule, prompt, credential or history belongs in this public repo. Preserve existing Tasks and migrate a single test rule after verifying installation and behavior. No automatic cutover, rule import, dashboard or Manager UI is implemented. The add-on is not yet a drop-in replacement.

## Testing

CI builds both actual add-on images and starts them with installer-like state, credentials, network and UID. The smoke test runs through MCP against an empty test queue only, including authentication, cron, claim, heartbeat, complete, retry and stale attempt rejection. Do not run it on live queues. No database crash/fault-injection test yet. Direct dependency versions are pinned; transitive npm dependencies and base image tags are not locked in this initial version.
