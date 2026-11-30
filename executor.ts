import {requiredEnv,mcpText,parseResponse,readinessSchema,runnerResultSchema,type ClaimedJob,type Payload,type ToolName} from './contracts.js';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { setTimeout as sleep } from 'node:timers/promises';
import {executorGate,enabled,disable} from './runtime-gate.js';
// Clear authorization before connecting or polling, including after a crash.
disable(executorGate);
const mcpToken=readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim();
const runnerToken=readFileSync(requiredEnv('RUNNER_TOKEN_FILE'),'utf8').trim();
const runnerURL=requiredEnv('RUNNER_URL');
const client=new Client({name:'tasks-executor',version:'0.1.0'});
const transport=new StreamableHTTPClientTransport(new URL(requiredEnv('MCP_URL')),{requestInit:{headers:{Authorization:'Bearer '+mcpToken}}});
let stopping=false,current:AbortController|null=null;
function fence(){disable(executorGate);console.error('Executor paused: outcome uncertain; reconcile and explicitly enable executor');}
const stop=()=>{stopping=true;current?.abort();};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
async function call<N extends ToolName>(name:N,args:Payload={}){
  const r=await client.callTool({name,arguments:args},undefined,{timeout:3000});
  const message=mcpText(r);
  if(message.isError){
    // A positive, explicit refusal to claim is not an ambiguous outcome.
    if(name==='claim_job'&&message.text==='Queue execution disabled; operator approval required')return parseResponse(name,'{"job":null}');
    throw Error('Queue rejected '+name);
  }
  return parseResponse(name,message.text);
}
let lastReadiness:string|null=null;
async function ready(){
  let state;
  try{
    const r=await fetch(runnerURL+'/ready',{headers:{Authorization:'Bearer '+runnerToken},signal:AbortSignal.timeout(7000)});
    state=r.ok?readinessSchema.parse(await r.json()):{ready:false,reason:'http_'+r.status};
  }catch{state={ready:false,reason:'runner_unreachable'};}
  const label=state.ready?'ready':(state.reason||'not_ready');
  if(label!==lastReadiness){console.log('Runner readiness:',label);lastReadiness=label;}
  return state.ready===true;
}
async function execute(job:ClaimedJob){
  const attempt={id:job.id,retry_count:job.retry_count};
  const abort=new AbortController();current=abort;
  const expires=Date.parse(job.started_on)+job.expire_in_seconds*1000;
  // Leave time to return the result before the absolute lease expiry.
  const deadline=Math.min(Date.now()+3590000,expires-3000);
  const interval=Math.max(1000,Math.min(30000,Math.floor((job.heartbeat_seconds??0)*1000/3)));
  let heartbeatLost=false,done=false;
  const hbStop=new AbortController();
  const heartbeat=(async()=>{
    while(!done){
      try{await sleep(interval,undefined,{signal:hbStop.signal});}catch{return;}
      if(done)return;
      try{await call('heartbeat_job',attempt);}
      catch(e){heartbeatLost=true;fence();abort.abort();console.error('Heartbeat not confirmed',job.id);return;}
    }
  })();
  try{
    if(!Number.isFinite(deadline)||deadline<=Date.now())throw Error('Job deadline already elapsed');
    const res=await fetch(runnerURL+'/run',{method:'POST',headers:{Authorization:'Bearer '+runnerToken,'Content-Type':'application/json'},body:JSON.stringify({job,deadline}),signal:AbortSignal.any([abort.signal,AbortSignal.timeout(Math.max(1,deadline-Date.now()+4000))])});
    if(!res.ok)throw Error('Runner state uncertain: HTTP '+res.status);
    const result=runnerResultSchema.parse(await res.json());
    if(!['succeeded','failed'].includes(result.status)||typeof result.summary!=='string')throw Error('Invalid runner response');
    if(heartbeatLost||stopping)return;
    if(result.status==='succeeded')await call('complete_job',{...attempt,result});
    else await call('fail_job',{...attempt,error:JSON.stringify(result)});
    console.log('Settled',job.id,job.retry_count,result.status);
  }catch(e){
    // A disconnected or lost response is ambiguous. Never retry the runtime
    // or report failure from this path; allow pg-boss to recover the lease.
    fence();
    console.error('Attempt not confirmed; left for queue recovery',job.id);
  }finally{done=true;hbStop.abort();await heartbeat;current=null;}
}
try{
  await client.connect(transport,{timeout:10000});
  console.log('Executor connected; execution disabled until operator approval');
  while(!stopping){
    if(enabled(executorGate)&&await ready()&&!stopping&&enabled(executorGate)){
      try{
        const {job}=await call('claim_job');
        if(job){console.log('Claimed',job.id,job.retry_count);if(!stopping)await execute(job);continue;}
      }catch(e){fence();console.error('Claim not confirmed');}
    }
    if(!stopping)await sleep(2000);
  }
}finally{await client.close();}
