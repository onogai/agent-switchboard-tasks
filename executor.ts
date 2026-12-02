import {requiredEnv,parseResponse,runnerResultSchema,type ClaimedJob,type Payload,type RunnerRequest,type RunnerResult} from './contracts.js';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {workerBlock,claimBlockedPrefix} from './runtime-gate.js';
export interface Runner {
  ready():Promise<{ready:boolean,reason?:string}>;
  // Resolution guarantees local execution has terminated. A rejection is
  // conservatively fatal to this process; Docker owns process recovery.
  run(request:RunnerRequest & {signal:AbortSignal}):Promise<RunnerResult>;
}
const requestTimeout=5000;
const pollDelay=2000;
type WorkerOperation='claim_job'|'heartbeat_job'|'complete_job'|'fail_job';
class RequestError extends Error {}
function report(operation:WorkerOperation,error:unknown){
  // Never print a response body, arbitrary exception, URL or payload.
  const reason=error instanceof RequestError?error.message:
    error instanceof Error&&error.name==='TimeoutError'?'timeout':'transport or response error';
  console.error('Executor '+operation+' not confirmed: '+reason);
}
export async function runExecutor(runner:Runner){
  const token=readFileSync(requiredEnv('WORKER_TOKEN_FILE'),'utf8').trim();
  const base=requiredEnv('WORKER_URL');
  let stopping=false,current:AbortController|null=null;
  const stop=()=>{stopping=true;current?.abort();};
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  async function call<N extends WorkerOperation>(name:N,args:Payload={}){
    const r=await fetch(base+'/'+name.replace('_job',''),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(requestTimeout)});
    const body=await r.text();
    if(!r.ok){
      if(name==='claim_job'&&r.status===409&&String(JSON.parse(body).error).startsWith(claimBlockedPrefix))return parseResponse(name,'{"job":null}');
      throw new RequestError('HTTP '+r.status);
    }
    return parseResponse(name,body);
  }
  let lastReadiness:string|null=null;
  async function ready(){
    try{
      const state=await runner.ready();
      const label=state.ready?'ready':(['codex_login_unavailable','switchboard_mcp_oauth_unavailable'].includes(state.reason??'')?state.reason!:'not_ready');
      if(label!==lastReadiness){console.log('Runner readiness:',label);lastReadiness=label;}
      return state.ready;
    }catch{
      if(lastReadiness!=='not_ready')console.error('Runner readiness: not_ready');
      lastReadiness='not_ready';return false;
    }
  }
  // Returns true only for confirmed settlement (immediately poll again).
  async function execute(job:ClaimedJob):Promise<boolean>{
    const attempt={id:job.id,retry_count:job.retry_count};
    const expires=Date.parse(job.started_on)+job.expire_in_seconds*1000;
    const deadline=Math.min(Date.now()+3590000,expires-requestTimeout);
    if(!Number.isFinite(deadline)||deadline<=Date.now()){
      console.error('Executor: claimed Job has insufficient remaining lease; left to pg-boss');
      return false;
    }
    const abort=new AbortController();current=abort;
    const interval=Math.max(1000,Math.min(30000,Math.floor((job.heartbeat_seconds??0)*1000/3)));
    let heartbeatLost=false,done=false;
    const hbStop=new AbortController();
    const heartbeat=(async()=>{
      while(!done){
        try{await sleep(interval,undefined,{signal:hbStop.signal});}catch{return;}
        if(done)return;
        try{await call('heartbeat_job',attempt);}
        catch(error){heartbeatLost=true;report('heartbeat_job',error);abort.abort();return;}
      }
    })();
    try{
      let raw:RunnerResult;
      try{raw=await runner.run({job,deadline,signal:abort.signal});}
      catch{
        abort.abort();
        // No subsequent invocation in this process if Runner termination
        // cannot be established. Container teardown kills remaining children.
        throw new Error('Runner termination not confirmed; restart Worker');
      }
      done=true;hbStop.abort();await heartbeat;
      if(heartbeatLost||stopping||Date.now()>=expires)return false;
      let result:RunnerResult;
      try{result=runnerResultSchema.parse(raw);}
      catch{console.error('Executor: invalid Runner result; leave attempt to pg-boss');return false;}
      const operation=result.status==='succeeded'?'complete_job':'fail_job';
      try{
        if(operation==='complete_job')await call(operation,{...attempt,result});
        else await call(operation,{...attempt,error:JSON.stringify(result)});
      }catch(error){report(operation,error);return false;}
      console.log('Settled',job.id,job.retry_count,result.status);
      return true;
    }finally{done=true;hbStop.abort();await heartbeat;current=null;}
  }
  try{
    console.log('Worker ready; automatic execution unless paused or Core fenced');
    let lastBlock:string|null=null;
    while(!stopping){
      const block=workerBlock();
      if(block!==lastBlock){console.log('Worker execution:',block||'enabled');lastBlock=block;}
      if(!block&&await ready()&&!stopping&&!workerBlock()){
        let job:ClaimedJob|null=null;
        try{job=(await call('claim_job')).job;}
        catch(error){report('claim_job',error);}
        if(job&&!stopping){
          console.log('Claimed',job.id,job.retry_count);
          if(await execute(job))continue;
        }
      }
      if(!stopping)await sleep(pollDelay);
    }
  }finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);}
}
