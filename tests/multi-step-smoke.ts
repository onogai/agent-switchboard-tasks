import assert from 'node:assert/strict';
import express from 'express';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {z} from 'zod';
import {enable,disable,multiStepGate} from '../runtime-gate.js';
const secret=(name:string)=>readFileSync(process.env[name]!,'utf8').trim();
const queueToken=secret('MCP_TOKEN_FILE'),legacyToken=secret('WORKER_TOKEN_FILE'),workerToken=secret('MULTI_STEP_WORKER_TOKEN_FILE');
const fixtureToken='disposable-fixture-core-token-not-production';
const app=express();
let readCount=0,ackCount=0,profileCount=0,updateCount=0;
let rejectUpdate=false;
// Real public names and result shapes, isolated synthetic data only.
let scenario='success';
let shoppingCalls:string[]=[];
let shoppingJobId:string|undefined;
const batchId='1'.repeat(32);
const shoppingArgs={_task_id:z.string().regex(/^[a-f0-9]{32}$/)};
function recordShopping(name:string,id:string){
  shoppingJobId??=id;assert.equal(id,shoppingJobId);shoppingCalls.push(name);
}
const textReply=(value:object)=>({structuredContent:value as Record<string,unknown>,content:[{type:'text' as const,text:JSON.stringify(value)}]});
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
  server.registerTool('rss_get_headlines',{inputSchema:{...shoppingArgs,sources:z.array(z.string()),checkpoint:z.string(),since:z.string(),include_description:z.boolean(),include_timestamp:z.boolean(),limit:z.number()}},async a=>{
    recordShopping('rss',a._task_id);
    assert.deepEqual(a.sources,['chollometro-hot']);assert.equal(a.checkpoint,'chollometro-hot');assert.equal(a.since,'2h');
    assert.equal(a.include_description,true);assert.equal(a.include_timestamp,true);assert.equal(a.limit,100);
    if(scenario==='rss-error')return textReply({count:0,sources:{},has_more:false,errors:{'chollometro-hot':'fixture failure'}});
    if(scenario==='empty'||scenario==='empty-ack')return textReply({count:0,sources:{},has_more:false,...(scenario==='empty-ack'?{batch_id:batchId}:{})});
    return textReply({count:1,sources:{Chollometro:[[23,'Fixture headphones','20 EUR',1796299200]]},has_more:true,batch_id:batchId});
  });
  server.registerTool('knowledge_notes_read_page',{inputSchema:{...shoppingArgs,page:z.string(),space:z.string()}},async a=>{
    recordShopping('profile',a._task_id);
    assert.equal(a.page,'Wiki/Shopping/Profile');assert.equal(a.space,'knowledge');
    if(scenario==='profile-error')return {isError:true,content:[{type:'text' as const,text:'fixture failure'}]};
    return textReply({page:a.page,content:scenario,etag:'fixture-etag'});
  });
  server.registerTool('telegram_send',{inputSchema:{...shoppingArgs,destination:z.string(),parse_mode:z.string(),text:z.string()}},async a=>{
    recordShopping('delivery',a._task_id);
    assert.equal(a.destination,'shopping');assert.equal(a.parse_mode,'HTML');assert.equal(a.text,'<b>Fixture</b> · ❌ не варто');
    if(scenario==='delivery-unknown'||scenario==='delivery-partial'||scenario==='delivery-failed')
      return textReply({status:scenario.slice('delivery-'.length),message_ids:scenario==='delivery-partial'?['42']:[]});
    if(scenario==='delivery-no-id')return textReply({status:'accepted',message_ids:[]});
    return textReply({status:'accepted',message_ids:['42']});
  });
  server.registerTool('rss_ack_headlines',{inputSchema:{...shoppingArgs,batch_id:z.string()}},async a=>{
    recordShopping('ack',a._task_id);assert.equal(a.batch_id,batchId);
    return textReply({acknowledged:scenario!=='ack-failed'});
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
  {interpret:{if:nonempty,call:'switchboard.agent',with:{instructions:'Fixture interpret feedback',input:{events:expr('$context.inbox.events'),profile:expr('$context.profile.content'),fail_agent:expr('$context.input.fail_agent')},enabled_tools:[],model:'fixture-analysis',reasoning_effort:'low'},output:agentSchema({changed:{type:'boolean'},content:{type:'string'}}),export:{as:expr('$context + {decision: .}')}}},
  {verify:{if:nonempty,call:'switchboard.agent',with:{instructions:'Fixture verify feedback',input:{content:expr('$context.decision.content')},enabled_tools:[],model:'fixture-editor',reasoning_effort:'high'},output:agentSchema({approved:{type:'boolean',const:true}})}},
  {update:{if:nonempty,call:'switchboard.mcp',with:{name:'fixture_update',arguments:{content:expr('$context.decision.content'),etag:expr('$context.profile.etag')}},output:agentSchema({ok:{type:'boolean',const:true}})}},
  {ack:{if:nonempty,call:'switchboard.mcp',with:{name:'fixture_ack',arguments:{ids:expr('$context.inbox.events | map(.id)')}}}}
]};
async function wait(id:string,state:string){
  for(let i=0;i<60;i++){
    const {job}=await call('get_multi_step_job',{id});
    if(job?.state===state)return job;
    if(job&&['completed','failed','cancelled'].includes(job.state))throw Error('Unexpected Multi-step Job state '+job.state);
    await sleep(500);
  }
  throw Error('Multi-step Job did not settle');
}
const post=(path:string,token:string,data:object={})=>fetch('http://127.0.0.1:8776'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)});
try{
  assert.equal((await post('/multi-step-worker/claim',legacyToken)).status,401);
  assert.equal((await post('/worker/claim',workerToken)).status,401);
  assert.equal((await post('/mcp',workerToken)).status,401);
  assert.deepEqual(await call('validate_definition',{definition}),{valid:true});
  await assert.rejects(call('create_multi_step_job',{definition:{document:{},do:[]}}));
  await assert.rejects(call('upsert_multi_step_task',{key:'invalid',cron:'0 0 1 1 *',definition:{document:{},do:[]}}));
  await call('upsert_multi_step_task',{key:'fixture-schedule',cron:'0 0 1 1 *',definition,input:{empty:true,fail:false}});
  assert.equal((await call('get_multi_step_task',{key:'fixture-schedule'})).task.key,'fixture-schedule');
  assert.equal((await call('get_task',{key:'fixture-schedule'})).task,null);
  await call('delete_multi_step_task',{key:'fixture-schedule'});
  disable(multiStepGate);
  const old=await call('create_job',{data:{marker:'old-queue-only'}});
  const fresh=await call('create_multi_step_job',{definition,input:{empty:false,fail:false}});
  const oldClaim=(await call('claim_job')).job;
  assert.equal(oldClaim.id,old.id);
  await call('complete_job',{id:old.id,retry_count:oldClaim.retry_count});
  assert((await call('get_job',{id:fresh.id})).job==null);
  assert.equal((await call('get_multi_step_job',{id:old.id})).job,null);
  assert.equal((await call('get_multi_step_job',{id:fresh.id})).job.state,'created');
  enable(multiStepGate);
  await wait(fresh.id,'completed');
  assert.equal(readCount,1);assert.equal(ackCount,1);
  const empty=await call('create_multi_step_job',{definition,input:{empty:true,fail:false}});
  await wait(empty.id,'completed');assert.equal(readCount,2);assert.equal(ackCount,1);
  const failed=await call('create_multi_step_job',{definition,input:{empty:false,fail:true}});
  await wait(failed.id,'failed');assert.equal(readCount,3);assert.equal(ackCount,1);
  console.log('PASS Multi-step separate queues, validation, private MCP, conditional skip, failure without ACK');
  assert.deepEqual(await call('validate_definition',{definition:feedback}),{valid:true});
  async function submit(input:object,state:string){
    const {id}=await call('create_multi_step_job',{definition:feedback,input});
    return await wait(id,state);
  }
  const emptyFeedback=await submit({empty:true,fail_agent:false},'completed');
  assert.equal(profileCount,0);assert.equal(updateCount,0);assert.equal(ackCount,1);
  assert.deepEqual(emptyFeedback.output.usage,{});
  const success=await submit({empty:false,fail_agent:false},'completed');
  assert.deepEqual(success.output.usage,{input_tokens:20,cached_input_tokens:10,output_tokens:4});
  assert.equal(profileCount,1);assert.equal(updateCount,1);assert.equal(ackCount,2);
  await submit({empty:false,fail_agent:true},'failed');
  assert.equal(updateCount,1);assert.equal(ackCount,2);
  rejectUpdate=true;
  await submit({empty:false,fail_agent:false},'failed');
  assert.equal(updateCount,1);assert.equal(ackCount,2);
  console.log('PASS Multi-step two fresh agent calls, usage, empty Inbox, failed agent/update without ACK');
  const task=JSON.parse(readFileSync(new URL('./chollometro-hot.json',import.meta.url),'utf8'));
  assert.deepEqual(await call('validate_definition',{definition:task.definition}),{valid:true});
  // Admit the actual schedule contract, without allowing it to fire.
  await call('upsert_multi_step_task',{...task,cron:'0 0 1 1 *'});
  await call('delete_multi_step_task',{key:task.key});
  async function shopping(mode:string,state:string,expected:string[]){
    scenario=mode;shoppingCalls=[];shoppingJobId=undefined;
    const {id}=await call('create_multi_step_job',{definition:task.definition,retry_limit:0});
    const result=await wait(id,state);
    assert.deepEqual(shoppingCalls,expected,mode);
    assert.equal(shoppingJobId,id.replaceAll('-',''));
    return result;
  }
  const emptyShopping=await shopping('empty','completed',['rss']);
  assert.deepEqual(emptyShopping.output.usage,{});
  assert.deepEqual(emptyShopping.output.output,{count:0,candidate_count:0,selected_count:0,message_ids:[],batch_id:null,acknowledged:false,has_more:false,report:null});
  const emptyAck=await shopping('empty-ack','completed',['rss','ack']);
  assert.equal(emptyAck.output.output.acknowledged,true);assert.deepEqual(emptyAck.output.usage,{});
  const successShopping=await shopping('success','completed',['rss','profile','delivery','ack']);
  assert.deepEqual(successShopping.output.output,{count:1,candidate_count:1,selected_count:0,message_ids:['42'],batch_id:batchId,acknowledged:true,has_more:true,report:'<b>Fixture</b> · ❌ не варто'});
  assert.deepEqual(successShopping.output.usage,{input_tokens:10,cached_input_tokens:5,output_tokens:2});
  await shopping('rss-error','failed',['rss']);
  await shopping('profile-error','failed',['rss','profile']);
  await shopping('agent-error','failed',['rss','profile']);
  await shopping('agent-invalid-count','failed',['rss','profile']);
  for(const mode of ['delivery-unknown','delivery-partial','delivery-failed','delivery-no-id'])
    await shopping(mode,'failed',['rss','profile','delivery']);
  await shopping('ack-failed','failed',['rss','profile','delivery','ack']);
  console.log('PASS actual Chollometro Task Definition: one agent, zero recommendations delivered, empty/ACK paths, source/profile/analysis/delivery failures, correlation');
}finally{
  enable(multiStepGate);
  await c.close();
  await new Promise<void>(resolve=>listener.close(()=>resolve()));
}
