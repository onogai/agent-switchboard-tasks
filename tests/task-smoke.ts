import assert from 'node:assert/strict';
import express from 'express';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {z} from 'zod';
import {Ajv} from 'ajv';
import {resumeClaims,pauseClaims,claimPauseFile} from '../src/tasks/claim-gate.js';
const secret=(name:string)=>readFileSync(process.env[name]!,'utf8').trim();
const queueToken=secret('MCP_TOKEN_FILE'),workerToken=secret('EXECUTOR_TOKEN_FILE');
const fixtureToken='disposable-fixture-core-token-not-production';
const app=express();
let readCount=0,ackCount=0,profileCount=0,updateCount=0;
let rejectUpdate=false;
app.post('/mcp',express.json(),async(req,res)=>{
  if(req.get('authorization')!=='Bearer '+fixtureToken||req.get('x-switchboard-tool-mode')!=='direct'||req.get('mcp-session-id')){res.status(401).end();return;}
  const server=new McpServer({name:'private-core-fixture',version:'1.0.0'});
  server.registerTool('fixture_read',{inputSchema:{empty:z.boolean(),fail:z.boolean()}},async a=>{
    readCount++;
    if(a.fail)return {isError:true,content:[{type:'text' as const,text:'fixture failure'}]};
    const value={events:a.empty?[]:[{id:'one'}]};
    return {structuredContent:value,content:[{type:'text' as const,text:JSON.stringify(value)}]};
  });
  server.registerTool('fixture_ack',{inputSchema:{ids:z.array(z.string())}},async a=>{
    assert.deepEqual(a.ids,['one']);ackCount++;return {content:[{type:'text' as const,text:'{"ok":true}'}]};
  });
  server.registerTool('fixture_profile',{inputSchema:{}},async()=>{
    profileCount++;const value={content:'old profile',etag:'fixture-etag'};
    return {structuredContent:value,content:[{type:'text' as const,text:JSON.stringify(value)}]};
  });
  server.registerTool('fixture_update',{inputSchema:{content:z.string(),etag:z.string()}},async a=>{
    assert.equal(a.content,'revised profile');assert.equal(a.etag,'fixture-etag');
    if(rejectUpdate)return {isError:true,content:[{type:'text' as const,text:'fixture update failed'}]};
    updateCount++;return {content:[{type:'text' as const,text:'{"ok":true}'}]};
  });
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  res.on('close',()=>void server.close().catch(()=>{}));
  await server.connect(transport);await transport.handleRequest(req,res,req.body);
});
app.all('/mcp',(_req,res)=>{res.status(405).end();});
const listener=app.listen(8769,'0.0.0.0');
const c=new Client({name:'foundation-smoke',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+queueToken}}}));
async function call(name:string,args:Record<string,unknown>={}){
  const r=await c.callTool({name,arguments:args});
  if(!('content' in r)||!Array.isArray(r.content))throw Error('Invalid response');
  const first=r.content[0];if(first?.type!=='text')throw Error('Invalid response');
  if(r.isError)throw Error(first.text);
  return JSON.parse(first.text);
}
const connectionId=process.env.TASK_SMOKE_CONNECTION_ID;
assert(connectionId,'Standalone must provision the synthetic Connection first');
const analysis=(await call('create_llm_profile',{name:'Task smoke analysis',description:'Fixture analysis',connection_id:connectionId,model:'fixture-analysis',reasoning_effort:'low'})).profile;
const editor=(await call('create_llm_profile',{name:'Task smoke editor',description:'Fixture verification',connection_id:connectionId,model:'fixture-editor',reasoning_effort:'high'})).profile;
await call('set_default_llm_profile',{id:analysis.id});
const expr=(s:string)=>'${ '+s+' }';
const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'foundation-test',version:'1.0.0'},do:[
  {read:{call:'switchboard.mcp',with:{name:'fixture_read',arguments:{empty:expr('.empty'),fail:expr('.fail')}},export:{as:expr('$context + {read: .}')}}},
  {ack:{if:expr('($context.read.events | length) > 0'),call:'switchboard.mcp',with:{name:'fixture_ack',arguments:{ids:expr('$context.read.events | map(.id)')}}}}
]};
const nonempty=expr('($context.inbox.events | length) > 0');
const agentSchema=(properties:Record<string,object>)=>({schema:{format:'json',document:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}}});
const feedback={...definition,do:[
  {initial:{set:{empty:expr('.empty'),fail_agent:expr('.fail_agent')},export:{as:expr('$context + {input: .}')}}},
  {inbox:{call:'switchboard.mcp',with:{name:'fixture_read',arguments:{empty:expr('.empty'),fail:false}},export:{as:expr('$context + {inbox: .}')}}},
  {profile:{if:nonempty,call:'switchboard.mcp',with:{name:'fixture_profile',arguments:{}},export:{as:expr('$context + {profile: .}')}}},
  {interpret:{if:nonempty,call:'switchboard.agent',with:{instructions:'Fixture interpret feedback',input:{events:expr('$context.inbox.events'),profile:expr('$context.profile.content'),fail_agent:expr('$context.input.fail_agent')},enabled_tools:[],llm_profile_id:analysis.id},output:agentSchema({changed:{type:'boolean'},content:{type:'string'}}),export:{as:expr('$context + {decision: .}')}}},
  {verify:{if:nonempty,call:'switchboard.agent',with:{instructions:'Fixture verify feedback',input:{content:expr('$context.decision.content')},enabled_tools:[],llm_profile_id:editor.id},output:agentSchema({approved:{type:'boolean',const:true}})}},
  {update:{if:nonempty,call:'switchboard.mcp',with:{name:'fixture_update',arguments:{content:expr('$context.decision.content'),etag:expr('$context.profile.etag')}},output:agentSchema({ok:{type:'boolean',const:true}})}},
  {ack:{if:nonempty,call:'switchboard.mcp',with:{name:'fixture_ack',arguments:{ids:expr('$context.inbox.events | map(.id)')}}}}
]};
async function wait(id:string,state:string){
  for(let i=0;i<60;i++){
    const {job}=await call('get_job',{job_id:id});
    if(job?.state===state)return job;
    if(job&&['completed','failed','cancelled'].includes(job.state))throw Error('Unexpected Job state '+job.state+'; job '+id+'; synthetic fixture output '+JSON.stringify(job.output??null));
    await sleep(500);
  }
  throw Error('Job did not settle');
}
const post=(path:string,token:string,data:object={})=>fetch('http://127.0.0.1:8776'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)});
try{
  const catalog=JSON.parse(readFileSync(new URL('./mcp-catalog.json',import.meta.url),'utf8'));
  const listed=await c.listTools();
  const changed=new Set(['instructions','search_execution_tools','validate_definition','create_job','upsert_task','list_llm_profiles','get_llm_profile','create_llm_profile','update_llm_profile','archive_llm_profile','set_default_llm_profile','list_connections','calculate_usage_economics','validate_connection_pricing','set_connection_pricing']);
  assert.deepEqual(listed.tools.filter(t=>!changed.has(t.name)),catalog.filter((t:{name:string})=>!changed.has(t.name)));
  for(const name of changed)assert(listed.tools.some(t=>t.name===name));
  for(const name of ['calculate_usage_economics','validate_connection_pricing','set_connection_pricing']){
    const tool=listed.tools.find(t=>t.name===name)!;
    assert.equal(tool.annotations?.readOnlyHint,name!=='set_connection_pricing');
    assert.equal(tool.annotations?.destructiveHint,name==='set_connection_pricing');
    assert(tool.inputSchema.properties?.[name==='calculate_usage_economics'?'tokens':'pricing']);
  }
  assert.equal((await call('validate_connection_pricing',{pricing:null})).valid,true);
  const instructions=await call('instructions');
  for(const example of Object.values(instructions.examples))assert.equal((await call('validate_definition',{definition:example})).valid,true);
  for(const name of ['create_job','upsert_task','validate_definition']){
    const tool=listed.tools.find(t=>t.name===name)!;
    assert(tool.description?.includes('tasks_instructions'));
    const shape=tool.inputSchema.properties?.definition as {properties?:Record<string,unknown>}|undefined;
    assert(shape?.properties?.document&&shape.properties.do);
    const valid=new Ajv({strict:false}).compile(tool.inputSchema);
    for(const example of Object.values(instructions.examples)){
      const args={definition:example,...(name==='upsert_task'?{task_id:'schema-check',cron:'0 0 1 1 *'}:{})};
      assert(valid(args),JSON.stringify(valid.errors));
    }
  }
  assert.equal((await call('search_execution_tools',{name:'fixture_read'})).tool.name,'fixture_read');
  assert.equal((await call('search_execution_tools',{name:'unknown_fixture'})).tool,null);
  await assert.rejects(call('validate_definition',{definition:{...definition,unsupported:true}}));
  await assert.rejects(call('validate_definition',{definition:{...definition,do:[{a:{set:{ok:true},unsupported:true}}]}}));
  assert.equal(readCount,0);
  console.log('PASS single Task MCP catalog');
  assert.equal((await post('/executor/claim',queueToken)).status,401);
  assert.equal((await post('/multi-step-worker/claim',workerToken)).status,404);
  assert.equal((await post('/mcp',workerToken)).status,401);
  assert.equal((await call('validate_definition',{definition})).preflight.status,'incomplete');
  await assert.rejects(call('create_job',{definition:{document:{},do:[]}}));
  await assert.rejects(call('upsert_task',{task_id:'invalid',cron:'0 0 1 1 *',definition:{document:{},do:[]}}));
  const scheduleArgs={title:'Fixture schedule',description:'Verify task metadata round trip.',task_id:'fixture-schedule',cron:'0 0 1 1 *',timezone:'Europe/Madrid',definition,input:{empty:true,fail:false},missed:'once',priority:7,retry_limit:1,heartbeat_seconds:60,expire_in_seconds:120,retention_seconds:3600};
  const created=(await call('upsert_task',scheduleArgs)).task;
  assert.deepEqual(created.config,scheduleArgs);
  const paused=(await call('set_task_paused',{task_id:scheduleArgs.task_id,paused:true})).task;
  assert.deepEqual(paused.config,scheduleArgs);
  assert.equal(paused.paused,true);
  const detail=(await call('get_task',{task_id:scheduleArgs.task_id})).task;
  assert.deepEqual(detail.config,scheduleArgs);
  const compact=(await call('list_tasks')).tasks.find((t:{task_id:string})=>t.task_id===scheduleArgs.task_id);
  assert.deepEqual(Object.keys(compact).sort(),['task_id','cron','timezone','paused','createdOn','updatedOn','pausedAt','title','description'].sort());
  assert.equal(compact.paused,true);
  assert.equal(compact.title,scheduleArgs.title);
  assert.equal(compact.description,scheduleArgs.description);
  const legacy=(await call('list_tasks',{include_definition:true})).tasks.find((t:{task_id:string})=>t.task_id===scheduleArgs.task_id);
  const {config,...legacyDetail}=detail;
  assert.deepEqual(legacy,legacyDetail);
  const replacement={...config,cron:'0 1 1 1 *'};
  const updated=(await call('upsert_task',replacement)).task;
  assert.deepEqual(updated.config,replacement);
  assert.equal(updated.paused,true);
  assert.deepEqual((await call('get_task',{task_id:scheduleArgs.task_id})).task.config,replacement);
  const {title,description,...oldClient}=replacement;
  assert.deepEqual((await call('upsert_task',oldClient)).task.config,replacement);
  const resumed=(await call('set_task_paused',{task_id:scheduleArgs.task_id,paused:false})).task;
  assert.deepEqual(resumed.config,replacement);
  const cleared=(await call('upsert_task',{...oldClient,title:null,description:null})).task;
  assert.deepEqual(cleared.config,oldClient);
  await call('delete_task',{task_id:scheduleArgs.task_id});
  pauseClaims(claimPauseFile);
  const fresh=await call('create_job',{definition,input:{empty:false,fail:false}});
  assert.equal((await call('get_job',{job_id:fresh.job_id})).job.state,'created');
  assert((await call('list_jobs',{state:'created'})).jobs.some((j:{job_id:string})=>j.job_id===fresh.job_id));
  resumeClaims(claimPauseFile);
  await wait(fresh.job_id,'completed');
  assert.equal(readCount,1);assert.equal(ackCount,1);
  const empty=await call('create_job',{definition,input:{empty:true,fail:false}});
  await wait(empty.job_id,'completed');assert.equal(readCount,2);assert.equal(ackCount,1);
  const failed=await call('create_job',{definition,input:{empty:false,fail:true}});
  await wait(failed.job_id,'failed');assert.equal(readCount,3);assert.equal(ackCount,1);
  console.log('PASS Task execution, validation, private MCP, conditional skip, failure without ACK');
  assert.equal((await call('validate_definition',{definition:feedback})).valid,true);
  async function submit(input:object,state:string){
    const {job_id:id}=await call('create_job',{definition:feedback,input});
    return await wait(id,state);
  }
  const emptyFeedback=await submit({empty:true,fail_agent:false},'completed');
  assert.equal(profileCount,0);assert.equal(updateCount,0);assert.equal(ackCount,1);
  assert.deepEqual(emptyFeedback.output.usage,{});
  const success=await submit({empty:false,fail_agent:false},'completed');
  assert.deepEqual(success.output.usage,{input_tokens:20,cached_input_tokens:10,output_tokens:4});
  writeFileSync('/runtime/agent-fixture-id',success.job_id,{mode:0o600});
  assert.equal(profileCount,1);assert.equal(updateCount,1);assert.equal(ackCount,2);
  await submit({empty:false,fail_agent:true},'failed');
  assert.equal(updateCount,1);assert.equal(ackCount,2);
  rejectUpdate=true;
  await submit({empty:false,fail_agent:false},'failed');
  assert.equal(updateCount,1);assert.equal(ackCount,2);
  console.log('PASS two fresh agent calls, usage, empty Inbox, failed agent/update without ACK');
}finally{
  resumeClaims(claimPauseFile);
  await c.close();
  await new Promise<void>(resolve=>listener.close(()=>resolve()));
}
