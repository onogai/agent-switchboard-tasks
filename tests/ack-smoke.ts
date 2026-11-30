import {requiredEnv,mcpText,parseResponse,type Payload,type ToolName} from '../contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c=new Client({name:'ack-smoke',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
async function call<N extends ToolName>(name:N,args:Payload={}){const r=await c.callTool({name,arguments:args},undefined,{timeout:12000});assert(!r.isError);return parseResponse(name,mcpText(r).text);}
try{
  const [action,tool,id]=process.argv.slice(2);
  const states:Record<string,string>={claim_job:'active',complete_job:'completed',fail_job:'failed',sentinel:'created'};
  if(action==='seed'){
    const data=tool==='fail_job'?{instructions:''}:{instructions:'synthetic executor test '+(tool==='precommit'?'hold before settlement':'ack loss')};
    const job=await call('create_job',{data,retry_limit:0,heartbeat_seconds:tool==='precommit'?120:60,expire_in_seconds:tool==='precommit'?240:180});
    console.log(job.id);
  }else if(action==='check'){
    const job=(await call('get_job',{id})).job;
    assert(job);
    assert.equal(job.state,states[tool]);
    assert.equal(job.retryCount,0);
  }else if(action==='finish'){
    if(tool==='sentinel'){
      const {job}=await call('claim_job');assert(job);assert.equal(job.id,id);
    }
    await call('complete_job',{id,retry_count:0,result:{reconciled:true}});
  }else throw Error('Invalid mode');
}finally{await c.close();}
