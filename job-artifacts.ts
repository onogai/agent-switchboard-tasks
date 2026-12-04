import {closeSync,constants,createReadStream,fstatSync,openSync,readdirSync,readSync} from 'node:fs';
import {join} from 'node:path';
import {createZstdDecompress} from 'node:zlib';
import {z} from 'zod';
import {errorCode} from './contracts.js';
import {QueueError} from './db-config.js';

const names={events:'events.jsonl',stderr:'stderr.log',final:'final.json',metadata:'metadata.json'} as const;
const uint=()=>z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const artifactShape={
  job_id:z.string().uuid(),
  artifact:z.enum(['events','stderr','final','metadata','session']),
  attempt:uint().optional(),
  offset:uint().default(0),
  limit:z.number().int().min(1).max(500).default(50),
  line_byte_offset:uint().default(0)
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
function childDirs(fd:number,pattern:RegExp){
  return readdirSync(at(fd,''),{withFileTypes:true}).filter(e=>pattern.test(e.name)&&e.isDirectory()).map(e=>e.name);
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
async function sessionId(attempt:number){
  const metadata=optional(()=>regular(at(attempt,names.metadata)));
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
  const events=optional(()=>regular(at(attempt,names.events)));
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
type Rollout={fd:number,compressed:boolean};
function rollout(id:string,r:Roots):Rollout{
  if(!uuid.test(id))fail('Invalid recorded session ID');
  // Codex 0.172.0: sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl;
  // archived_sessions is flat. A revert may add _<rollout UUID> before .jsonl.
  const pattern=new RegExp('^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-'+id+'(?:_[0-9a-f-]{36})?\\.jsonl(?:\\.zst)?$','i');
  let found:Rollout|undefined;
  function scan(fd:number){
    const names=readdirSync(at(fd,'')).filter(n=>pattern.test(n));
    const canonical=new Set(names.map(n=>n.replace(/\.zst$/,'')));
    for(const name of canonical){
      if(found)fail('Ambiguous native session rollout');
      const actual=names.includes(name)?name:name+'.zst';
      found={fd:regular(at(fd,actual)),compressed:actual.endsWith('.zst')};
    }
  }
  function visit(fd:number,depth:number){
    if(depth===3){scan(fd);return;}
    for(const name of childDirs(fd,depth===0?/^\d{4}$/:/^\d{2}$/)){
      const child=dir(at(fd,name));
      try{visit(child,depth+1);}finally{closeSync(child);}
    }
  }
  try{
    for(const [root,archived] of [[r.sessions,false],[r.archived,true]] as const){
      const fd=dir(root);
      try{if(archived)scan(fd);else visit(fd,0);}finally{closeSync(fd);}
    }
    if(!found)fail('Native session rollout missing or not persisted');
    return found!;
  }catch(e){if(found)closeSync(found.fd);throw e;}
}

export async function getJobArtifact(input:Request,jobExists:(id:string)=>Promise<boolean>,r:Roots=roots,stepIndex?:number){
  if(stepIndex!==undefined&&(!Number.isSafeInteger(stepIndex)||stepIndex<0))fail('Invalid step index');
  const a=z.object(artifactShape).parse(input);
  if(!uuid.test(a.job_id))fail('Invalid Job ID');
  const id=a.job_id.toLowerCase();
  const root=dir(r.artifacts);
  try{
    const job=optional(()=>dir(at(root,id)));
    if(job===undefined){
      if(await jobExists(id))fail(a.attempt===undefined?'No recorded execution attempt for Job':'Unknown execution attempt');
      fail('Unknown Job');
    }
    try{
      const attempts=readdirSync(at(job!,''),{withFileTypes:true})
        .filter(e=>(e.isDirectory()||e.isSymbolicLink())&&/^(0|[1-9]\d*)$/.test(e.name))
        .map(e=>Number(e.name)).filter(Number.isSafeInteger);
      const selected=a.attempt??attempts.reduce((latest,n)=>Math.max(latest,n),-1);
      if(!attempts.includes(selected))fail(a.attempt===undefined?'No recorded execution attempt for Job':'Unknown execution attempt');
      const attempt=dir(at(job!,String(selected)));
      try{
        const step=stepIndex===undefined?undefined:optional(()=>dir(at(attempt,String(stepIndex))));
        if(stepIndex!==undefined&&step===undefined)fail('No recorded agent artifact for step');
        const source=step??attempt;
        try{
        let file:Rollout;
        if(a.artifact==='session'){
          const id=await sessionId(source);
          if(!id)fail('Native session not recorded for attempt');
          file=rollout(id!,r);
        }else{
          const fd=optional(()=>regular(at(source,names[a.artifact as keyof typeof names])));
          if(fd===undefined)fail('Artifact missing for attempt');
          file={fd:fd!,compressed:false};
        }
        return {job_id:id,attempt:selected,artifact:a.artifact,...await page(file.fd,a,file.compressed)};
        }finally{if(step!==undefined)closeSync(step);}
      }finally{closeSync(attempt);}
    }finally{closeSync(job!);}
  }catch(e){
    if(errorCode(e)==='ELOOP'||errorCode(e)==='ENOTDIR')fail('Unsafe artifact path');
    throw e;
  }finally{closeSync(root);}
}
