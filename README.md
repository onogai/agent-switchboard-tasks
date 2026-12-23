# Switchboard Tasks

Scheduled and ad hoc workflows for Switchboard. One definition format, one Task Executor, deterministic MCP and transformation steps, and optional Codex agent steps.

## Quick start

Use a compatible native Switchboard installation with the unattended private MCP profile enabled. Clone the addon with submodules and prepare the Docker host once using the reviewed `prepare_host.sh` (administrator privileges required).

Install through Core:

```sh
./switchboard addon install https://github.com/onogai/agent-switchboard-tasks.git --name tasks
```

Update with `./switchboard addon update tasks`. See [operations](docs/operations.md) for standalone installation, retained state, credentials and maintenance.

## Authoring and operation

Read the live MCP `tasks_instructions` contract before authoring definitions. Use `tasks_search_execution_tools` to discover the effective execution catalog, and validate definitions before scheduling. Examples are in [examples](examples/).

A Task is a saved definition, input, options and schedule. A Job is a queued execution snapshot. An ad hoc Job does not require a saved Task. The Manager panel provides Tasks, Jobs, LLM Config and Usage views. Definitions are authored through MCP.

Create and authorize Connections in Manager, then configure LLM Profiles. Deterministic Jobs do not require a model account.

## Development

Use Node 22.16.0:

```sh
npm ci
npm run verify
```

See [AGENTS.md](AGENTS.md) for code layout and contributor rules. Full CI includes database, packaging and browser checks; deployment-sensitive changes also require disposable Core integration acceptance.

## Reference

- [Architecture](docs/architecture.md)
- [Task definitions](docs/task-definitions.md)
- [LLM runtime](docs/llm-runtime.md)
- [Usage and economics](docs/usage.md)
- [Operations](docs/operations.md)
