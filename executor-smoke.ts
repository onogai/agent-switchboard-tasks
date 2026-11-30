import {requiredEnv,mcpText,parseResponse,type Payload,runnerResultSchema,type ToolName} from './contracts.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c=new Client({name:'executor-test',version:'0.1.0'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
async function call<N extends ToolName>(name:N,args:Payload={}){const r=await c.callTool({name,arguments:args});if(r.isError)throw Error(JSON.stringify(r.content));return parseResponse(name,mcpText(r).text);}
try{
  let firstId='';
  for(const suffix of ['first invocation','second invocation']){
    const {id}=await call('create_job',{data:{task_id:'synthetic-executor-test',instructions:'synthetic executor test '+suffix,enabled_tools:['telegram_send','codex_apps.google_calendar.'+(suffix==='first invocation'?'search_events':'list_calendars')]},retry_limit:0,heartbeat_seconds:15,expire_in_seconds:90});
    let job;
    for(let i=0;i<45;i++){job=(await call('get_job',{id})).job;if(job&&['completed','failed'].includes(job.state))break;await sleep(1000);}
    assert(job);
    assert.equal(job.state,'completed',JSON.stringify(job));
    const listed=(await call('list_jobs',{task_id:'synthetic-executor-test',state:'completed'})).jobs.find(j=>j.id===id);
    assert(listed);
    const output=runnerResultSchema.parse((await call('get_job',{id:listed.id})).job?.output);
    assert.equal(output.summary,'synthetic success');
    assert.equal(output.usage?.cached_input_tokens,5);
    assert.equal(output.session_id,'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    const events=await call('get_job_artifact',{job_id:id,artifact:'events',limit:1});
    assert.match(events.text,/thread.started/);assert.equal(events.attempt,0);assert.equal(events.next_offset,1);
    assert.match((await call('get_job_artifact',{job_id:id,artifact:'events',offset:events.next_offset})).text,/turn.completed/);
    assert.equal((await call('get_job_artifact',{job_id:id,artifact:'stderr'})).text,'');
    assert.match((await call('get_job_artifact',{job_id:id,artifact:'final'})).text,/synthetic success/);
    assert.equal(JSON.parse((await call('get_job_artifact',{job_id:id,artifact:'metadata'})).text).session_id,output.session_id);
    const session=await call('get_job_artifact',{job_id:id,artifact:'session'});
    assert.match(session.text,new RegExp(suffix));
    if(firstId)assert.equal((await call('get_job_artifact',{job_id:firstId,artifact:'session'})).text,session.text);
    else firstId=id;
    console.log('PASS',suffix,job.id,output.artifact_ref);
  }
  const {id}=await call('create_job',{data:{instructions:''},retry_limit:1,heartbeat_seconds:15,expire_in_seconds:90});
  let failed;
  for(let i=0;i<60;i++){failed=(await call('get_job',{id})).job;if(failed?.state==='failed')break;await sleep(1000);}
  assert(failed);
  assert.equal(failed.state,'failed',JSON.stringify(failed));
  assert.equal(failed.retryCount,1);
  assert(typeof failed.output?.error==='string');
  assert.match(failed.output.error,/Missing data.instructions/);
  const latest=await call('get_job_artifact',{job_id:id,artifact:'metadata'});
  assert.equal(latest.attempt,1);assert.equal(JSON.parse(latest.text).status,'failed');
  assert.equal((await call('get_job_artifact',{job_id:id,artifact:'metadata',attempt:0})).attempt,0);
  await assert.rejects(()=>call('get_job_artifact',{job_id:id,artifact:'final'}),/Artifact missing/);
  console.log('PASS existing Worker artifacts and fresh/resumed native session via MCP');
  console.log('PASS executor failure and retry',id);
}finally{await c.close();}
