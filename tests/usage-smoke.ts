import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PgBoss} from 'pg-boss';
import {databaseConfig} from '../db-config.js';
const secret=(name:string)=>readFileSync(process.env[name]!,'utf8').trim();
const legacy=secret('WORKER_TOKEN_FILE'),multi=secret('MULTI_STEP_WORKER_TOKEN_FILE'),mcp=secret('MCP_TOKEN_FILE');
async function post(prefix:string,path:string,token:string,body:unknown){
  return fetch('http://127.0.0.1:8776/'+prefix+'/usage/'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
}
const scope={worker_id:'usage-fixture',provider:'openai',account_id:'fixture-account'};
const now=new Date(Date.now()-7*3600000).toISOString();
const job=randomUUID(),thread=randomUUID();
const execution={...scope,execution_id:job+'/0',job_id:job,task_id:'fixture-task',attempt:0,step_index:null,step_name:null,session_id:thread,session_created_at:now,started_at:now,finished_at:now,model:null,reasoning_effort:null,usage:{input_tokens:123},status:'succeeded'};
const observation={...scope,observation_id:randomUUID(),endpoint:'threads',request:{threads:[{thread_id:thread,created_at:now,descendant_thread_ids:[]}]},fetched_at:new Date().toISOString(),http_status:200,response:{data_status:'unavailable',groups:[]}};
assert.equal((await post('worker','execution',mcp,execution)).status,401);
assert.equal((await post('multi-step-worker','execution',legacy,execution)).status,401);
assert.equal((await post('worker','execution',legacy,{})).status,400);
for(let i=0;i<2;i++){
  assert.equal((await post('worker','execution',legacy,execution)).status,200);
  assert.equal((await post('worker','observation',legacy,observation)).status,200);
}
const query=async(prefix:string,token:string,s:object)=>{
  const r=await post(prefix,'sessions',token,s);assert.equal(r.status,200);return (await r.json()).threads;
};
assert.deepEqual(await query('worker',legacy,scope),[{thread_id:thread,created_at:now}]);
assert.deepEqual(await query('worker',legacy,{...scope,account_id:'other'}),[]);
assert.deepEqual(await query('worker',legacy,{...scope,worker_id:'other'}),[]);
assert.deepEqual(await query('multi-step-worker',multi,scope),[]);
const resumed={...execution,execution_id:job+'/1',attempt:1,finished_at:new Date().toISOString()};
assert.equal((await post('worker','execution',legacy,resumed)).status,200);
assert.deepEqual(await query('worker',legacy,scope),[{thread_id:thread,created_at:now}]);
const client=new Client({name:'usage-smoke',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+mcp}}}));
try{
  const result=await client.callTool({name:'get_usage_observations',arguments:{endpoint:'threads',worker_id:scope.worker_id,account_id:scope.account_id,limit:1}});
  assert(!result.isError);
  const content=result.content as {type:string;text:string}[];
  const page=JSON.parse(content[0].text);
  assert.deepEqual(page,{observations:[{worker_kind:'legacy',payload:observation}],next_offset:null});
}finally{await client.close();}
const boss=new PgBoss({...databaseConfig(),schedule:false,supervise:false,migrate:false});
await boss.start();
try{
  const db=boss.getDb();
  const e=await db.executeSql('SELECT payload FROM usage_analytics.executions WHERE job_id=$1',[job]);
  assert.equal(e.rows.length,2);assert.deepEqual(e.rows.find(r=>r.payload.execution_id===execution.execution_id)?.payload,execution);assert.deepEqual(e.rows.find(r=>r.payload.execution_id===resumed.execution_id)?.payload,resumed);
  const o=await db.executeSql('SELECT payload FROM usage_analytics.observations WHERE observation_id=$1',[observation.observation_id]);
  assert.equal(o.rows.length,1);assert.deepEqual(o.rows[0].payload,observation);
  const q=await db.executeSql('SELECT id FROM pgboss.job WHERE id=$1',[job]);assert.equal(q.rows.length,0);
}finally{await boss.stop();}
console.log('PASS usage ingestion, idempotency, scope and independent storage');
