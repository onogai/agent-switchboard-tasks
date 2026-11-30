import {requiredEnv,parseResponse,runnerResultSchema,type ClaimedJob,type Payload,type RunnerRequest,type RunnerResult} from './contracts.js';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {workerBlock,recoveryBlock,hasAttempt,beginAttempt,recordAttempt,clearAttempt,markRecovery,claimBlockedPrefix,recoveryCommand} from './runtime-gate.js';
export interface Runner {
  ready():Promise<{ready:boolean,reason?:string}>;
  run(request:RunnerRequest & {signal:AbortSignal}):Promise<RunnerResult>;
}
export async function runExecutor(runner:Runner){
  if(hasAttempt())markRecovery(recoveryBlock()||'Previous local operation was not confirmed; inspect inflight.json');
  const token=readFileSync(requiredEnv('WORKER_TOKEN_FILE'),'utf8').trim();
  const base=requiredEnv('WORKER_URL');
  type WorkerOperation='claim_job'|'heartbeat_job'|'complete_job'|'fail_job';
  let stopping=false,current:AbortController|null=null;
  function fence(reason:string){markRecovery(reason);console.error('Executor paused: outcome uncertain');}
  const stop=()=>{stopping=true;current?.abort();};
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  async function call<N extends WorkerOperation>(name:N,args:Payload={}){
    const r=await fetch(base+'/'+name.replace('_job',''),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(3000)});
    const body=await r.text();
    if(!r.ok){
      if(name==='claim_job'&&r.status===409&&String(JSON.parse(body).error).startsWith(claimBlockedPrefix))return parseResponse(name,'{"job":null}');
      throw Error('Queue rejected '+name);
    }
    return parseResponse(name,body);
  }
  let lastReadiness:string|null=null;
  async function ready(){
    const state=await runner.ready();
    const label=state.ready?'ready':(state.reason||'not_ready');
    if(label!==lastReadiness){console.log('Runner readiness:',label);lastReadiness=label;}
    return state.ready;
  }
  async function queueReady(){
    try{return (await fetch(new URL('/health',base),{signal:AbortSignal.timeout(3000)})).ok;}catch{return false;}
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
        catch(e){heartbeatLost=true;fence('Heartbeat not confirmed for '+job.id);abort.abort();return;}
      }
    })();
    try{
      if(!Number.isFinite(deadline)||deadline<=Date.now())throw Error('Job deadline already elapsed');
      const result=runnerResultSchema.parse(await runner.run({job,deadline,signal:abort.signal}));
      // Stop heartbeats before settlement so a confirmed completion cannot
      // be misclassified as a lost heartbeat for an already completed attempt.
      done=true;hbStop.abort();await heartbeat;
      if(heartbeatLost)return;
      if(stopping){fence('Interrupted execution '+job.id);return;}
      if(result.status==='succeeded')await call('complete_job',{...attempt,result});
      else await call('fail_job',{...attempt,error:JSON.stringify(result)});
      clearAttempt();
      console.log('Settled',job.id,job.retry_count,result.status);
    }catch(e){
      // A disconnected or lost response is ambiguous. Never retry the runtime
      // or report failure from this path; allow pg-boss to recover the lease.
      fence('Attempt not confirmed: '+job.id);
      console.error('Attempt not confirmed; left for queue recovery',job.id);
    }finally{done=true;hbStop.abort();await heartbeat;current=null;}
  }
  try{
    console.log('Worker ready; automatic execution unless paused or recovery-blocked');
    let lastBlock:string|null=null;
    while(!stopping){
      const block=workerBlock();
      if(block!==lastBlock){
        console.log('Worker execution:',block||'enabled');
        if(block&&block!=='Operator pause')console.log('Recovery if required:',recoveryCommand());
        lastBlock=block;
      }
      if(!block&&await ready()&&await queueReady()&&!stopping&&!workerBlock()){
        try{
          // Persist before sending: a lost claim response may have committed.
          beginAttempt();
          const {job}=await call('claim_job');
          if(job){
            recordAttempt(job.id,job.retry_count);
            console.log('Claimed',job.id,job.retry_count);
            if(stopping)fence('Interrupted after claim '+job.id);
            else await execute(job);
            continue;
          }
          clearAttempt();
        }catch(e){fence('Claim or local execution not confirmed');}
      }
      if(!stopping)await sleep(2000);
    }
  }finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);}
}
