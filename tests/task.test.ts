import test from 'node:test';
import assert from 'node:assert/strict';
import {validateDefinition} from '../src/tasks/definition.js';
import {authoringDefinition,authoringExamples} from '../src/tasks/authoring.js';
import {preflightDefinition,executionCatalog,searchExecutionTools} from '../src/tasks/execution-catalog.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {Ajv} from 'ajv';
import {loadJq} from 'jq-wasm';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeDefinition,normalizeMcpResult} from '../src/execution/execution.js';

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
  assert.deepEqual(out.result,{value:4,literal:'${ . }'});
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
  assert.deepEqual(normalizeMcpResult({structuredContent:content,content:[{type:'text',text:'{"count":0}'}]}),content);
  assert.deepEqual(normalizeMcpResult({content:[{type:'text',text:'{"count":0}'}]}),content);
  assert.deepEqual(normalizeMcpResult({structuredContent:content,content:[{type:'text',text:'{"count":0}'},{type:'text',text:'extra'}]}),{structuredContent:content,content:[{type:'text',text:'extra'}]});
  assert.throws(()=>normalizeMcpResult({isError:true,content:[{type:'text',text:'secret'}]}),/MCP tool reported failure/);
});

test('agent configuration requires explicit tools and direct output schema',()=>{
  const output={schema:{format:'json',document:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false}}};
  const agent={call:'switchboard.agent',with:{instructions:'Analyze',enabled_tools:[]},output};
  assert.doesNotThrow(()=>validateDefinition(def({a:agent})));
  assert.doesNotThrow(()=>validateDefinition(def({a:{...agent,with:{...agent.with,llm_profile_id:'1b06dc2f-8011-4cd7-92d2-b72f60733ccd'}}})));
  for(const llm_profile_id of [null,'${ .profile }','invalid'])assert.throws(()=>validateDefinition(def({a:{...agent,with:{...agent.with,llm_profile_id}}})),/literal profile UUID/);
  for(const key of ['model','reasoning_effort'])assert.throws(()=>validateDefinition(def({a:{...agent,if:expr('false'),with:{...agent.with,[key]:'legacy'}}})),/legacy inline LLM setting/);
  assert.throws(()=>validateDefinition(def({a:{...agent,with:{...agent.with,session_mode:'resume'}}})),/unsupported/);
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
  assert.equal(plain.result,'Title & facts\n\nSource');
});

test('local diagnostics preserve offending property and nested expression path',()=>{
  assert.throws(()=>validateDefinition({...def({a:{set:{x:1}}}),unexpected:true}),/definition\.unexpected: unsupported property/);
  assert.throws(()=>validateDefinition(def({a:{set:{nested:{value:'${ broken'}}}})),/do\.0\.set\.nested\.value: invalid expression delimiters/);
});

test('authoring examples validate and execute with existing doubles',async()=>{
  for(const example of Object.values(authoringExamples)){
    const definition=authoringDefinition.parse(example);
    validateDefinition(definition);
    const result=await executeDefinition(definition,{},async(name,args)=>{assert.equal(name,'rss_get_headlines');assert.deepEqual(args.sources,['example-feed']);return {count:1};},signal(),Infinity,async()=>({output:{summary:'Hello'},usage:{}}));
    assert(result.result);
  }
  const invalid=authoringDefinition.parse({...authoringExamples.deterministic,extra:true});
  assert.throws(()=>validateDefinition(invalid),/extra/);
});
test('advisory preflight distinguishes literal, dynamic, missing and unavailable',async()=>{
  const load=async()=>({status:'available' as const,tools:[{name:'read',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}}]});
  const check=(name:string,args:unknown)=>preflightDefinition(validateDefinition(def({read:{call:'switchboard.mcp',with:{name,arguments:args}}})),load);
  assert.equal((await check('read',{id:'x'})).status,'passed');
  assert.equal((await check('read',{id:1})).status,'failed');
  assert.equal((await check('read',{id:expr('.id')})).status,'incomplete');
  assert.equal((await check('missing',{})).status,'failed');
  assert.equal((await preflightDefinition(validateDefinition(def({read:{call:'switchboard.mcp',with:{name:'read',arguments:{}}}})),async()=>({status:'unavailable'}))).status,'unavailable');
  assert.equal((await preflightDefinition(validateDefinition(authoringExamples.agent),async()=>assert.fail('unexpected discovery'))).status,'not_applicable');
});

