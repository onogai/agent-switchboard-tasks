# Tasks addon — contributor guide

## Layout
- TypeScript entrypoints under src/: server, executor, executor-control, connection-maintenance.
- Internal backend modules: src/api, src/tasks, src/execution, src/connections, src/usage, src/common.
- Browser UI: native ES modules under ui/; app.js coordinates views.
- Tests: tests/; production packaging: scripts/package-runtime.mjs.

## Working rules
- Preserve the API/Executor isolation boundary and independent Connection homes.
- Keep one Task Executor; do not introduce a second execution path.
- Preserve profile resolution precedence (step, task/job, global default).
- Keep changes small, avoid new runtime dependencies and unnecessary abstractions.
- Do not expose credentials or weaken sandbox, mount or network restrictions.
- Keep runtime entrypoints stable. Runtime packaging follows emitted local dependencies; add regression coverage for new entrypoints.
- UI requests must remain Manager-proxy compatible and preserve CSRF and stale-response guards. Keep view-specific state within its view module.

## Verification
Use Node 22.16.0 and npm ci, then npm run verify for the local TypeScript, unit and UI syntax checks. Full Tasks CI additionally exercises production images, PostgreSQL, native runtime capture and browser smoke tests. Deployment-sensitive changes require the matching Core disposable integration suite. Do not run destructive deployment tests on a production host.

Update durable documentation when behavior changes. Keep historical proposals in Git history rather than duplicating current contracts.
