import {requiredEnv,parseResponse,runnerResultSchema,type ClaimedJob,type Payload,type RunnerRequest,type RunnerResult} from './contracts.js';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {executorGate,enabled,disable} from './runtime-gate.js';
export interface Runner {
  ready():Promise<{ready:boolean,reason?:string}>;
  run(request:RunnerRequest & {signal:AbortSignal}):Promise<RunnerResult>;
}
export async function runExecutor(runner:Runner){
  disable(executorGate);
  const token=readFileSync(requiredEnv('WORKER_TOKEN_FILE'),'utf8').trim();
  const base=requiredEnv('WORKER_URL');
  type WorkerOperation='claim_job'|'heartbeat_job'|'complete_job'|'fail_job';
  let stopping=false,current:AbortController|null=null;
  function fence(){disable(executorGate);console.error('Executor paused: outcome uncertain; reconcile and explicitly enable executor');}
  const stop=()=>{stopping=true;current?.abort();};
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
  async function call<N extends WorkerOperation>(name:N,args:Payload={}){
    const r=await fetch(base+'/'+name.replace('_job',''),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(3000)});
    const body=await r.text();
    if(!r.ok){
      if(name==='claim_job'&&r.status===409&&JSON.parse(body).error==='Queue execution disabled; operator approval required')return parseResponse(name,'{"job":null}');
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
      const result=runnerResultSchema.parse(await runner.run({job,deadline,signal:abort.signal}));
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
    console.log('Worker ready; execution disabled until operator approval');
    while(!stopping){
      if(enabled(executorGate)&&await ready()&&!stopping&&enabled(executorGate)){
        try{
          const {job}=await call('claim_job');
          if(job){console.log('Claimed',job.id,job.retry_count);if(!stopping)await execute(job);continue;}
        }catch(e){fence();console.error('Claim not confirmed');}
      }
      if(!stopping)await sleep(2000);
    }
  }finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);}
}
