import {startUsageCollector} from './usage-collector.js';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {requiredEnv,parseResponse,type ClaimedJob,type Payload} from './contracts.js';
import {executeDefinition,privateMcp} from './multi-step-execution.js';
import {DefinitionError,StepError} from './multi-step-definition.js';
import {runAgent} from './multi-step-runner.js';

const token=readFileSync(requiredEnv('MULTI_STEP_WORKER_TOKEN_FILE'),'utf8').trim();
const coreToken=readFileSync(requiredEnv('CORE_MCP_TOKEN_FILE'),'utf8').trim();
if(token.length<32||coreToken.length<32)throw Error('Missing or weak Multi-step credential');
const base=requiredEnv('MULTI_STEP_WORKER_URL');
const core=process.env.CORE_MCP_URL??'http://mcp:8767/mcp';
const home=requiredEnv('CODEX_HOME'),artifacts=requiredEnv('ARTIFACTS_DIR'),binary=process.env.CODEX_BIN??'codex';
const timeout=5000;
type Operation='claim_job'|'heartbeat_job'|'complete_job'|'fail_job';
async function queue<N extends Operation>(name:N,args:Payload={}){
  const r=await fetch(base+'/'+name.replace('_job',''),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(timeout)});
  if(!r.ok)throw Error('Queue request unconfirmed');
  return parseResponse(name,await r.text());
}
let stopping=false,active:AbortController|undefined;
const stop=()=>{stopping=true;active?.abort();};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
async function run(job:ClaimedJob){
  const attempt={id:job.id,retry_count:job.retry_count};
  const expires=Date.parse(job.started_on)+job.expire_in_seconds*1000;
  const deadline=expires-timeout;
  if(!Number.isFinite(deadline)||deadline<=Date.now())return;
  const abort=new AbortController();active=abort;
  const timer=setTimeout(()=>abort.abort(new Error('Job deadline exceeded')),deadline-Date.now());
  const hbStop=new AbortController();
  const interval=Math.max(1000,Math.min(30000,Math.floor((job.heartbeat_seconds??0)*1000/3)));
  let lost=false;
  const heartbeat=(async()=>{
    while(!hbStop.signal.aborted){
      try{await sleep(interval,undefined,{signal:hbStop.signal});}catch{return;}
      try{if((await queue('heartbeat_job',attempt)).affected!==1)throw Error();}
      catch{lost=true;abort.abort();console.error('Multi-step heartbeat unconfirmed');return;}
    }
  })();
  const mcp=privateMcp(core,coreToken,abort.signal,deadline);
  let result:Payload|undefined,error:string|undefined;
  try{
    result=await executeDefinition(job.data.definition,job.data.input??{},mcp.call,abort.signal,deadline,request=>runAgent(request,{jobId:job.id,taskId:typeof job.data.task_id==='string'?job.data.task_id:null,attempt:job.retry_count,deadline,signal:abort.signal,home,artifacts,binary}),job.id.replaceAll('-',''));
  }catch(e){
    error=abort.signal.aborted?'Job aborted or deadline exceeded':e instanceof DefinitionError||e instanceof StepError?e.message:'Execution failed';
  }finally{
    try{await mcp.close();}catch{error='MCP connection close failed; outcome uncertain';}
    clearTimeout(timer);
    hbStop.abort();await heartbeat;active=undefined;
  }
  if(lost||stopping||Date.now()>=expires)return;
  try{
    const reply=error!==undefined?await queue('fail_job',{...attempt,error}):await queue('complete_job',{...attempt,result});
    if(reply.affected!==1)throw Error();
    console.log('Multi-step settled',job.id,job.retry_count,error===undefined?'completed':'failed');
  }catch{console.error('Multi-step settlement unconfirmed');}
}
const stopCollector=startUsageCollector('multistep',home);
try{
console.log('Multi-step Executor ready');
while(!stopping){
  try{
    const {job}=await queue('claim_job');
    if(job&&!stopping){await run(job);continue;}
  }catch{console.error('Multi-step claim or execution unconfirmed');}
  if(!stopping)await sleep(2000);
}

}finally{await stopCollector();}
