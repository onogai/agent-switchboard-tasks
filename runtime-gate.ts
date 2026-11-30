import {errorCode} from './contracts.js';
import {lstatSync,openSync,closeSync,fsyncSync,unlinkSync,writeFileSync,renameSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';

// Persistent operator intent and the one local attempt journal. The Core
// fence lives in a separate, read-only directory outside snapshots.
const root='/runtime';
export const queueGate=root+'/queue.paused';
export const executorGate=root+'/worker.paused';
const inflight=root+'/inflight.json';
const lock=root+'/worker.lock';
const lifecycle='/lifecycle';
export const claimBlockedPrefix='Queue claims blocked: ';
export const recoveryCommand=()=>process.env.TASKS_RECOVERY_SCRIPT||'./recover.sh';

function exists(path:string){
  try{lstatSync(path);return true;}catch(error){if(errorCode(error)==='ENOENT')return false;throw error;}
}
function syncDir(path:string){
  const fd=openSync(dirname(path),'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function remove(path:string){
  try{unlinkSync(path);syncDir(path);}catch(error){if(errorCode(error)!=='ENOENT')throw error;}
}
function atomic(path:string,value:string){
  const tmp=dirname(path)+'/.runtime-'+randomUUID();
  try{
    writeFileSync(tmp,value,{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,path);syncDir(path);
  }finally{remove(tmp);}
}
export function enabled(path:string){return !exists(path);}
export function enable(path:string){remove(path);}
export function disable(path:string){atomic(path,'');}

export function coreBlock():string|null{
  try{
    if(!lstatSync(lifecycle).isDirectory())return 'Core lifecycle directory unavailable';
    return exists(lifecycle+'/postgres-recovery.json')?'Core maintenance/recovery fence':null;
  }catch{return 'Core lifecycle directory unavailable';}
}

type Journal={phase:'claim'|'execution'|'recovery',id?:string,retry_count?:number,reason?:string};
function journal():Journal|null{
  if(!exists(inflight))return null;
  try{
    const j=JSON.parse(readFileSync(inflight,'utf8')) as Journal;
    if(!['claim','execution','recovery'].includes(j.phase))throw Error();
    return j;
  }catch{return {phase:'recovery',reason:'Invalid local attempt journal'};}
}
export function beginAttempt(){atomic(inflight,JSON.stringify({phase:'claim'}));}
export function recordAttempt(id:string,retry_count:number){atomic(inflight,JSON.stringify({phase:'execution',id,retry_count}));}
export function hasAttempt(){return exists(inflight);}
export function clearAttempt(){remove(inflight);}
export function markRecovery(reason:string){
  const prior=journal();
  atomic(inflight,JSON.stringify({...prior,phase:'recovery',reason}));
  console.error('RECOVERY REQUIRED: Queue claims and Worker execution blocked:',reason);
  console.error('Review previous execution and external effects, then run:',recoveryCommand());
}

// Kernel releases the lock even on SIGKILL or host reboot. While a live
// Worker owns its attempt, external workers can still claim other jobs.
// A leftover journal without that lock blocks claims even before Worker starts.
function workerAlive(){
  const r=spawnSync('flock',['-n','-E','75',lock,'true'],{stdio:'ignore',timeout:2000});
  if(r.status===75)return true;
  if(r.status===0)return false;
  throw Error('Cannot verify Worker lock');
}
export function recoveryBlock():string|null{
  const j=journal();
  if(!j)return null;
  if(j.phase==='recovery')return j.reason||'Unresolved previous execution';
  try{return workerAlive()?null:'Interrupted local '+j.phase;}catch{return 'Cannot verify local execution ownership';}
}
export function queueBlock():string|null{
  try{
    if(!lstatSync(root).isDirectory())return 'Runtime state directory unavailable';
    return coreBlock()||recoveryBlock()||(!enabled(queueGate)?'Operator pause':null);
  }catch{return 'Runtime state unavailable';}
}
export function workerBlock():string|null{
  return queueBlock()||(!enabled(executorGate)?'Operator pause':null);
}
export function recoverAttempt(){
  const blocked=coreBlock();
  if(blocked)throw Error(blocked+'; use Core recovery commands');
  if(workerAlive())throw Error('Stop Worker before acknowledging recovery');
  if(!hasAttempt())return;
  clearAttempt();
}
