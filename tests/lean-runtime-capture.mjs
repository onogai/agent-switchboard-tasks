// Real pinned-CLI wire capture, using a local dummy Responses provider and
// harmless HTTP MCP endpoints. No account, external writes or fabricated model
// completions. A 400 deliberately terminates each model request after capture.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {runAgentStep} from '../dist/src/execution/codex-runner.js';
import {connectionHome,connectionEnvironment,assertManagedHomeConfig} from '../dist/src/connections/connection-home.js';

// Resolve the test executable before switching to the production-style minimal
// environment. GitHub setup-node installs global packages outside its PATH.
const candidate=process.env.REAL_CODEX_BIN||'codex';
const lookup=spawnSync('which',[candidate],{encoding:'utf8'});
assert.equal(lookup.status,0,lookup.error?.message||lookup.stderr);
const bin=lookup.stdout.trim();
assert(bin.startsWith('/'),'Expected absolute Codex executable path');
const version=spawnSync(bin,['--version'],{encoding:'utf8'});
assert.match(version.stdout,/^codex-cli 0\.172\.0\s*$/);
const root=mkdtempSync(join(tmpdir(),'tasks-lean-capture-'));
const connectionId='00000000-0000-4000-8000-000000000002';
const connection=connectionHome(connectionId,true,root),home=connection.codex;
const token='disposable-fixture-core-token-not-production';
const captures=[];
const mcpRequests=[];
const schema={type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false};
const tool=name=>({name,description:'Read a harmless fixture',inputSchema:{type:'object',properties:{},additionalProperties:false}});
const server=createServer(async(req,res)=>{
  const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(data===undefined?undefined:JSON.stringify(data));};
  try{
    if(['/mcp','/extra'].includes(req.url))mcpRequests.push({path:req.url,http:req.method});
    if(req.method==='GET'&&req.url==='/v1/models')return reply(200,{object:'list',data:[]});
    if(req.method!=='POST')return reply(405,{});
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(req.url==='/v1/responses'){
      captures.push(body);
      return reply(400,{error:{message:'CAPTURE_COMPLETE',type:'invalid_request_error'}});
    }
    if(!['/mcp','/extra'].includes(req.url))return reply(404,{});
    if(req.url==='/mcp'&&(req.headers.authorization!=='Bearer '+token||req.headers['x-switchboard-tool-mode']!=='direct'))
      return reply(401,{});
    mcpRequests.push({path:req.url,method:body.method});
    if(body.id===undefined)return reply(202);
    let result;
    if(body.method==='initialize')result={protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
    else if(body.method==='tools/list')result={tools:req.url==='/mcp'?[tool('fixture_read'),tool('fixture_forbidden')]:[tool('independent_read')]};
    else if(body.method==='resources/list')result={resources:[]};
    else if(body.method==='resources/templates/list')result={resourceTemplates:[]};
    else if(body.method==='ping')result={};
    else return reply(200,{jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Method not found'}});
    return reply(200,{jsonrpc:'2.0',id:body.id,result});
  }catch{return reply(400,{});}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const url='http://127.0.0.1:'+server.address().port;
const configPath=join(home,'config.toml');
const config=enabled=>[
  'model="gpt-5.4"','model_provider="fixture"','model_reasoning_effort="low"',
  'include_environment_context=true','include_environment_context_time=true',
  '[features]','shell_tool=true','view_image=true',
  '[model_providers.fixture]','name="Fixture"','base_url='+JSON.stringify(url+'/v1'),
  'wire_api="responses"','request_max_retries=0','stream_max_retries=0',
  '[mcp_servers.extra]','url='+JSON.stringify(url+'/extra'),'enabled='+enabled,'required=true',
].join('\n')+'\n';
function callable(tools){
  const names=[];
  for(const t of tools){
    if(t.type==='namespace'){
      for(const f of t.tools??[]){
        assert.equal(f.type,'function');
        names.push(f.name.startsWith('mcp__')?f.name:t.name.replace(/__$/,'')+'__'+f.name);
      }
    }else if(t.type==='function')names.push(t.name);
    else names.push(t.name??t.type);
  }
  return names.sort();
}
const resources=['list_mcp_resources','list_mcp_resource_templates','read_mcp_resource'];
async function capture(label,enabledTools,explicitModel){
  const before=readFileSync(configPath);
  const count=captures.length;
  const requestStart=mcpRequests.length;
  const artifacts=join(root,label);
  const jobId='00000000-0000-4000-8000-000000000001';
  try{await assert.rejects(runAgentStep({index:0,name:'capture',config:{
    instructions:'Return the requested value.',enabled_tools:enabledTools
  },input:{value:'synthetic'},schema},{jobId,attemptIndex:0,deadline:Date.now()+45000,signal:new AbortController().signal,
    connectionRoot:root,resolve:async()=>({profile_id:'00000000-0000-4000-8000-000000000003',profile_name:'Fixture',connection_id:connectionId,connection_name:'Fixture',runtime:'codex-cli',auth_type:'chatgpt-oauth',model:'gpt-5.4',reasoning_effort:explicitModel?'medium':'low',selection_source:'default'}),artifacts,binary:bin,coreUrl:url+'/mcp',coreToken:token}),/Codex did not complete successfully/);
  }finally{
    console.log(JSON.stringify({label,mcpRequests:mcpRequests.slice(requestStart)}));
    // All endpoints, prompts and credentials here are disposable fixtures.
    const stderr=join(artifacts,jobId,'0','0','stderr.log');
    try{console.log(readFileSync(stderr,'utf8').replaceAll(token,'[fixture-token]').slice(0,6000));}catch{}
  }
  assert.deepEqual(readFileSync(configPath),before,'retained config changed');
  assert.equal(captures.length,count+1,'expected precisely one real outgoing request');
  const body=captures[count];
  const metadata=JSON.parse(readFileSync(join(artifacts,jobId,'0','0','metadata.json'),'utf8'));
  assert.equal(metadata.runtime_variant,'lean');assert.equal(metadata.status,'failed');
  assert.equal(body.model,'gpt-5.4');
  assert.equal(body.reasoning?.effort,explicitModel?'medium':'low');
  assert.equal(body.text?.format?.type,'json_schema');
  const context=JSON.stringify([body.instructions,body.input]);
  assert(context.includes('Execute the requested task. Use the available tools when needed. Return the requested result.'));
  assert(context.includes('Return the requested value.'));
  assert(context.includes('00000000000040008000000000000001'));
  assert.match(context,/\bcurrent_date\b|\bcurrent date\b/i);
  const names=callable(body.tools??[]);
  console.log(JSON.stringify({label,tools:names,wire_tools:body.tools?.map(t=>({type:t.type,name:t.name,children:t.tools?.map(f=>({type:f.type,name:f.name}))})),context_bytes:Buffer.byteLength(context),schema:body.text.format.type,reasoning:body.reasoning?.effort}));
  return names;
}
try{
  writeFileSync(configPath,config(true),{mode:0o600});
  assert.throws(()=>assertManagedHomeConfig(connection),/Unsupported LLM Connection config/);
  // Match the model used by the PoC for unauthenticated wire capture.
  // Sol itself is tested separately with the native authenticated provider.
  const resolved=spawnSync(bin,['mcp','get','extra','--json'],{
    env:connectionEnvironment(connection),encoding:'utf8',timeout:15000
  });
  assert.equal(resolved.status,0,resolved.error?.message||resolved.stderr||String(resolved.signal));
  console.log('Independent fixture config:',resolved.stdout);
  const negative=await capture('unsupported-extra',[],false);
  assert(negative.includes('mcp__extra__independent_read'),'negative fixture must expose independent server');
  assert(negative.every(n=>n==='mcp__extra__independent_read'||resources.includes(n)),'unexpected built-in on negative fixture');
  // Deployment gate fails for the negative fixture, then operator manually
  // disables the independent entry; never silently alter it in the Runner.
  assert.notDeepEqual(negative,[]);
  writeFileSync(configPath,config(false),{mode:0o600});
  assert.deepEqual(await capture('supported-no-tools',[],false),[]);
  const managed=await capture('supported-managed',['fixture_read'],true);
  assert(managed.includes('mcp__switchboard__fixture_read'));
  assert(managed.every(n=>n==='mcp__switchboard__fixture_read'||resources.includes(n)));
  assert.equal(managed.length,new Set(managed).size);
  console.log('PASS real CLI wire capture / retained-home gate / native schema (no live model)');
}finally{
  await new Promise(resolve=>server.close(resolve));
  rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
