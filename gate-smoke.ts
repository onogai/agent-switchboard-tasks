import {requiredEnv,mcpText,parseResponse,readinessSchema,type Payload} from './contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const token=readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim();
const client=new Client({name:'gate-smoke',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}));
try{
  const [mode,id]=process.argv.slice(2);
  if(mode==='claim'){
    const r=await client.callTool({name:'claim_job',arguments:{}});
    assert(!r.isError);assert.equal(parseResponse('claim_job',mcpText(r).text).job?.id,id);
  }else if(mode==='settle'||mode==='fenced-settle'){
    for(const name of ['heartbeat_job','complete_job'] as const){
      const r=await client.callTool({name,arguments:{id,retry_count:0}});
      if(mode==='fenced-settle'){
        assert(r.isError);assert.match(mcpText(r).text,/Queue settlement blocked:/);
      }else assert(!r.isError,mcpText(r).text);
    }
  }else{
    const r=await client.callTool({name:'claim_job',arguments:{}});
    assert(r.isError);assert.match(mcpText(r).text,/Queue claims blocked:/);
    console.log('PASS queue gate');
  }
}finally{await client.close();}
