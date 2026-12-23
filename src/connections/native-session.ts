import {closeSync,constants,createReadStream,fstatSync,openSync,opendirSync,readSync,writeSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createZstdDecompress} from 'node:zlib';
import {errorCode} from '../common/contracts.js';

export const sessionExportMarker='native-session-export.json';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Rollout={fd:number;compressed:boolean};
type Roots={sessions:string;archived:string};
export type SessionExport={version:1;status:'missing'|'complete';format:'jsonl'|'jsonl.zst'|null;session_id:string|null;session_created_at:string|null};
export const missingExport=(id:string|null=null):SessionExport=>({version:1,status:'missing',format:null,session_id:id,session_created_at:null});
const at=(fd:number,name:string)=>join('/proc/self/fd',String(fd),name);
function dir(path:string){return openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);}
function regular(path:string){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  if(!fstatSync(fd).isFile()){closeSync(fd);throw Error('Artifact is not a regular file');}
  return fd;
}
// Shared exact pinned Codex rollout matcher. Never traverse arbitrary names or
// symlinked directories; keep open directory descriptors across each operation.
export function findNativeRollout(id:string,roots:Roots,deadline=Infinity,maxEntries=100000):Rollout{
  if(!uuid.test(id))throw Error('Invalid recorded session ID');
  const pattern=new RegExp('^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-'+id+'(?:_[0-9a-f-]{36})?\\.jsonl(?:\\.zst)?$','i');
  let found:Rollout|undefined,seen=0;
  function* entries(fd:number){
    const stream=opendirSync(at(fd,''));
    try{for(let entry=stream.readSync();entry;entry=stream.readSync()){
      if(++seen>maxEntries||Date.now()>=deadline)throw Error('Native session lookup budget exceeded');
      yield entry;
    }}finally{stream.closeSync();}
  }
  function scan(fd:number){
    const matches=new Set<string>();
    for(const entry of entries(fd))if(pattern.test(entry.name))matches.add(entry.name);
    for(const name of new Set([...matches].map(n=>n.replace(/\.zst$/,'')))){
      if(found)throw Error('Ambiguous native session rollout');
      const actual=matches.has(name)?name:name+'.zst';
      found={fd:regular(at(fd,actual)),compressed:actual.endsWith('.zst')};
    }
  }
  function visit(fd:number,depth:number){
    if(depth===3){scan(fd);return;}
    const matcher=depth===0?/^\d{4}$/:/^\d{2}$/;
    for(const e of entries(fd)){
      if(!matcher.test(e.name))continue;
      if(e.isSymbolicLink())throw Error('Unsafe native session path');
      if(!e.isDirectory())continue;
      const child=dir(at(fd,e.name));try{visit(child,depth+1);}finally{closeSync(child);}
    }
  }
  try{
    for(const [root,archived] of [[roots.sessions,false],[roots.archived,true]] as const){
      let fd:number;
      try{fd=dir(root);}catch(e){if(errorCode(e)==='ENOENT')continue;throw e;}
      try{if(archived)scan(fd);else visit(fd,0);}finally{closeSync(fd);}
    }
    if(!found)throw Error('Native session rollout missing or not persisted');
    return found;
  }catch(e){if(found)closeSync(found.fd);throw e;}
}
function timestamp(line:Buffer,id:string){
  try{const meta=JSON.parse(line.toString('utf8'));const t=meta.payload?.timestamp;
    if(meta.type==='session_meta'&&meta.payload?.id===id&&typeof t==='string'&&Number.isFinite(Date.parse(t)))return new Date(t).toISOString();
  }catch{}
  return null;
}
async function createdAt(path:string,compressed:boolean,id:string,deadline:number):Promise<string|null>{
  const remaining=deadline-Date.now();if(remaining<=0)return null;
  const source=createReadStream(path,{signal:AbortSignal.timeout(Math.max(1,remaining)),highWaterMark:16384});
  const stream=compressed?source.compose(createZstdDecompress()):source;
  const chunks:Buffer[]=[];let total=0;
  try{
    for await(const raw of stream){
      const chunk=Buffer.isBuffer(raw)?raw:Buffer.from(raw);
      const end=chunk.indexOf(10),part=end<0?chunk:chunk.subarray(0,end);
      total+=part.length;if(total>65536)return null;chunks.push(part);
      if(end>=0)return timestamp(Buffer.concat(chunks,total),id);
    }
    return timestamp(Buffer.concat(chunks,total),id);
  }catch{return null;}finally{stream.destroy();source.destroy();}
}
export function initializeSessionExport(step:string){
  writeFileSync(join(step,sessionExportMarker),JSON.stringify(missingExport()),{mode:0o600,flag:'wx'});
}
function publishMarker(step:string,metadata:SessionExport){
  const tmp=join(step,sessionExportMarker+'.tmp');
  try{writeFileSync(tmp,JSON.stringify(metadata),{mode:0o600,flag:'wx'});renameSync(tmp,join(step,sessionExportMarker));}
  finally{try{unlinkSync(tmp);}catch{}}
}
// Best effort: bounded exact-byte copy from the selected home, never a partial
// file labelled complete. The initial marker prevents a legacy-root fallback.
export async function exportNativeSession(home:string,step:string,id:string|null,deadline:number):Promise<SessionExport>{
  const result=missingExport(id);
  const end=Math.min(deadline,Date.now()+1500);
  let source:Rollout|undefined,output:number|undefined,tmp:string|undefined;
  try{
    if(!id||Date.now()>=end)return result;
    source=findNativeRollout(id,{sessions:join(home,'sessions'),archived:join(home,'archived_sessions')},end);
    // Preserve usage attribution even when the artifact cannot be exported.
    result.session_created_at=await createdAt(at(source.fd,''),source.compressed,id,Math.min(end,Date.now()+250));
    const size=fstatSync(source.fd).size;
    if(size<1||size>64*1024*1024)return result;
    const filename='native-session.jsonl'+(source.compressed?'.zst':'');
    tmp=join(step,filename+'.tmp');
    output=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
    const buffer=Buffer.allocUnsafe(65536);
    for(let offset=0;offset<size;){
      if(Date.now()>=end)throw Error('Native session export budget exceeded');
      const n=readSync(source.fd,buffer,0,Math.min(buffer.length,size-offset),offset);
      if(!n)throw Error('Native session truncated');
      for(let pos=0;pos<n;){const wrote=writeSync(output,buffer,pos,n-pos);if(!wrote)throw Error('Native session export write failed');pos+=wrote;}
      offset+=n;
    }
    if(fstatSync(source.fd).size!==size)throw Error('Native session changed during export');
    closeSync(output);output=undefined;
    const target=join(step,filename);
    renameSync(tmp,target);tmp=undefined;
    result.format=source.compressed?'jsonl.zst':'jsonl';
    result.status='complete';
    return result;
  }catch{return result;}
  finally{
    if(output!==undefined)try{closeSync(output);}catch{}
    if(source)try{closeSync(source.fd);}catch{}
    if(tmp)try{unlinkSync(tmp);}catch{}
    try{publishMarker(step,result);}catch{/* initial missing marker remains authoritative */}
  }
}
