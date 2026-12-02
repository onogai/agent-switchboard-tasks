// Test-only: proxy the real authenticated REST calls from the real Executor.
// Never log headers, tokens, payloads, SQL or response bodies.
import http from 'node:http';
import {requiredEnv} from '../contracts.js';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const upstream=requiredEnv('WORKER_URL');
const target=requiredEnv('TEST_DROP_TOOL');
if(!['claim_job','complete_job','fail_job'].includes(target))throw Error('Invalid fault mode');
const mode=requiredEnv('TEST_DROP_MODE');
if(!['before','after','hold'].includes(mode))throw Error('Invalid drop mode');
let dropped=false;
const proxy=http.createServer(async(req,res)=>{
  try{
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk));
    const body=Buffer.concat(chunks);
    const headers:Record<string,string>={};
    for(const [k,v] of Object.entries(req.headers)){if(v!==undefined)headers[k]=Array.isArray(v)?v.join(', '):v;}
    delete headers.host;delete headers.connection;delete headers['transfer-encoding'];delete headers['content-length'];
    if(req.url==='/health')writeFileSync('/tmp/health-request','unexpected',{mode:0o600});
    const matches=!dropped&&req.url==='/'+target.replace('_job','');
    if(matches&&mode==='before'){
      dropped=true;writeFileSync('/tmp/dropped-ack',target,{mode:0o600});res.destroy();return;
    }
    const upstreamResponse=await fetch(req.url==='/health'?new URL('/health',upstream):upstream+(req.url??''),{method:req.method,headers,body:req.method==='POST'?body:undefined,signal:AbortSignal.timeout(15000)});
    const data=Buffer.from(await upstreamResponse.arrayBuffer());
    // Drop only a successful tool result. This is a real committed DB outcome,
    // not a fake RPC reply or artificial pg-boss result.
    if(matches&&mode==='after'&&upstreamResponse.ok&&(target!=='claim_job'||JSON.parse(data.toString()).job)){
      dropped=true;
      writeFileSync('/tmp/dropped-ack',target,{mode:0o600});
      res.destroy();
      return;
    }
    if(matches&&mode==='hold'&&target==='claim_job'&&upstreamResponse.ok&&JSON.parse(data.toString()).job){
      dropped=true;
      writeFileSync('/tmp/held-claim','claim',{mode:0o600});
      await sleep(3500);
    }
    const replyHeaders=Object.fromEntries(upstreamResponse.headers);
    for(const k of ['content-encoding','transfer-encoding','content-length','connection'])delete replyHeaders[k];
    res.writeHead(upstreamResponse.status,replyHeaders);res.end(data);
  }catch{if(!res.headersSent)res.writeHead(502);res.end();}
});
await new Promise<void>(resolve=>proxy.listen(18779,'127.0.0.1',resolve));
const child=spawn('/app/worker-entry.sh',[],{stdio:'inherit',env:{...process.env,WORKER_URL:'http://127.0.0.1:18779'}});
process.on('SIGTERM',()=>child.kill('SIGTERM'));
process.on('SIGINT',()=>child.kill('SIGINT'));
child.on('exit',code=>{proxy.close();process.exit(code??1);});
