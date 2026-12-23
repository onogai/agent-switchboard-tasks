import {closeSync,constants,createReadStream,fstatSync,openSync,readdirSync,readSync} from 'node:fs';
import {join} from 'node:path';
import {createZstdDecompress} from 'node:zlib';
import {z} from 'zod';
import {errorCode} from '../common/contracts.js';
import {QueueError} from '../common/db-config.js';
import {findNativeRollout,sessionExportMarker,type Rollout} from '../connections/native-session.js';

const names={events:'events.jsonl',stderr:'stderr.log',final:'final.json',metadata:'metadata.json'} as const;
const uint=()=>z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const artifactShape={
  job_id:z.string().uuid(),
  artifact:z.enum(['events','stderr','final','metadata','session']),
  attempt_index:uint().optional(),
  offset:uint().default(0),
  limit:z.number().int().min(1).max(500).default(50),
  line_byte_offset:uint().default(0),
  step_index:uint()
};
type Request=z.infer<z.ZodObject<typeof artifactShape>>;
type Roots={artifacts:string,sessions:string,archived:string};
const roots:Roots={artifacts:'/artifacts',sessions:'/codex-sessions',archived:'/codex-archived-sessions'};
export const MAX_PAGE_BYTES=32*1024;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missing=(e:unknown)=>errorCode(e)==='ENOENT';
const fail=(message:string):never=>{throw new QueueError(message);};

// Linux container: anchor each component at an open directory descriptor.
// O_NOFOLLOW on every component prevents both static and swapped symlinks.
const at=(fd:number,name:string)=>join('/proc/self/fd',String(fd),name);
function dir(path:string){
  return openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
}
function regular(path:string){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  if(!fstatSync(fd).isFile()){closeSync(fd);fail('Artifact is not a regular file');}
  return fd;
}
function optional<T>(open:()=>T):T|undefined{
  try{return open();}catch(e){if(missing(e))return undefined;throw e;}
}
async function* chunks(fd:number,compressed=false):AsyncGenerator<Buffer>{
  const size=fstatSync(fd).size;
  if(size===0){closeSync(fd);return;}
  // Transfer ownership to the stream (including cancellation/error).
  const source=createReadStream('',{fd,start:0,end:size-1});
  const stream=compressed?source.compose(createZstdDecompress()):source;
  try{for await(const chunk of stream)yield Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);}
  finally{stream.destroy();source.destroy();}
}

