import {errorCode} from '../common/contracts.js';
import {lstatSync,openSync,closeSync,fsyncSync,unlinkSync,writeFileSync,renameSync} from 'node:fs';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

// Persistent deliberate operator intent only.
const root='/runtime';
export const claimPauseFile=root+'/multi-step.paused'; // preserve existing operator intent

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
export function claimsAllowed(path:string){return !exists(path);}
export function resumeClaims(path:string){remove(path);}
export function pauseClaims(path:string){atomic(path,'');}

export function claimBlockReason():string|null{
  try{return !lstatSync(root).isDirectory()?'Runtime state unavailable':claimsAllowed(claimPauseFile)?null:'Operator pause';}
  catch{return 'Runtime state unavailable';}
}
