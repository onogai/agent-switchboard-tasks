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
let readCount=0,ackCount=0;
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
  assert.equal((await call('get_job',{id:fresh.id})).job,null);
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
}finally{
  enable(multiStepGate);
  await c.close();
  await new Promise<void>(resolve=>listener.close(()=>resolve()));
}
