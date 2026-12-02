import {requiredEnv,mcpText,parseResponse,type Payload,type ToolName} from '../contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c=new Client({name:'ack-smoke',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
async function call<N extends ToolName>(name:N,args:Payload={}){const r=await c.callTool({name,arguments:args},undefined,{timeout:12000});assert(!r.isError);return parseResponse(name,mcpText(r).text);}
try{
  const [action,tool,id]=process.argv.slice(2);
  const states:Record<string,string>={claim_job:'active',complete_job:'completed',fail_job:'failed',sentinel:'created',retried:'completed'};
  if(action==='seed'){
    const data=tool==='fail_job'?{instructions:''}:{instructions:'synthetic executor test '+(tool==='precommit'?'hold before settlement':tool==='shutdown'?'hold during DB outage':'ack loss')};
    const job=await call('create_job',{data,retry_limit:0,heartbeat_seconds:tool==='precommit'?120:10,expire_in_seconds:tool==='precommit'?45:30});
    console.log(job.id);
  }else if(action==='check'){
    const job=(await call('get_job',{id})).job;
    assert(job);
    assert.equal(job.state,states[tool]);
    assert.equal(job.retryCount,0);
  }else if(action==='wait'){
    for(let i=0;i<150;i++){
      const job=(await call('get_job',{id})).job;
      assert(job);
      if(job.state===states[tool]){
        assert.equal(job.retryCount,tool==='retried'?1:0);
        break;
      }
      assert(!['completed','failed','cancelled'].includes(job.state),'Unexpected terminal state: '+job.state);
      assert(i<149,'Native queue outcome did not arrive: '+tool);
      await sleep(1000);
    }
  }else throw Error('Invalid mode');
}finally{await c.close();}