test('pinned jq public API has no compile-only operation; delimiter checking is local',async()=>{
  const jq=await loadJq();
  assert.equal(jq.version,'jq-1.8.2');
  assert.equal(typeof jq.raw,'function');
  assert.equal('compile' in jq,false);
  assert.throws(()=>validateDefinition(def({a:{if:'${ broken',set:{ok:true}}})),/do\.0\.if: invalid expression delimiters/);
});
test('actual MCP wire schema and SDK parsing preserve valid definitions and reject unknown fields',async()=>{
  const s=new McpServer({name:'authoring-fixture',version:'1'});
  s.registerTool('validate_definition',{inputSchema:{definition:authoringDefinition}},async ({definition})=>{
    validateDefinition(definition);
    return {content:[{type:'text',text:JSON.stringify(definition)}]};
  });
  const [a,b]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'authoring-test',version:'1'});
  await s.connect(a);await client.connect(b);
  try{
    const {tools}=await client.listTools();
    const wire=tools[0].inputSchema;
    const validate=new Ajv({strict:false}).compile(wire);
    const fixtures=Object.values(authoringExamples);
    for(const definition of fixtures){
      assert(validate({definition}),JSON.stringify(validate.errors));
      const result=await client.callTool({name:'validate_definition',arguments:{definition}});
      assert(!result.isError,JSON.stringify(result.content));
      assert.deepEqual(JSON.parse((result.content as {text:string}[])[0].text),definition);
    }
    for(const definition of [
      {...authoringExamples.deterministic,extra:true},
      def({a:{set:{x:1},unexpected:true}}),
      def({a:{call:'switchboard.mcp',with:{name:'read',arguments:{},unexpected:true}}}),
      {document:{},do:[]}
    ]){
      const result=await client.callTool({name:'validate_definition',arguments:{definition}});
      assert(result.isError);
    }
  }finally{await client.close();await s.close();}
});
test('execution catalog uses actual HTTP MCP pagination, direct bearer and bounded failure',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tasks-catalog-'));
  const token='disposable-catalog-test-token-not-production';
  const file=join(dir,'token');writeFileSync(file,token,{mode:0o600});
  let mode='ok',calls:string[]=[],wrongHeaders=false;
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    wrongHeaders||=req.headers.authorization!=='Bearer '+token||req.headers['x-switchboard-tool-mode']!=='direct'||!!req.headers['mcp-session-id'];
    let body='';for await(const chunk of req)body+=chunk;
    const msg=JSON.parse(body);calls.push(msg.method);
    if(msg.method==='notifications/initialized'){res.writeHead(202).end();return;}
    if(msg.method==='tools/list'&&mode==='timeout')return;
    if(msg.method==='tools/list'&&mode==='redirect'){res.writeHead(302,{location:'/other'}).end();return;}
    if(msg.method==='tools/list'&&mode==='large'){res.writeHead(200,{'content-type':'application/json'}).end('x'.repeat(4*1024*1024+1));return;}
    const schema={type:'object',properties:{id:{type:'string'}},required:['id']};
    const result=msg.method==='initialize'?{protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
      msg.params?.cursor?{tools:[{name:'second',inputSchema:schema}],...(mode==='partial'?{nextCursor:'page2'}:{})}:
      {tools:[{name:'first',description:'Read first item',inputSchema:schema,annotations:{readOnlyHint:true}}],nextCursor:'page2'};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert(address&&typeof address!=='string');
  const env={CORE_MCP_URL:'http://127.0.0.1:'+address.port+'/mcp',CORE_MCP_TOKEN_FILE:file};
  const load=()=>executionCatalog(env,1500);
  try{
    const catalog=await load();assert.equal(catalog.status,'available');
    if(catalog.status==='available')assert.deepEqual(catalog.tools.map(t=>t.name),['first','second']);
    assert.deepEqual(calls,['initialize','notifications/initialized','tools/list','tools/list']);
    assert(!wrongHeaders);assert(!JSON.stringify(catalog).includes(token));
    const exact=await searchExecutionTools({name:'first',query:'',offset:0,limit:1},load);
    assert.deepEqual((exact as {tool?:unknown}).tool,{name:'first',description:'Read first item',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']},annotations:{readOnlyHint:true}});
    assert.deepEqual(await searchExecutionTools({query:'first',offset:0,limit:1},load),{status:'available',total:1,tools:[{name:'first',description:'Read first item'}]});
    for(const failure of ['partial','redirect','large','timeout']){
      mode=failure;calls=[];
      assert.deepEqual(await load(),{status:'unavailable'},failure);
      assert(calls.every(m=>['initialize','notifications/initialized','tools/list'].includes(m)));
    }
    assert.deepEqual(await executionCatalog({},100),{status:'unavailable'});
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});}
});
test('native app scope and unsupported schemas are explicit',async()=>{
  const native=def({a:{...authoringExamples.agent.do[0].summarize,with:{instructions:'Read events',enabled_tools:['codex_apps.google_calendar.search_events']}}});
  const result=await preflightDefinition(validateDefinition(native),async()=>assert.fail('native apps are not discovered via MCP'));
  assert.equal(result.status,'incomplete');assert.equal(result.checked.length,1);
  const mcp=validateDefinition(def({a:{call:'switchboard.mcp',with:{name:'read',arguments:{}}}}));
  for(const inputSchema of [{type:'object',$schema:'https://json-schema.org/draft/2020-12/schema'},{type:'object',properties:{id:{$ref:'https://example.invalid/schema'}}}]){
    const pre=await preflightDefinition(mcp,async()=>({status:'available',tools:[{name:'read',inputSchema}]}));
    assert.equal(pre.status,'incomplete');assert.equal(pre.diagnostics.length,0);
  }
});

test('legacy inline LLM configuration rejects before deterministic side effects even when agent is skipped',async()=>{
  const d=def({read:{call:'switchboard.mcp',with:{name:'fixture_read',arguments:{}}}},{agent:{...authoringExamples.agent.do[0].summarize,if:expr('false'),with:{instructions:'legacy',enabled_tools:[],model:'legacy'}}});
  await assert.rejects(executeDefinition(d,{},async()=>assert.fail('side effect before structural validation'),signal()),/legacy inline LLM setting/);
});
