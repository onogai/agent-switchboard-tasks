import {z} from 'zod';
import {nativeAppToolNames} from '../execution/codex-tool-overrides.js';

const obj=z.record(z.unknown());
const transform=z.union([obj,z.string()]).describe('Object template or entire jq expression in ${ ... }');
const step=z.object({
  call:z.enum(['switchboard.mcp','switchboard.agent','switchboard.convert_html','switchboard.compact_with_refs','switchboard.restore_from_refs']).optional(),
  with:z.object({
    name:z.string().optional().describe('Static canonical direct MCP tool name'),
    arguments:transform.optional(),
    instructions:z.string().optional().describe('Literal instructions for a fresh agent session'),
    enabled_tools:z.array(z.string()).optional().describe('Explicit direct MCP/native app tool allowlist; [] for no tools'),
    input:z.unknown().optional(),llm_profile:z.string().min(1).max(120).optional().describe('Literal LLM Profile name'),llm_profile_id:z.string().uuid().optional().describe('Literal LLM Profile UUID; omit to inherit job or global default'),
    data:z.unknown().optional(),types:z.array(z.literal('url')).optional(),refs:transform.optional(),escape:z.enum(['none','html']).optional(),
    html:z.string().optional(),mode:z.enum(['markdown','text']).optional()
  }).passthrough().optional(),
  set:transform.optional(),if:z.string().optional().describe('jq boolean expression'),
  input:z.object({from:transform}).passthrough().optional(),
  output:z.object({as:transform.optional(),schema:z.object({format:z.string().optional(),document:obj}).passthrough().optional()}).passthrough().optional(),
  export:z.object({as:transform}).passthrough().optional()
}).passthrough().describe('Exactly one binding or set; canonical validator checks binding-specific fields');
export const authoringDefinition=z.object({
  document:z.object({dsl:z.string(),namespace:z.string(),name:z.string(),version:z.string()}).passthrough(),
  do:z.array(z.record(step)).describe('Ordered array of singleton named-step maps with unique names')
}).passthrough().describe('OWS 1.0.3 supported subset. Read tasks_instructions before authoring.');

const document={dsl:'1.0.3',namespace:'switchboard',name:'example',version:'1.0.0'};
const read={call:'switchboard.mcp',with:{name:'rss_get_headlines',arguments:{sources:['example-feed'],since:'1h',limit:10,_task_id:'${ $job_id }'}}};
const agent={call:'switchboard.agent',with:{instructions:'Return a short summary of the input.',input:'${ . }',enabled_tools:[]},
  output:{schema:{format:'json',document:{type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false}}}};
export const authoringExamples={
  deterministic:{document,do:[{read}]},
  agent:{document,do:[{summarize:agent}]},
  combined:{document,do:[{read},{summarize:agent},{finish:{if:'${ .summary != "" }',set:{summary:'${ .summary }'}}}]}
};
export function authoringInstructions(){
  return {version:4, guidance:[
    'Task = recurring schedule; Job = one execution. create_job enqueues once. upsert_task fully replaces configuration but preserves paused state. Edit get_task.task.config and resubmit. UTC default; specify IANA timezone. missed=skip (default) or once; resume does not catch up paused time.',
    'Defaults: priority 0, retries 0, heartbeat 600s, expiry 3600s, retention 86400s. Retry only when side effects are safe to repeat.',
    'Use document {dsl:1.0.3, namespace, name, version} (all strings) and do array of singleton unique step-name maps. set, switchboard.mcp, switchboard.agent, switchboard.convert_html, switchboard.compact_with_refs and switchboard.restore_from_refs are supported. Prefer deterministic steps and use agents only for interpretation.',
    'Reference helpers: compact_with_refs takes data and optional types (default [url]), returns {data,refs}. Only full HTTP(S) string values are replaced with deduplicated [[URL:N]] markers. Keep refs outside agent input. restore_from_refs takes data, refs and optional escape (none default or html); restores markers inside strings and rejects unknown or malformed markers. Keys are unchanged. Restore before HTML conversion or delivery.',
    'MCP: with.name is a static canonical direct tool name; with.arguments is an object or jq expression. Use tasks_search_execution_tools to discover execution-profile names and schemas; metadata access does not grant execution rights. Examples use an illustrative RSS source example-feed; substitute a configured source and check the advertised schema/grant before running.',
    'Agent: fresh invocation; literal instructions, optional input and literal llm_profile name or llm_profile_id, explicit enabled_tools (empty for none), output.schema with inline JSON schema of type object; transform agent output in a subsequent set. Never specify inline model or reasoning_effort.',
    'Use tasks_list_llm_profiles to discover active profiles by description. Usually inherit the global default if suitable; select a stable ID on create_job/upsert_task or on a specific agent step when needed. Step selection overrides the captured job profile, which overrides the current default. Full upsert omission clears an old task assignment. Discovery and status are not guarantees of provider availability.',
    'Current value starts as Job input; input.from selects step input; if must yield a boolean (false skips); output.as transforms result; export.as replaces $context (initially {}). Use whole strings ${ jq } for expressions, nested in object templates as needed. $job_id is the hyphenless Job UUID, not the saved Task ID; pass it to _task_id when advertised. Each jq expression must produce exactly one value. jq syntax/runtime results are not preflight-verified.',
    'Check domain success before ACK or further side effects; MCP success alone is not sufficient. validate_definition checks local structure and advisory preflight, not authorization at dispatch, provider login, upstream health or dynamic values.',
    'Native app names below are separately reviewed; availability/login cannot be verified from MCP catalog.'
  ],native_apps:nativeAppToolNames,examples:authoringExamples};
}
