# Stage 0 compatibility spike (not production code)

Run in a disposable Node 22.16.0 environment:
```sh
cd docs/change-requests/multi-step-spike
npm install --no-audit --no-fund --save-exact @openworkflowspec/sdk@1.0.3-alpha8 jq-wasm@3.0.0-jq-1.8.2 typescript@5.8.3 @types/node@22.15.30
./node_modules/.bin/tsc --strict --skipLibCheck --target ES2022 --module NodeNext --moduleResolution NodeNext --types node check.mts
node check.mjs
```
The three JSON files are proposed Task Definitions for schema and data-flow checks, not deployable Tasks or complete migrated prompts. No live MCP calls, model invocations, ACKs or external writes. `switchboard.mcp` and `switchboard.agent` are static local function names (OWS CallFunction), resolved only by the future Executor; no remote lookup. The MCP binding's successful value is normalized tool data; errors stop execution. The fixtures assume that failure contract; they do not prove it. Agent binding returns structured business data. Markets date values are explicit fixture inputs; scheduling and production dates, pagination/duplicate-edition check, permissions and exact data semantics still need implementation/review. Feedback destination/context must be verified before activation. 

SDK stable 1.0.3 release [publish run](https://github.com/open-workflow-specification/sdk-typescript/actions/runs/45161849630) failed before publish; v1.0.3-alpha8 had a successful release run. Test alpha8 with DSL 1.0.3 as a candidate, not an unconditional approval of prerelease dependencies. The temporary branch-specific CI job is solely for this check; remove before merge. No root package.json/lockfile modifications.

Core source confirms stateless private HTTP /mcp on 8767, production addon DNS alias mcp; use http://mcp:8767/mcp with installer-provisioned unattended coretoken, X-Switchboard-Tool-Mode: direct. Verify both layouts and actual profile grants in integration. Private MCP rejects MCP session IDs. No arbitrary transport configuration. The new Executor handles Runner availability only when an agent step needs execution; deterministic steps do not depend on Codex readiness. Actual agent filesystem credential protection and authority of callers who create definitions require verification before enabling side effects.
