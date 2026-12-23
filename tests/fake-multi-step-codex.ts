#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const args=process.argv.slice(2);
assert(args.includes('exec'));
assert(!args.includes('resume'));
assert(args.includes('model_instructions_file="/etc/codex/lean-instructions.md"'));
assert.equal(readFileSync('/etc/codex/lean-instructions.md','utf8').trim(),
  'Execute the requested task. Use the available tools when needed. Return the requested result.');
assert(args.includes('features.shell_tool=false'));
assert(args.includes('skills.bundled.enabled=false'));
assert(args.includes('web_search="disabled"'));
assert(!args.some(arg=>arg.startsWith('include_environment_context')));
assert(args.includes('--output-schema'));
assert(args.includes('default_permissions="tasks-agent"'));
assert(args.includes('cli_auth_credentials_store="file"'));
assert.match(process.env.CODEX_HOME??'',/^\/connections\/[0-9a-f-]{36}\/codex$/);
assert(!process.env.CORE_MCP_TOKEN_FILE);
if(args.includes('mcp_servers.switchboard.enabled=false')){
  assert(!process.env.SWITCHBOARD_MCP_TOKEN);
}else{
  const token='disposable-fixture-core-token-not-production';
  assert.equal(process.env.SWITCHBOARD_MCP_TOKEN,token);
  assert(!args.some(arg=>arg.includes(token)));
  assert(args.includes('mcp_servers.switchboard.bearer_token_env_var="SWITCHBOARD_MCP_TOKEN"'));
  assert(args.includes('mcp_servers.switchboard.required=true'));
  assert(args.includes('mcp_servers.switchboard.http_headers={"X-Switchboard-Tool-Mode"="direct"}'));
  assert(args.some(arg=>/^mcp_servers\.switchboard\.url="http:\/\/tasksci[a-f0-9]{10}:8769\/mcp"$/.test(arg)));
  assert(args.includes('shell_environment_policy.inherit="core"'));
  assert(args.includes('shell_environment_policy.ignore_default_excludes=false'));
}
const prompt=readFileSync(0,'utf8');
const delimiter='\n\nInput JSON:\n';
const start=prompt.lastIndexOf(delimiter);
assert(start>=0);
const input=JSON.parse(prompt.slice(start+delimiter.length));
const schema=JSON.parse(readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
console.log(JSON.stringify({type:'thread.started',thread_id:randomUUID()}));
let output:unknown;
if(prompt.startsWith('Fixture interpret feedback')){
  assert(args.includes('mcp_servers.switchboard.enabled=false'));
  assert.equal(args[args.indexOf('--model')+1],'fixture-analysis');
  assert(args.includes('model_reasoning_effort="low"'));
  assert.equal(schema.properties.content.type,'string');
  assert.deepEqual(input.events,[{id:'one'}]);assert.equal(input.profile,'old profile');
  if(input.fail_agent)process.exit(2);
  output={changed:true,content:'revised profile'};
}else if(prompt.startsWith('Fixture verify feedback')){
  assert(args.includes('mcp_servers.switchboard.enabled=false'));
  assert.equal(args[args.indexOf('--model')+1],'fixture-editor');
  assert(args.includes('model_reasoning_effort="high"'));
  assert.deepEqual(input,{content:'revised profile'});
  output={approved:true};
}else if(prompt.startsWith('МЕТА\nТи — персональний мисливець')){
  assert(!args.includes('mcp_servers.switchboard.enabled=false'));
  assert(args.includes('mcp_servers.switchboard.enabled_tools=["rss_read_articles","chollometro_get_deal"]'));
  assert.match(prompt,/use [a-f0-9]{32}\./);
  assert.deepEqual(input.headlines,{Chollometro:[[23,'Fixture headphones','20 EUR',1796299200]]});
  assert.equal(input.count,1);assert.deepEqual(Object.keys(input).sort(),['count','headlines','profile']);
  assert.deepEqual(Object.keys(schema.properties).sort(),['candidate_count','error','report','selected_count']);
  if(input.profile==='agent-error')output={error:'fixture system failure',report:'',candidate_count:0,selected_count:0};
  else output={error:null,report:'<b>Fixture</b> · ❌ не варто',candidate_count:input.profile==='agent-invalid-count'?2:1,selected_count:0};
}else throw Error('Unexpected fixture instructions');
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:5,output_tokens:2}}));
writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(output));
