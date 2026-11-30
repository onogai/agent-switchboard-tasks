// Test-only: proxy the real authenticated MCP calls from the real Executor.
// Never log headers, tokens, payloads, SQL or response bodies.
import http from 'node:http';
import {z} from 'zod';
import {requiredEnv} from '../contracts.js';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const upstream=requiredEnv('MCP_URL');
const target=requiredEnv('TEST_DROP_TOOL');
if(!['claim_job','complete_job','fail_job'].includes(target))throw Error('Invalid fault mode');
let dropped=false;
const proxy=http.createServer(async(req,res)=>{
  try{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk));
    const body=Buffer.concat(chunks);
    let raw:unknown;try{raw=JSON.parse(body.toString());}catch{}
    const message=z.object({method:z.string().optional(),params:z.object({name:z.string().optional()}).optional()}).safeParse(raw);
    const headers:Record<string,string>={};
    for(const [k,v] of Object.entries(req.headers)){if(v!==undefined)headers[k]=Array.isArray(v)?v.join(', '):v;}
    delete headers.host;delete headers.connection;delete headers['transfer-encoding'];delete headers['content-length'];
    const upstreamResponse=await fetch(upstream,{method:req.method,headers,body:req.method==='POST'?body:undefined,signal:AbortSignal.timeout(15000)});
    const data=Buffer.from(await upstreamResponse.arrayBuffer());
    // Drop only a successful tool result. This is a real committed DB outcome,
    // not a fake RPC reply or artificial pg-boss result.
    if(!dropped&&message.success&&message.data.method==='tools/call'&&message.data.params?.name===target&&upstreamResponse.ok){
      const result=z.object({result:z.object({isError:z.boolean().optional()}).optional()}).parse(JSON.parse(data.toString()));
      if(result.result&&!result.result.isError){
        dropped=true;
        writeFileSync('/tmp/dropped-ack',target,{mode:0o600});
        res.destroy();
        return;
      }
    }
    const replyHeaders=Object.fromEntries(upstreamResponse.headers);
    for(const k of ['content-encoding','transfer-encoding','content-length','connection'])delete replyHeaders[k];
    res.writeHead(upstreamResponse.status,replyHeaders);res.end(data);
  }catch{if(!res.headersSent)res.writeHead(502);res.end();}
});
await new Promise<void>(resolve=>proxy.listen(18779,'127.0.0.1',resolve));
const child=spawn(process.execPath,['executor.js'],{stdio:'inherit',env:{...process.env,MCP_URL:'http://127.0.0.1:18779/mcp'}});
process.on('SIGTERM',()=>child.kill('SIGTERM'));
process.on('SIGINT',()=>child.kill('SIGINT'));
child.on('exit',code=>{proxy.close();process.exit(code??1);});
