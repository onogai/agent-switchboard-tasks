#!/usr/bin/env node
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
const args=process.argv.slice(2);
assert(args.includes('exec'));
assert(!args.includes('resume'));
assert(!process.env.CORE_MCP_TOKEN_FILE);
assert(args.includes('mcp_servers.switchboard.enabled=false'));
const prompt=readFileSync(0,'utf8');
const delimiter='\n\nInput JSON:\n';
const start=prompt.lastIndexOf(delimiter);
assert(start>=0);
const input=JSON.parse(prompt.slice(start+delimiter.length));
const schema=JSON.parse(readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
console.log(JSON.stringify({type:'thread.started',thread_id:randomUUID()}));
let output:unknown;
if(prompt.startsWith('Fixture interpret feedback')){
  assert.equal(args[args.indexOf('--model')+1],'fixture-analysis');
  assert(args.includes('model_reasoning_effort="low"'));
  assert.equal(schema.properties.content.type,'string');
  assert.deepEqual(input.events,[{id:'one'}]);assert.equal(input.profile,'old profile');
  if(input.fail_agent)process.exit(2);
  output={changed:true,content:'revised profile'};
}else if(prompt.startsWith('Fixture verify feedback')){
  assert.equal(args[args.indexOf('--model')+1],'fixture-editor');
  assert(args.includes('model_reasoning_effort="high"'));
  assert.deepEqual(input,{content:'revised profile'});
  output={approved:true};
}else throw Error('Unexpected fixture instructions');
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:5,output_tokens:2}}));
writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(output));
