import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
assert(process.argv.includes('--fresh-queue'),'Run only against a fresh isolated installation');
const token=readFileSync(process.env.MCP_TOKEN_FILE,'utf8').trim();
const endpoint='http://127.0.0.1:8776/mcp';
assert.equal((await fetch(endpoint,{method:'POST'})).status,401);
const c=new Client({name:'tasks2-smoke',version:'0.1.0'});
const t=new StreamableHTTPClientTransport(new URL(endpoint),{requestInit:{headers:{Authorization:'Bearer '+token}}});
const key='smoke-'+randomUUID();
async function call(name,args={}){const r=await c.callTool({name,arguments:args});if(r.isError)throw Error(JSON.stringify(r.content));return JSON.parse(r.content[0].text);}
await c.connect(t);
try{
  assert((await c.listTools()).tools.some(x=>x.name==='pgboss_claim'));
  assert.equal((await call('pgboss_list_schedules')).schedules.length,0);
  const preview=await call('pgboss_preview_schedule',{cron:'* * * * *',timezone:'UTC'});
  assert(preview.occurrences.length>0);
  await call('pgboss_schedule',{key,cron:'* * * * *',timezone:'UTC',data:{smoke:key},retry_limit:0});
  let task;
  for(let i=0;i<105;i++){const r=await call('pgboss_claim');if(r.task){task=r.task;break;}await new Promise(r=>setTimeout(r,1000));}
  assert(task,'No scheduled job claimed');
  assert.equal(task.data.smoke,key);
  await call('pgboss_unschedule',{key});
  const a={id:task.id,retry_count:task.retry_count};
  await assert.rejects(()=>call('pgboss_complete',{...a,retry_count:a.retry_count+1}));
  await call('pgboss_heartbeat',a);
  await call('pgboss_complete',{...a,result:{smoke:'ok'}});
  assert.equal((await call('pgboss_get_job',{id:task.id})).job.state,'completed');
  await assert.rejects(()=>call('pgboss_complete',a));
  // Drain an extra occurrence, if one was generated while the first was processed.
  for(let i=0;i<3;i++){
    const {task:extra}=await call('pgboss_claim');
    if(!extra)break;
    assert.equal(extra.data.smoke,key);
    await call('pgboss_complete',{id:extra.id,retry_count:extra.retry_count});
  }
  const sent=await call('pgboss_send',{data:{smoke:key},retry_limit:1});
  const first=(await call('pgboss_claim')).task;
  assert.equal(first.id,sent.id);
  await call('pgboss_fail',{id:first.id,retry_count:first.retry_count,error:'intentional retry'});
  let second;
  for(let i=0;i<10;i++){second=(await call('pgboss_claim')).task;if(second)break;await new Promise(r=>setTimeout(r,1000));}
  assert.equal(second.id,first.id);
  assert.equal(second.retry_count,first.retry_count+1);
  await assert.rejects(()=>call('pgboss_heartbeat',{id:first.id,retry_count:first.retry_count}));
  await assert.rejects(()=>call('pgboss_complete',{id:first.id,retry_count:first.retry_count}));
  await call('pgboss_complete',{id:second.id,retry_count:second.retry_count});
  console.log('PASS: auth, schedule, claim, heartbeat, completion, retry, stale attempt rejection');
}finally{try{await call('pgboss_unschedule',{key});}finally{await c.close();}}
