import {credentials,reportExecution} from './usage-client.js';
import {errorCode,eventSchema,finalResultSchema,savedSessionSchema,type RunnerRequest,type RunnerResult,type Usage} from './contracts.js';
import { spawn,execFile } from 'node:child_process';
import {promisify} from 'node:util';
import {requiredEnv} from './contracts.js';
import type {Runner} from './executor.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexToolOverrides, preflightNativeAppPolicy } from './codex-tool-overrides.js';

const schema = fileURLToPath(new URL('./result.schema.json',import.meta.url));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOG=8*1024*1024;
function atomic(path:string,value:unknown){
  const tmp=path+'.tmp';
  writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600});
  renameSync(tmp,path);
}

// Runner contract: one provider invocation; no knowledge of the queue or MCP settlement.
type RunOptions=RunnerRequest & {signal:AbortSignal,binary?:string,home:string,artifacts:string};
export async function runCodex({job,deadline,signal,binary='codex',home,artifacts}:RunOptions):Promise<RunnerResult> {
  if (!uuid.test(job.id)||!Number.isInteger(job.retry_count)||job.retry_count<0) throw Error('Invalid attempt');
  const dir=join(artifacts,job.id,String(job.retry_count));
  mkdirSync(join(artifacts,job.id),{recursive:true,mode:0o700});
  // Never overwrite/replay an attempt, even after a lost HTTP response.
  mkdirSync(dir,{mode:0o700});
  const events=join(dir,'events.jsonl'), stderr=join(dir,'stderr.log'), final=join(dir,'final.json');
  writeFileSync(events,'',{mode:0o600});writeFileSync(stderr,'',{mode:0o600});
  const started=Date.now();
  const data=job.data;
  const sessionKey=typeof data.task_id==='string'&&data.task_id.length<=256&&data.session_mode!=='fresh'?data.task_id:null;
  const sessionDir=join(home,'tasks2-sessions');
  mkdirSync(sessionDir,{recursive:true,mode:0o700});
  const sessionFile=sessionKey?join(sessionDir,createHash('sha256').update(sessionKey).digest('hex')+'.json'):null;
  let resume:string|null=null;
  if(sessionFile&&existsSync(sessionFile)){
    const saved=savedSessionSchema.parse(JSON.parse(readFileSync(sessionFile,'utf8')));
    if(!uuid.test(saved.session_id))throw Error('Invalid saved session');
    resume=saved.session_id;
  }
  let launched=false,accountId:string|null=null;
  let sessionId:string|null=resume,usage:Usage|null=null,turnComplete=false,turnFailed=false,reason:string|null=null;
  const finish=(status:RunnerResult['status'],summary:string,exitCode:number|null=null):RunnerResult=>{
    const result={status,summary,session_id:sessionId,usage,duration_ms:Date.now()-started,exit_code:exitCode,artifact_ref:job.id+'/'+job.retry_count};
    atomic(join(dir,'metadata.json'),result);
    if(launched)reportExecution('legacy',home,accountId,{execution_id:job.id+'/'+job.retry_count,job_id:job.id,task_id:typeof data.task_id==='string'?data.task_id:null,attempt:job.retry_count,step_index:null,step_name:null,session_id:sessionId,started_at:new Date(started).toISOString(),finished_at:new Date().toISOString(),model:null,reasoning_effort:null,usage,status});
    return result;
  };
  if(typeof data.instructions!=='string'||!data.instructions.trim())return finish('failed','Missing data.instructions');
  if(signal.aborted||deadline<=Date.now())return finish('failed','Cancelled before runtime launch');
  // Opt-in PoC only. Keep the default read-only runtime unchanged.
  const fileArtifacts=data.file_artifacts===true;
  const cwd=fileArtifacts?join(dir,'workspace'):'/tmp';
  if(fileArtifacts)mkdirSync(cwd,{mode:0o700});
  const args=['--ask-for-approval','never','-c','mcp_servers.switchboard.default_tools_approval_mode="approve"','exec','--sandbox',fileArtifacts?'workspace-write':'read-only','--skip-git-repo-check','--json','--output-last-message',final,'--output-schema',schema,'--cd',cwd];
  if(fileArtifacts)args.unshift('-c','sandbox_workspace_write.writable_roots=[]','-c','sandbox_workspace_write.exclude_slash_tmp=true','-c','sandbox_workspace_write.exclude_tmpdir_env_var=true','-c','sandbox_workspace_write.network_access=false');
  // Generate the provider-specific tool configuration for this attempt only.
  try{
    const overrides=buildCodexToolOverrides(data.enabled_tools);
    await preflightNativeAppPolicy({binary,home,cwd,deadline,signal,overrides});
    args.unshift(...overrides);
  }catch(e){return finish('failed',e instanceof Error?e.message:'Invalid native Apps policy');}
  if(signal.aborted||deadline<=Date.now())return finish('failed','Cancelled before runtime launch');
  if(resume)args.push('resume',resume);
  args.push('-');
  const prompt=data.instructions+'\n\nExecution contract: report succeeded only after every required action and verification is complete; otherwise report failed and describe the blocker. Return the requested status/summary JSON. For Switchboard tool calls supporting _task_id, use '+job.id.replaceAll('-','')+'.';
  // Only fixed CLI options and the validated tool allowlist; no shell command.
  accountId=(await credentials(home))?.account_id??null;
  launched=true;
  const child=spawn(binary,args,{cwd,env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:home,LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe'],detached:true});
  let killTimer:NodeJS.Timeout|undefined,timeout:NodeJS.Timeout,logBytes=0,line='';
  const kill=(sig:NodeJS.Signals)=>{if(child.pid)try{process.kill(-child.pid,sig);}catch(e){if(errorCode(e)!=='ESRCH')throw e;}};
  const stop=(why:string)=>{
    if(reason)return;
    reason=why;
    kill('SIGTERM');
    killTimer=setTimeout(()=>kill('SIGKILL'),2000);
  };
  const cancelled=()=>stop('Cancelled by executor');
  signal.addEventListener('abort',cancelled,{once:true});
  timeout=setTimeout(()=>stop('Execution deadline exceeded'),Math.max(1,deadline-Date.now()));
  function parse(l:string){
    try{
      const e=eventSchema.parse(JSON.parse(l));
      if(e.type==='thread.started'&&e.thread_id&&uuid.test(e.thread_id))sessionId=e.thread_id;
      if(e.type==='turn.completed'){turnComplete=true;usage=e.usage??null;}
      if(e.type==='turn.failed')turnFailed=true;
    }catch{/* raw event is retained */}
  }
  function write(path:string,chunk:Buffer){
    logBytes+=chunk.length;
    if(logBytes>MAX_LOG){stop('Artifact log limit exceeded');return false;}
    try{appendFileSync(path,chunk);return true;}
    catch{stop('Artifact write failed');return false;}
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{
    if(!write(events,Buffer.from(chunk)))return;
    line+=chunk;
    let n;while((n=line.indexOf('\n'))>=0){parse(line.slice(0,n));line=line.slice(n+1);}
  });
  child.stderr.on('data',chunk=>write(stderr,chunk));
  child.stdin.on('error',()=>{});
  const exited=new Promise<{code:number|null,exitSignal:NodeJS.Signals|null,spawnError:string|null}>(resolve=>{
    let spawnError:string|null=null;
    child.once('error',e=>{spawnError=e.message;});
    child.once('close',(code,exitSignal)=>resolve({code,exitSignal,spawnError}));
  });
  child.stdin.end(prompt);
  if(signal.aborted)cancelled();
  const {code,exitSignal,spawnError}=await exited;
  clearTimeout(timeout);signal.removeEventListener('abort',cancelled);
  // If the CLI exited during cancellation, terminate any remaining child processes.
  if(reason){kill('SIGKILL');}clearTimeout(killTimer);
  if(line)parse(line);
  if(reason||spawnError||code!==0||!turnComplete||turnFailed)return finish('failed',reason||spawnError||('Codex did not complete a turn (exit '+code+', signal '+exitSignal+')'),code);
  let answer;
  try{
    const raw=readFileSync(final,'utf8');
    if(Buffer.byteLength(raw)>1024*1024)throw Error('Final output too large');
    answer=finalResultSchema.parse(JSON.parse(raw));
    if(!['succeeded','failed'].includes(answer.status)||typeof answer.summary!=='string'||!answer.summary.trim()||answer.summary.length>16000)throw Error('Invalid result');
  }catch{return finish('failed','Missing or invalid structured final result',code);}
  const result=finish(answer.status,answer.summary,code);
  if(sessionFile&&sessionId&&answer.status==='succeeded')atomic(sessionFile,{session_id:sessionId});
  return result;
}

export function createCodexRunner():Runner {
  const home=requiredEnv('CODEX_HOME'),artifacts=requiredEnv('ARTIFACTS_DIR');
  const binary=process.env.CODEX_BIN||'codex';
  const exec=promisify(execFile);
  let readyUntil=0;
  const env={PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:home,LANG:'C.UTF-8'};
  return {
    async ready(){
      if(Date.now()<readyUntil)return {ready:true};
      try{
        await exec(binary,['login','status'],{timeout:5000,maxBuffer:65536,env});
      }catch{return {ready:false,reason:'codex_login_unavailable'};}
      try{
        // Codex 0.172.0 exposes configured/enabled servers and its own
        // OAuth credential status as JSON (serde snake_case: o_auth).
        // Do not inspect credential files or print the potentially private output.
        const {stdout}=await exec(binary,['mcp','list','--json'],{timeout:10000,maxBuffer:1024*1024,env});
        const servers=JSON.parse(stdout);
        if(!Array.isArray(servers)||!servers.some(s=>s?.name==='switchboard'&&s.enabled===true&&s.auth_status==='o_auth'))
          return {ready:false,reason:'switchboard_mcp_oauth_unavailable'};
      }catch{return {ready:false,reason:'switchboard_mcp_oauth_unavailable'};}
      readyUntil=Date.now()+30000;
      return {ready:true};
    },
    run:request=>runCodex({...request,binary,home,artifacts})
  };
}
