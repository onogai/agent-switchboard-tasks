import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setTimeout as sleep } from 'node:timers/promises';
const mcpToken=readFileSync(process.env.MCP_TOKEN_FILE,'utf8').trim();
const runnerToken=readFileSync(process.env.RUNNER_TOKEN_FILE,'utf8').trim();
const runnerURL=process.env.RUNNER_URL;
const client=new Client({name:'tasks2-executor',version:'0.1.0'});
const transport=new StreamableHTTPClientTransport(new URL(process.env.MCP_URL),{requestInit:{headers:{Authorization:'Bearer '+mcpToken}}});
let stopping=false,current=null;
const stop=()=>{stopping=true;current?.abort();};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
async function call(name,args={}){
  const r=await client.callTool({name,arguments:args},undefined,{timeout:3000});
  if(r.isError)throw Error('Queue rejected '+name);
  return JSON.parse(r.content[0].text);
}
async function ready(){
  try{
    const r=await fetch(runnerURL+'/ready',{headers:{Authorization:'Bearer '+runnerToken},signal:AbortSignal.timeout(7000)});
    return r.ok&&(await r.json()).ready===true;
  }catch{return false;}
}
async function execute(job){
  const attempt={id:job.id,retry_count:job.retry_count};
  const abort=new AbortController();current=abort;
  const expires=Date.parse(job.started_on)+job.expire_in_seconds*1000;
  // Leave time to return the result before the absolute lease expiry.
  const deadline=Math.min(Date.now()+3590000,expires-3000);
  const interval=Math.max(1000,Math.min(30000,Math.floor(job.heartbeat_seconds*1000/3)));
  let heartbeatLost=false,done=false;
  const hbStop=new AbortController();
  const heartbeat=(async()=>{
    while(!done){
      try{await sleep(interval,undefined,{signal:hbStop.signal});}catch{return;}
      if(done)return;
      try{await call('pgboss_heartbeat',attempt);}
      catch(e){heartbeatLost=true;abort.abort();console.error('Heartbeat not confirmed',job.id);return;}
    }
  })();
  try{
    if(!Number.isFinite(deadline)||deadline<=Date.now())throw Error('Job deadline already elapsed');
    const res=await fetch(runnerURL+'/run',{method:'POST',headers:{Authorization:'Bearer '+runnerToken,'Content-Type':'application/json'},body:JSON.stringify({job,deadline}),signal:AbortSignal.any([abort.signal,AbortSignal.timeout(Math.max(1,deadline-Date.now()+4000))])});
    if(!res.ok)throw Error('Runner state uncertain: HTTP '+res.status);
    const result=await res.json();
    if(!['succeeded','failed'].includes(result.status)||typeof result.summary!=='string')throw Error('Invalid runner response');
    if(heartbeatLost||stopping)return;
    if(result.status==='succeeded')await call('pgboss_complete',{...attempt,result});
    else await call('pgboss_fail',{...attempt,error:JSON.stringify(result)});
    console.log('Settled',job.id,job.retry_count,result.status);
  }catch(e){
    // A disconnected or lost response is ambiguous. Never retry the runtime
    // or report failure from this path; allow pg-boss to recover the lease.
    console.error('Attempt not confirmed; left for queue recovery',job.id,e.message);
  }finally{done=true;hbStop.abort();await heartbeat;current=null;}
}
try{
  await client.connect(transport,{timeout:10000});
  while(!stopping){
    if(await ready()&&!stopping){
      try{
        const {task}=await call('pgboss_claim');
        if(task){if(!stopping)await execute(task);continue;}
      }catch(e){console.error('Claim failed',e.message);}
    }
    if(!stopping)await sleep(2000);
  }
}finally{await client.close();}
