import {startAuthWorker} from './src/connections/connection-auth-worker.js';
import {startProviderUsageCollector} from './src/usage/provider-usage-collector.js';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {requiredEnv,parseQueueResponse,type ClaimedJob,type Payload} from './src/common/contracts.js';
import {executeDefinition,createUnattendedMcpClient} from './src/execution/execution.js';
import {DefinitionError,StepError} from './src/tasks/definition.js';
import {runAgentStep} from './src/execution/codex-runner.js';
import {acquireConnectionLock,connectionHome} from './src/connections/connection-home.js';
import {resolveProfile,listConnections} from './src/connections/connection-api.js';

process.umask(0o077);

const token=readFileSync(requiredEnv('EXECUTOR_TOKEN_FILE'),'utf8').trim();
const coreToken=readFileSync(requiredEnv('CORE_MCP_TOKEN_FILE'),'utf8').trim();
if(token.length<32||coreToken.length<32)throw Error('Missing or weak Executor credential');
const base=requiredEnv('QUEUE_API_URL');
const core=requiredEnv('CORE_MCP_URL');
const artifacts=requiredEnv('ARTIFACTS_DIR');
const binary=process.env.CODEX_BIN==='/app/fake-multi-step-codex'?process.env.CODEX_BIN:'/usr/local/bin/codex';
const timeout=5000;
type QueueOperation='claim_job'|'heartbeat_job'|'complete_job'|'fail_job';
async function callQueueApi<N extends QueueOperation>(name:N,args:Payload={}){
  const r=await fetch(base+'/'+name.replace('_job',''),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(timeout)});
  if(!r.ok)throw Error('Queue request unconfirmed');
  return parseQueueResponse(name,await r.text());
}
let stopping=false,active:AbortController|undefined;
const stop=()=>{stopping=true;active?.abort();};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
async function executeJobAttempt(job:ClaimedJob){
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
      try{if((await callQueueApi('heartbeat_job',attempt)).affected!==1)throw Error();}
      catch{lost=true;abort.abort();console.error('Job attempt heartbeat unconfirmed');return;}
    }
  })();
  const mcp=createUnattendedMcpClient(core,coreToken,abort.signal,deadline);
  let result:Payload|undefined,error:string|undefined;
  try{
    result=await executeDefinition(job.data.definition,job.data.input??{},mcp.call,abort.signal,deadline,request=>runAgentStep(request,{jobId:job.id,taskId:typeof job.data.task_id==='string'?job.data.task_id:null,attemptIndex:job.retry_count,deadline,signal:abort.signal,artifacts,binary,coreUrl:core,coreToken,resolve:()=>resolveProfile(request.config.llm_profile_id,job.data.llm_profile_id,abort.signal,deadline,request.config.llm_profile,job.data.llm_profile)}),job.id.replaceAll('-',''));
  }catch(e){
    error=abort.signal.aborted?'Job aborted or deadline exceeded':e instanceof DefinitionError||e instanceof StepError?e.message:'Execution failed';
  }finally{
    try{await mcp.close();}catch{error='MCP connection close failed; outcome uncertain';}
    clearTimeout(timer);
    hbStop.abort();await heartbeat;active=undefined;
  }
  if(lost||stopping||Date.now()>=expires)return;
  try{
    const reply=error!==undefined?await callQueueApi('fail_job',{...attempt,error}):await callQueueApi('complete_job',{...attempt,result});
    if(reply.affected!==1)throw Error();
    console.log('Job attempt settled',job.id,job.retry_count,error===undefined?'completed':'failed');
  }catch{console.error('Job attempt settlement unconfirmed');}
}
const release=acquireConnectionLock();
const stopCollector=startProviderUsageCollector(async signal=>{
  const ids=await listConnections(signal);
  const homes:string[]=[];
  for(const id of ids)try{homes.push(connectionHome(id).codex);}catch{/* unconfigured or invalid home */}
  return homes;
});
const stopAuthWorker=startAuthWorker();
try{
console.log('Task Executor ready');
while(!stopping){
  try{
    const {job}=await callQueueApi('claim_job');
    if(job&&!stopping){await executeJobAttempt(job);continue;}
  }catch{console.error('Job claim or execution unconfirmed');}
  if(!stopping)await sleep(2000);
}

}finally{try{await Promise.all([stopCollector(),stopAuthWorker()]);}finally{release();}}
