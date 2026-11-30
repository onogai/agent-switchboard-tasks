import {requiredEnv,mcpText,parseResponse,readinessSchema,type Payload} from './contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const token=readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim();
const client=new Client({name:'gate-smoke',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}));
try{
  {
    const r=await client.callTool({name:'claim_job',arguments:{}});
    assert(r.isError);assert.match(mcpText(r).text,/operator approval required/);
  }
  console.log('PASS queue gate');
}finally{await client.close();}
