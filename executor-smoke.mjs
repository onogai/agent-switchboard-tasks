import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c=new Client({name:'executor-test',version:'0.1.0'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(process.env.MCP_TOKEN_FILE,'utf8').trim()}}}));
async function call(name,args={}){const r=await c.callTool({name,arguments:args});if(r.isError)throw Error(JSON.stringify(r.content));return JSON.parse(r.content[0].text);}
try{
  for(const suffix of ['first invocation','second invocation']){
    const {id}=await call('create_job',{data:{task_id:'synthetic-executor-test',instructions:'synthetic executor test '+suffix},retry_limit:0,heartbeat_seconds:15,expire_in_seconds:90});
    let job;
    for(let i=0;i<45;i++){job=(await call('get_job',{id})).job;if(['completed','failed'].includes(job.state))break;await sleep(1000);}
    assert.equal(job.state,'completed',JSON.stringify(job));
    assert.equal(job.output.summary,'synthetic success');
    assert.equal(job.output.usage.cached_input_tokens,5);
    assert.equal(job.output.session_id,'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    console.log('PASS',suffix,job.id,job.output.artifact_ref);
  }
  const {id}=await call('create_job',{data:{instructions:''},retry_limit:1,heartbeat_seconds:15,expire_in_seconds:90});
  let failed;
  for(let i=0;i<60;i++){failed=(await call('get_job',{id})).job;if(failed.state==='failed')break;await sleep(1000);}
  assert.equal(failed.state,'failed',JSON.stringify(failed));
  assert.equal(failed.retryCount,1);
  assert.match(failed.output.error,/Missing data.instructions/);
  console.log('PASS executor failure and retry',id);
}finally{await c.close();}
