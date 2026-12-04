import {open,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
export async function credentials(home:string){
  try{
    const {tokens}=JSON.parse(await readFile(join(home,'auth.json'),'utf8'));
    if(typeof tokens?.account_id==='string'&&tokens.account_id&&typeof tokens.access_token==='string'&&tokens.access_token)return {account_id:tokens.account_id,access_token:tokens.access_token};
  }catch{}
  return null;
}
export function workerIdentity(){return process.env.USAGE_WORKER_ID||'multistep';}
export async function usageRequest(path:string,body:unknown,signal?:AbortSignal){
  const base=process.env.QUEUE_API_URL,file=process.env.EXECUTOR_TOKEN_FILE;
  if(!base||!file)throw Error('Usage backend unavailable');
  const token=(await readFile(file,'utf8')).trim();
  const timeout=AbortSignal.timeout(3000);
  const r=await fetch(base+'/usage/'+path,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!r.ok)throw Error('Usage backend rejected request');
  return await r.json();
}
// Read only the first line of the matching session file, never prompts or events.
export async function sessionCreatedAt(home:string,id:string):Promise<string|null>{
  if(!/^[a-f0-9-]{36}$/i.test(id))return null;
  async function visit(dir:string,depth:number):Promise<string|null>{
    if(depth>4)return null;
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const path=join(dir,entry.name);
      if(entry.isDirectory()){const result=await visit(path,depth+1);if(result)return result;}
      else if(entry.isFile()&&entry.name.endsWith(id+'.jsonl')){
        const file=await open(path,'r');
        try{
          const buf=Buffer.alloc(65536);const {bytesRead}=await file.read(buf);
          const line=buf.subarray(0,bytesRead).toString('utf8').split('\n')[0];
          const meta=JSON.parse(line);
          if(meta.type==='session_meta'&&meta.payload?.id===id&&typeof meta.payload.timestamp==='string'&&Number.isFinite(Date.parse(meta.payload.timestamp)))return new Date(meta.payload.timestamp).toISOString();
        }finally{await file.close();}
      }
    }
    return null;
  }
  try{return await visit(join(home,'sessions'),0);}catch{return null;}
}
// Persisted wire field names are historical: execution_id identifies one agent step;
// model and reasoning_effort are requested overrides, not confirmed effective settings.
type AgentExecutionRecord={execution_id:string;job_id:string;task_id:string|null;attempt:number;step_index:number|null;step_name:string|null;session_id:string|null;started_at:string;finished_at:string;model:string|null;reasoning_effort:string|null;usage:Record<string,unknown>|null;status:'succeeded'|'failed'};
export function reportAgentExecution(home:string,accountId:string|null,execution:AgentExecutionRecord){
  // Best effort, never await telemetry in the job settlement path.
  void (async()=>{
    const session_created_at=execution.session_id?await sessionCreatedAt(home,execution.session_id):null;
    await usageRequest('execution',{...execution,usage:execution.usage??{},worker_id:workerIdentity(),provider:'openai',account_id:accountId,session_created_at});
  })().catch(()=>console.error('Usage execution report unconfirmed'));
}
