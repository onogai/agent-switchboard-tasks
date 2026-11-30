import {requiredEnv,mcpText,parseResponse,readinessSchema,type Payload} from './contracts.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const url='http://127.0.0.1:8776';
const client=new Client({name:'availability-smoke',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL(url+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
async function call(name:string,args:Payload={}){return client.callTool({name,arguments:args},undefined,{timeout:12000});}
try{
  const mode=process.argv[2];
  if(mode==='seed'){
    const r=await call('upsert_task',{key:'outage-persistence',cron:'0 0 1 1 *',data:{marker:'outage'}});
    assert(!r.isError);
  }else if(mode==='down'){
    const health=await fetch(url+'/health',{signal:AbortSignal.timeout(12000)});
    assert.equal(health.status,503);
    const r=await call('list_tasks');assert(r.isError,'DB outage must not look like an empty queue');
  }else if(mode==='recover'){
    let ok=false;
    for(let i=0;i<30;i++){try{ok=(await fetch(url+'/health',{signal:AbortSignal.timeout(5000)})).ok;}catch{}if(ok)break;await sleep(1000);}
    assert(ok,'DB did not recover');
    const r=await call('get_task',{key:'outage-persistence'});assert(!r.isError);
    assert.equal(parseResponse('get_task',mcpText(r).text).task?.key,'outage-persistence');
  }else throw Error('Unknown mode');
}finally{await client.close();}
