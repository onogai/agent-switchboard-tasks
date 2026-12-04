import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {credentials,usageRequest,workerIdentity,type WorkerKind} from './usage-client.js';
type Endpoint='account'|'threads'|'history';
type Thread={thread_id:string;created_at:string};
const paths={account:'/usage',threads:'/usage/thread_usage/query_v2',history:'/usage/plan_limit_history?days=7'};
function seconds(name:string,fallback:number){
  const n=Number(process.env[name]);return Number.isSafeInteger(n)&&n>=1&&n<=2592000?n:fallback;
}
export async function collectUsage(kind:WorkerKind,home:string,endpoint:Endpoint,signal:AbortSignal,delay=21600,horizon=172800){
    const auth=await credentials(home);if(!auth)return;
    const scope={worker_id:workerIdentity(kind),provider:'openai',account_id:auth.account_id};
    async function observe(request:Record<string,unknown>){
      signal.throwIfAborted();
      const r=await fetch('https://chatgpt.com/backend-api/wham'+paths[endpoint],{
        method:endpoint==='threads'?'POST':'GET',redirect:'error',
        headers:{Authorization:'Bearer '+auth!.access_token,'ChatGPT-Account-Id':auth!.account_id,'Content-Type':'application/json'},
        ...(endpoint==='threads'?{body:JSON.stringify(request)}:{}),
        signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])
      });
      const fetched_at=new Date().toISOString();
      let response:unknown;
      try{response=await r.json();}catch{throw Error('Non-JSON provider response');}
      const observation={...scope,observation_id:randomUUID(),endpoint,request,fetched_at,http_status:r.status,response};
      try{await usageRequest(kind,'observation',observation,signal);}
      catch{await sleep(1000,undefined,{signal});await usageRequest(kind,'observation',observation,signal);}
      return r.ok;
    }
    if(endpoint!=='threads'){await observe(endpoint==='history'?{days:7}:{});return;}
    const result=await usageRequest(kind,'sessions',{...scope,delay_seconds:delay,horizon_seconds:horizon},signal);
    if(!Array.isArray(result?.threads))throw Error('Invalid session list');
    const threads:Thread[]=result.threads;
    for(let i=0;i<threads.length;i+=20){
      if(!await observe({threads:threads.slice(i,i+20).map(t=>({thread_id:t.thread_id,created_at:t.created_at,descendant_thread_ids:[]}))}))break;
      if(i+20<threads.length)await sleep(1000,undefined,{signal});
    }
  }
export function startUsageCollector(kind:WorkerKind,home:string){
  const abort=new AbortController(),signal=abort.signal;
  const intervals={account:seconds('USAGE_ACCOUNT_SECONDS',900),threads:seconds('USAGE_THREADS_SECONDS',3600),history:seconds('USAGE_HISTORY_SECONDS',86400)};
  const due={account:0,threads:0,history:0};
  const delay=seconds('USAGE_THREAD_DELAY_SECONDS',21600),horizon=seconds('USAGE_THREAD_HORIZON_SECONDS',172800);
  const done=(async()=>{
    while(!signal.aborted){
      for(const endpoint of ['account','threads','history'] as const){
        if(signal.aborted)break;
        if(Date.now()<due[endpoint])continue;
        try{await collectUsage(kind,home,endpoint,signal,delay,horizon);}catch{if(!signal.aborted)console.error('Usage collection unconfirmed:',endpoint);}
        due[endpoint]=Date.now()+intervals[endpoint]*1000;
      }
      try{await sleep(1000,undefined,{signal});}catch{return;}
    }
  })();
  return async()=>{abort.abort();await done;};
}
