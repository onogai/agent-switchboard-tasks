import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDefinition} from '../multi-step-definition.js';
import {executeDefinition,normalizeMcp} from '../multi-step-execution.js';

const def=(...steps:object[])=>({document:{dsl:'1.0.3',namespace:'switchboard',name:'test',version:'1.0.0'},do:steps});
const expr=(s:string)=>'${ '+s+' }';
const signal=()=>new AbortController().signal;
test('standard and subset validator rejects unsupported constructs',()=>{
  assert.throws(()=>validateDefinition({document:{},do:[]}));
  assert.throws(()=>validateDefinition(def({a:{wait:{seconds:1}}})),/unsupported/);
  assert.throws(()=>validateDefinition(def({a:{call:'http',with:{method:'get',endpoint:'https://example.com'}}})),/switchboard.mcp/);
  assert.throws(()=>validateDefinition(def({a:{call:'switchboard.mcp',with:{name:expr('.name'),arguments:{}}}})),/static MCP/);
  assert.throws(()=>validateDefinition(def({a:{set:{x:1}}},{a:{set:{x:2}}})));
});
test('sequential data flow, skip passthrough, explicit output and context',async()=>{
  const calls:unknown[]=[];
  const d=def(
    {read:{call:'switchboard.mcp',with:{name:'fixture_read',arguments:{id:expr('.id')}},output:{as:expr('.data'),schema:{format:'json',document:{type:'object',required:['n'],properties:{n:{type:'integer'}}}}},export:{as:expr('$context + {read: .}')}}},
    {skip:{if:expr('.n == 0'),call:'switchboard.mcp',with:{name:'never',arguments:{}}}},
    {transform:{input:{from:expr('.n')},set:{value:expr('. + $context.read.n'),literal:expr('"\\u0024{ . }"')}}},
  );
  const out=await executeDefinition(d,{id:5},async(name,args)=>{calls.push({name,args});return {data:{n:2}};},signal());
  assert.deepEqual(calls,[{name:'fixture_read',args:{id:5}}]);
  assert.deepEqual(out.output,{value:4,literal:'${ . }'});
  assert.deepEqual(out.steps.map(s=>s.status),['completed','skipped','completed']);
});
test('errors and invalid output prevent all later calls',async()=>{
  let calls=0;
  const d=def({bad:{call:'switchboard.mcp',with:{name:'read',arguments:{}},output:{schema:{format:'json',document:{type:'object',required:['ok'],properties:{ok:{const:true}}}}}}},{ack:{call:'switchboard.mcp',with:{name:'ack',arguments:{}}}});
  await assert.rejects(executeDefinition(d,{},async()=>{calls++;return {ok:false}},signal()),/Output schema/);
  assert.equal(calls,1);
  for(const value of ['1,2','empty','error("bad")','not valid jq!']){
    await assert.rejects(executeDefinition(def({a:{set:{value:expr(value)}}}),{},async()=>null,signal()),/Step 0/);
  }
});
test('cancellation stops subsequent steps',async()=>{
  const abort=new AbortController();
  let calls=0;
  const d=def({one:{call:'switchboard.mcp',with:{name:'one',arguments:{}}}},{two:{call:'switchboard.mcp',with:{name:'two',arguments:{}}}});
  await assert.rejects(executeDefinition(d,{},async()=>{calls++;abort.abort();return {};},abort.signal));
  assert.equal(calls,1);
  await assert.rejects(executeDefinition(d,{},async()=>{calls++;return {};},signal(),Date.now()-1),/deadline/);
  assert.equal(calls,1);
});
test('normalization deduplicates JSON text and preserves extra content',()=>{
  const content={count:0};
  assert.deepEqual(normalizeMcp({structuredContent:content,content:[{type:'text',text:'{"count":0}'}]}),content);
  assert.deepEqual(normalizeMcp({content:[{type:'text',text:'{"count":0}'}]}),content);
  assert.deepEqual(normalizeMcp({structuredContent:content,content:[{type:'text',text:'{"count":0}'},{type:'text',text:'extra'}]}),{structuredContent:content,content:[{type:'text',text:'extra'}]});
  assert.throws(()=>normalizeMcp({isError:true,content:[{type:'text',text:'secret'}]}),/MCP tool reported failure/);
});

test('agent configuration requires a fresh session, explicit tools and direct output schema',()=>{
  const output={schema:{format:'json',document:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false}}};
  const agent={call:'switchboard.agent',with:{instructions:'Analyze',enabled_tools:[]},output};
  assert.doesNotThrow(()=>validateDefinition(def({a:agent})));
  assert.throws(()=>validateDefinition(def({a:{...agent,with:{...agent.with,session_mode:'resume'}}})),/fresh/);
  assert.throws(()=>validateDefinition(def({a:{...agent,with:{instructions:'Analyze'}}})),/allowlist/);
  assert.throws(()=>validateDefinition(def({a:{...agent,output:undefined}})),/schema/);
  assert.throws(()=>validateDefinition(def({a:{...agent,output:{...output,as:expr('.')}}})),/subsequent set/);
});

test('HTML conversion is local, strict, and passes Markdown to the next MCP call',async()=>{
  const html='<b>Title &amp; facts</b>\n\n<a href="https://example.com">Source</a>';
  const calls:unknown[]=[];
  const d=def(
    {convert:{call:'switchboard.convert_html',with:{html:expr('.report'),mode:'markdown'},export:{as:expr('{markdown: .}')}}},
    {archive:{call:'switchboard.mcp',with:{name:'archive',arguments:{content:expr('$context.markdown')}}}}
  );
  await executeDefinition(d,{report:html},async(name,args)=>{calls.push({name,args});return {};},signal());
  assert.deepEqual(calls,[{name:'archive',args:{content:'Title & facts\n\n[Source](<https://example.com>)'}}]);
  for(const report of [null,42,'<script>invalid</script>']){
    await assert.rejects(executeDefinition(d,{report},async()=>assert.fail('external call after failed conversion'),signal()),/HTML conversion/);
  }
  assert.throws(()=>validateDefinition(def({convert:{call:'switchboard.convert_html',with:{html:expr('.'),mode:'unknown'}}})),/expected markdown or text/);
  const plain=await executeDefinition(def({convert:{call:'switchboard.convert_html',with:{html,mode:'text'}}}),{},async()=>assert.fail('unexpected external call'),signal());
  assert.equal(plain.output,'Title & facts\n\nSource');
});
