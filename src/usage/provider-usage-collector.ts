import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {credentials,usageRequest,workerIdentity} from './usage-client.js';
type Endpoint='account'|'threads'|'history';
type Thread={thread_id:string;created_at:string};
const paths={account:'/usage',threads:'/usage/thread_usage/query_v2',history:'/usage/plan_limit_history?days=7'};
function seconds(name:string,fallback:number){
  const n=Number(process.env[name]);return Number.isSafeInteger(n)&&n>=1&&n<=2592000?n:fallback;
}
type Auth=NonNullable<Awaited<ReturnType<typeof credentials>>>;
export async function collectProviderUsage(home:string,endpoint:Endpoint,signal:AbortSignal,delay=21600,horizon=172800){
    const auth=await credentials(home);if(!auth)return;
    return collectScope(auth,endpoint,signal,delay,horizon);
}
async function collectScope(auth:Auth,endpoint:Endpoint,signal:AbortSignal,delay:number,horizon:number){
    let succeeded=false;
    const scope={worker_id:workerIdentity(),provider:'openai',account_id:auth.account_id};
    async function observe(request:Record<string,unknown>){
      signal.throwIfAborted();
      let r:Response;
      try{r=await fetch('https://chatgpt.com/backend-api/wham'+paths[endpoint],{
        method:endpoint==='threads'?'POST':'GET',redirect:'error',
        headers:{Authorization:'Bearer '+auth!.access_token,'ChatGPT-Account-Id':auth!.account_id,'Content-Type':'application/json'},
        ...(endpoint==='threads'?{body:JSON.stringify(request)}:{}),
        signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])
      });}catch(e){if(signal.aborted)throw e;return succeeded?'stop':'retry';}
      const fetched_at=new Date().toISOString();
      let response:unknown;
      try{response=await r.json();}catch{if(!succeeded&&(r.status===401||r.status===403))return 'retry';throw Error('Non-JSON provider response');}
      const observation={...scope,observation_id:randomUUID(),endpoint,request,fetched_at,http_status:r.status,response};
      try{await usageRequest('observation',observation,signal);}
      catch{await sleep(1000,undefined,{signal});await usageRequest('observation',observation,signal);}
      if(r.ok){succeeded=true;return 'ok';}
      return !succeeded&&(r.status===401||r.status===403)?'retry':'stop';
    }
    if(endpoint!=='threads')return observe(endpoint==='history'?{days:7}:{});
    const result=await usageRequest('sessions',{...scope,delay_seconds:delay,horizon_seconds:horizon},signal);
    if(!Array.isArray(result?.threads))throw Error('Invalid session list');
    const threads:Thread[]=result.threads;
    for(let i=0;i<threads.length;i+=20){
      const result=await observe({threads:threads.slice(i,i+20).map(t=>({thread_id:t.thread_id,created_at:t.created_at,descendant_thread_ids:[]}))});
      if(result!=='ok')return result;
      if(i+20<threads.length)await sleep(1000,undefined,{signal});
    }
    return 'ok';
  }
export function startProviderUsageCollector(getHomes:(signal:AbortSignal)=>Promise<string[]>){
  const abort=new AbortController(),signal=abort.signal;
  const intervals={account:seconds('USAGE_ACCOUNT_SECONDS',900),threads:seconds('USAGE_THREADS_SECONDS',3600),history:seconds('USAGE_HISTORY_SECONDS',86400)};
  const due=new Map<string,Record<Endpoint,number>>();
  const cursor=new Map<string,Record<Endpoint,number>>();
  const delay=seconds('USAGE_THREAD_DELAY_SECONDS',21600),horizon=seconds('USAGE_THREAD_HORIZON_SECONDS',172800);
  const done=(async()=>{
    while(!signal.aborted){
      try{
        const scopes=new Map<string,Auth[]>();
        for(const home of (await getHomes(signal)).sort()){
          const auth=await credentials(home);if(!auth)continue;
          const values=scopes.get(auth.account_id)??[];
          values.push(auth);scopes.set(auth.account_id,values);
        }
        for(const id of due.keys())if(!scopes.has(id)){due.delete(id);cursor.delete(id);}
        for(const [id,auths] of scopes){
          const next=due.get(id)??{account:0,threads:0,history:0};due.set(id,next);
          const preferred=cursor.get(id)??{account:0,threads:0,history:0};cursor.set(id,preferred);
          for(const endpoint of ['account','threads','history'] as const){
            if(signal.aborted)break;
            if(Date.now()<next[endpoint])continue;
            const scopeSignal=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
            try{
              for(let i=0;i<Math.min(3,auths.length);i++){
                const index=preferred[endpoint]%auths.length;
                const result=await collectScope(auths[index],endpoint,scopeSignal,delay,horizon);
                if(result!=='retry')break;
                preferred[endpoint]=(index+1)%auths.length;
              }
            }catch{if(!signal.aborted)console.error('Usage collection unconfirmed:',endpoint);}
            next[endpoint]=Date.now()+intervals[endpoint]*1000;
          }
        }
      }catch{if(!signal.aborted)console.error('Usage Connection inventory unavailable');}
      try{await sleep(15000,undefined,{signal});}catch{return;}
    }
  })();
  return async()=>{abort.abort();await done;};
}
