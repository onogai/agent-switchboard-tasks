import {requiredEnv,mcpText,parseResponse,type Payload,type ToolName} from './contracts.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
assert(process.argv.includes('--fresh-queue'),'Run only against a fresh isolated installation');
const token=readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim();
const endpoint='http://127.0.0.1:8776/mcp';
assert.equal((await fetch(endpoint,{method:'POST'})).status,401);
const c=new Client({name:'tasks-smoke',version:'0.1.0'});
const t=new StreamableHTTPClientTransport(new URL(endpoint),{requestInit:{headers:{Authorization:'Bearer '+token}}});
const key='smoke-'+randomUUID();
async function call<N extends ToolName>(name:N,args:Payload={}){const r=await c.callTool({name,arguments:args});if(r.isError)throw Error(JSON.stringify(r.content));return parseResponse(name,mcpText(r).text);}
await c.connect(t);
try{
  assert.deepEqual((await c.listTools()).tools,JSON.parse(readFileSync(new URL('./tests/mcp-catalog.json',import.meta.url),'utf8')));
  console.log('PASS exact approved JavaScript MCP catalog');
  assert.equal((await call('list_tasks')).tasks.length,0);
  const preview=await call('preview_task',{cron:'* * * * *',timezone:'UTC'});
  assert(preview.occurrences.length>0);
  await call('upsert_task',{key,cron:'* * * * *',timezone:'UTC',data:{smoke:key},retry_limit:0});
  let task;
  for(let i=0;i<105;i++){const r=await call('claim_job');if(r.job){task=r.job;break;}await new Promise(r=>setTimeout(r,1000));}
  assert(task,'No scheduled job claimed');
  assert.equal(task.data.smoke,key);
  assert.equal(task.data.task_id,key);
  assert.equal((await call('get_task',{key})).task?.key,key);
  await call('delete_task',{key});
  const a={id:task.id,retry_count:task.retry_count};
  await assert.rejects(()=>call('complete_job',{...a,retry_count:a.retry_count+1}));
  await call('heartbeat_job',a);
  await call('complete_job',{...a,result:{smoke:'ok'}});
  assert.equal((await call('get_job',{id:task.id})).job?.state,'completed');
  await assert.rejects(()=>call('complete_job',a));
  // Drain an extra occurrence, if one was generated while the first was processed.
  for(let i=0;i<3;i++){
    const {job:extra}=await call('claim_job');
    if(!extra)break;
    assert.equal(extra.data.smoke,key);
    await call('complete_job',{id:extra.id,retry_count:extra.retry_count});
  }
  const sent=await call('create_job',{data:{smoke:key},retry_limit:1});
  const first=(await call('claim_job')).job;
  assert(first);
  assert.equal(first.id,sent.id);
  await call('fail_job',{id:first.id,retry_count:first.retry_count,error:'intentional retry'});
  let second;
  for(let i=0;i<10;i++){second=(await call('claim_job')).job;if(second)break;await new Promise(r=>setTimeout(r,1000));}
  assert(second);
  assert.equal(second.id,first.id);
  assert.equal(second.retry_count,first.retry_count+1);
  await assert.rejects(()=>call('heartbeat_job',{id:first.id,retry_count:first.retry_count}));
  await assert.rejects(()=>call('complete_job',{id:first.id,retry_count:first.retry_count}));
  await assert.rejects(()=>call('fail_job',{id:first.id,retry_count:first.retry_count,error:'stale'}));
  await call('complete_job',{id:second.id,retry_count:second.retry_count});
  console.log('PASS: auth, schedule, claim, heartbeat, completion, retry, stale attempt rejection');
}finally{try{await call('delete_task',{key});}finally{await c.close();}}