// Count lines without loading the whole rollout. Preserve original newlines and
// allow a byte continuation within a long line, always on a UTF-8 boundary.
async function page(fd:number,a:Request,compressed=false){
  let line=0,column=0,bytes=0,started=false;
  let cut:{offset:number,line_byte_offset:number}|null=null;
  const parts:Buffer[]=[];
  function endLine(){
    if(line===a.offset&&a.line_byte_offset>0&&a.line_byte_offset>=column)fail('Invalid line_byte_offset');
    line++;column=0;
  }
  for await(const chunk of chunks(fd,compressed)){
    let pos=0;
    while(pos<chunk.length){
      const lf=chunk.indexOf(10,pos);
      const end=lf===-1?chunk.length:lf+1;
      const length=end-pos;
      if(!cut&&line>=a.offset&&line-a.offset<a.limit){
        const skip=line===a.offset?Math.min(length,Math.max(0,a.line_byte_offset-column)):0;
        const selected=chunk.subarray(pos+skip,end);
        if(selected.length){
          if(!started&&(selected[0]&0xc0)===0x80)fail('line_byte_offset must be a UTF-8 boundary');
          started=true;
          const take=Math.min(selected.length,MAX_PAGE_BYTES+1-bytes);
          parts.push(selected.subarray(0,take));bytes+=take;
          if(bytes>MAX_PAGE_BYTES)cut={offset:line,line_byte_offset:column+skip+take-1};
        }
      }
      column+=length;pos=end;
      if(lf!==-1)endLine();
    }
  }
  if(column>0)endLine();
  if(a.offset>=line&&a.line_byte_offset>0)fail('Invalid line_byte_offset');
  let raw=Buffer.concat(parts,bytes);
  if(cut){
    let end=MAX_PAGE_BYTES;
    // The extra byte tells us whether the cut is inside a multibyte character.
    while((raw[end]&0xc0)===0x80)end--;
    cut.line_byte_offset-=MAX_PAGE_BYTES-end;
    raw=raw.subarray(0,end);
  }
  const next=cut??(line-a.offset>a.limit?{offset:a.offset+a.limit,line_byte_offset:0}:null);
  return {text:raw.toString('utf8'),total_lines:line,next_offset:next?.offset??null,next_line_byte_offset:next?.line_byte_offset??null};
}
async function sessionId(step:number){
  const metadata=optional(()=>regular(at(step,names.metadata)));
  if(metadata!==undefined){
    try{
      // Existing runner writes bounded summary/usage metadata, not raw history.
      const size=fstatSync(metadata).size;
      if(size>1024*1024)fail('Invalid attempt metadata');
      const buf=Buffer.alloc(size);
      let pos=0;while(pos<size){const n=readSync(metadata,buf,pos,size-pos,pos);if(!n)fail('Invalid attempt metadata');pos+=n;}
      const parsed=z.object({session_id:z.string().uuid().nullable()}).safeParse(JSON.parse(buf.toString('utf8')));
      if(!parsed.success)fail('Invalid attempt metadata');
      return parsed.data!.session_id;
    }catch(e){if(e instanceof SyntaxError)fail('Invalid attempt metadata');throw e;}
    finally{closeSync(metadata);}
  }
  const events=optional(()=>regular(at(step,names.events)));
  if(events===undefined)return null;
  try{
    // The existing runner caps its event log at 8 MiB.
    const size=Math.min(fstatSync(events).size,8*1024*1024);
    const buf=Buffer.alloc(size);
    let pos=0;while(pos<size){const n=readSync(events,buf,pos,size-pos,pos);if(!n)break;pos+=n;}
    for(const line of buf.subarray(0,pos).toString('utf8').split('\n')){
      try{
        const event=JSON.parse(line);
        if(event?.type==='thread.started'&&typeof event.thread_id==='string'&&uuid.test(event.thread_id))return event.thread_id;
      }catch{/* partial/non-JSON CLI output */}
    }
    return null;
  }finally{closeSync(events);}
}
function rollout(id:string,r:Roots):Rollout{
  try{return findNativeRollout(id,r);}
  catch(e){if(errorCode(e)==='ELOOP'||errorCode(e)==='ENOTDIR')fail('Unsafe artifact path');if(e instanceof Error&&/^(Invalid recorded|Native session|Ambiguous native|Unsafe native|Artifact is not)/.test(e.message))fail(e.message);throw e;}
}
function exportedRollout(step:number):Rollout|undefined{
  const marker=optional(()=>regular(at(step,sessionExportMarker)));
  if(marker===undefined)return undefined; // Only legacy attempts may fall back.
  let value:unknown;
  try{
    const size=fstatSync(marker).size;if(size<1||size>4096)fail('Invalid native session export metadata');
    const buf=Buffer.alloc(size);let offset=0;
    while(offset<size){const n=readSync(marker,buf,offset,size-offset,offset);if(!n)fail('Invalid native session export metadata');offset+=n;}
    value=JSON.parse(buf.toString('utf8'));
  }catch(e){if(e instanceof SyntaxError)fail('Invalid native session export metadata');throw e;}
  finally{closeSync(marker);}
  const parsed=z.object({version:z.literal(1),status:z.enum(['complete','missing']),format:z.enum(['jsonl','jsonl.zst']).nullable(),session_id:z.string().uuid().nullable()}).safeParse(value);
  if(!parsed.success)return fail('Invalid native session export metadata');
  if(parsed.data.status!=='complete'||!parsed.data.format||!parsed.data.session_id)fail('Native session export missing or not persisted');
  const fd=optional(()=>regular(at(step,'native-session.'+parsed.data.format)));
  if(fd===undefined)fail('Native session export missing or not persisted');
  return {fd:fd!,compressed:parsed.data.format==='jsonl.zst'};
}

export async function getJobArtifact(input:Request,jobExists:(id:string)=>Promise<boolean>,r:Roots=roots){
  const a=z.object(artifactShape).parse(input);
  if(!uuid.test(a.job_id))fail('Invalid Job ID');
  const id=a.job_id.toLowerCase();
  const root=dir(r.artifacts);
  try{
    const job=optional(()=>dir(at(root,id)));
    if(job===undefined){
      if(await jobExists(id))fail(a.attempt_index===undefined?'No recorded execution attempt for Job':'Unknown execution attempt');
      fail('Unknown Job');
    }
    try{
      const attempts=readdirSync(at(job!,''),{withFileTypes:true})
        .filter(e=>(e.isDirectory()||e.isSymbolicLink())&&/^(0|[1-9]\d*)$/.test(e.name))
        .map(e=>Number(e.name)).filter(Number.isSafeInteger);
      const selected=a.attempt_index??attempts.reduce((latest,n)=>Math.max(latest,n),-1);
      if(!attempts.includes(selected))fail(a.attempt_index===undefined?'No recorded execution attempt for Job':'Unknown execution attempt');
      const attempt=dir(at(job!,String(selected)));
      try{
        const step=optional(()=>dir(at(attempt,String(a.step_index))));
        if(step===undefined)fail('No recorded agent artifact for step');
        const source=step!;
        try{
        let file:Rollout;
        if(a.artifact==='session'){
          const exported=exportedRollout(source);
          if(exported)file=exported;
          else{
            const id=await sessionId(source);
            if(!id)fail('Native session not recorded for step');
            file=rollout(id!,r);
          }
        }else{
          const fd=optional(()=>regular(at(source,names[a.artifact as keyof typeof names])));
          if(fd===undefined)fail('Artifact missing for step');
          file={fd:fd!,compressed:false};
        }
        return {job_id:id,attempt_index:selected,step_index:a.step_index,artifact:a.artifact,...await page(file.fd,a,file.compressed)};
        }finally{closeSync(source);}
      }finally{closeSync(attempt);}
    }finally{closeSync(job!);}
  }catch(e){
    if(errorCode(e)==='ELOOP'||errorCode(e)==='ENOTDIR')fail('Unsafe artifact path');
    throw e;
  }finally{closeSync(root);}
}
