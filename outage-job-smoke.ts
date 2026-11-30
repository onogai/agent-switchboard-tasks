import {requiredEnv,mcpText,parseResponse,type Payload,type ToolName} from './contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c=new Client({name:'active-outage-test',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
async function call<N extends ToolName>(name:N,args:Payload={}){const r=await c.callTool({name,arguments:args},undefined,{timeout:10000});assert(!r.isError,mcpText(r).text);return parseResponse(name,mcpText(r).text);}
try{
  if(process.argv[2]==='seed'){
    const {id}=await call('create_job',{data:{instructions:'synthetic executor test hold during DB outage'},retry_limit:1,heartbeat_seconds:10,expire_in_seconds:30});
    console.log(id);
  }else if(process.argv[2]==='recover'){
    const id=process.argv[3];let second;
    for(let i=0;i<150;i++){
      const {job}=await call('claim_job');
      if(job){assert.equal(job.id,id);assert.equal(job.retry_count,1);second=job;break;}
      await sleep(1000);
    }
    assert(second,'Native retry did not become claimable');
    for(const name of ['heartbeat_job','complete_job','fail_job']){
      const arguments_={id,retry_count:0,...(name==='fail_job'?{error:'stale'}:{})};
      assert((await c.callTool({name,arguments:arguments_})).isError,'Stale attempt accepted: '+name);
    }
    await call('complete_job',{id,retry_count:1,result:{test:'reconciled without second runtime invocation'}});
    assert.equal((await call('get_job',{id})).job?.state,'completed');
  }else throw Error('Unknown mode');
}finally{await c.close();}
