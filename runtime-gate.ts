import {errorCode} from './contracts.js';
import {lstatSync,openSync,closeSync,fsyncSync,unlinkSync,writeFileSync,renameSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

// Persistent operator intent; the Core fence is separate and read-only.
const root='/runtime';
export const queueGate=root+'/queue.paused';
export const executorGate=root+'/worker.paused';
const lifecycle='/lifecycle';
export const claimBlockedPrefix='Queue claims blocked: ';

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

export function queueBlock():string|null{
  try{
    if(!lstatSync(root).isDirectory())return 'Runtime state directory unavailable';
    return coreBlock()||(!enabled(queueGate)?'Operator pause':null);
  }catch{return 'Runtime state unavailable';}
}
export function workerBlock():string|null{
  try{return queueBlock()||(!enabled(executorGate)?'Operator pause':null);}
  catch{return 'Runtime state unavailable';}
}
