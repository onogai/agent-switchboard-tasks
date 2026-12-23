import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {Ajv} from 'ajv';
import {expression,isJsonObject,type Definition,type JsonObject} from './definition.js';
import {nativeAppToolNames} from '../execution/codex-tool-overrides.js';
import {z} from 'zod';

type Tool={name:string;description?:string;inputSchema:JsonObject;annotations?:unknown};
type Catalog={status:'available';tools:Tool[]}|{status:'unavailable'};
const maxBytes=4*1024*1024;
export async function executionCatalog(env:NodeJS.ProcessEnv=process.env,timeoutMs=8000):Promise<Catalog>{
  let client:Client|undefined;
  const signal=AbortSignal.timeout(timeoutMs);
  let total=0;
  try{
    const url=new URL(env.CORE_MCP_URL??'');
    const token=readFileSync(env.CORE_MCP_TOKEN_FILE??'','utf8').trim();
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||token.length<32)return {status:'unavailable'};
    client=new Client({name:'switchboard-tasks-authoring',version:'0.1.0'});
    const transport=new StreamableHTTPClientTransport(url,{
      requestInit:{headers:{Authorization:'Bearer '+token,'X-Switchboard-Tool-Mode':'direct'}},
      fetch:async(input,init)=>{
        // Only the managed stateless Core endpoint is needed. Never follow
        // redirects, initiate discovery of another endpoint, or open a GET stream.
        if(String(input)!==url.href)throw Error('unexpected catalog endpoint');
        if(init?.method==='GET')return new Response(null,{status:405});
        const res=await fetch(input,{...init,redirect:'error',signal:AbortSignal.any([signal,...(init?.signal?[init.signal]:[])])});
        if(!res.body)return res;
        const reader=res.body.getReader(), chunks:Uint8Array[]=[];
        try{
          for(;;){const {done,value}=await reader.read();if(done)break;
            total+=value.byteLength;if(total>maxBytes)throw Error('catalog size limit');chunks.push(value);}
        }catch(e){void reader.cancel().catch(()=>{});throw e;}
        return new Response(Buffer.concat(chunks),{status:res.status,statusText:res.statusText,headers:res.headers});
      }
    });
    await client.connect(transport,{signal,timeout:timeoutMs});
    const tools:Tool[]=[];const names=new Set<string>(),cursors=new Set<string>();
    let cursor:string|undefined;
    for(let page=0;page<32;page++){
      const listed=await client.listTools(cursor?{cursor}:{},{signal,timeout:timeoutMs});
      for(const tool of listed.tools){
        if(names.has(tool.name))return {status:'unavailable'};
        names.add(tool.name);tools.push({name:tool.name,description:tool.description,inputSchema:tool.inputSchema,annotations:tool.annotations});
      }
      cursor=listed.nextCursor;if(!cursor)return {status:'available',tools};
      if(cursors.has(cursor))return {status:'unavailable'};cursors.add(cursor);
    }
    return {status:'unavailable'};
  }catch{return {status:'unavailable'};}
  finally{if(client)void client.close().catch(()=>{});}
}
export const searchShape={query:z.string().max(200).default(''),name:z.string().max(128).optional(),limit:z.number().int().min(1).max(50).default(20),offset:z.number().int().min(0).default(0)};
export async function searchExecutionTools(args:z.infer<z.ZodObject<typeof searchShape>>,load=executionCatalog){
  const catalog=await load();if(catalog.status!=='available')return catalog;
  if(args.name!==undefined)return {status:'available',tool:catalog.tools.find(t=>t.name===args.name)??null};
  const terms=args.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches=catalog.tools.filter(t=>terms.every(w=>(t.name+' '+(t.description??'')).toLowerCase().includes(w))).sort((a,b)=>a.name.localeCompare(b.name));
  return {status:'available',total:matches.length,tools:matches.slice(args.offset,args.offset+args.limit).map(t=>({name:t.name,description:t.description?.slice(0,300)}))};
}
function dynamic(value:unknown):boolean{
  return typeof value==='string'?expression(value)!==undefined:Array.isArray(value)?value.some(dynamic):isJsonObject(value)&&Object.values(value).some(dynamic);
}
// Only local refs and draft-07 are supported by this advisory validator.
function supported(value:unknown):boolean{
  if(Array.isArray(value))return value.every(supported);
  if(!isJsonObject(value))return true;
  return Object.entries(value).every(([k,v])=>{
    if(k==='$schema')return v==='http://json-schema.org/draft-07/schema#';
    if(k==='$ref')return typeof v==='string'&&(v==='#'||v.startsWith('#/'));
    return supported(v);
  });
}
type Diagnostic={path:string;message:string};
export async function preflightDefinition(definition:Definition,load=executionCatalog){
  const checked:Diagnostic[]=[],unresolved:Diagnostic[]=[],diagnostics:Diagnostic[]=[];
  const refs:{name:string;path:string;args?:unknown}[]=[];
  for(const [index,item] of definition.do.entries()){
    const step=Object.values(item)[0],path='do.'+index+'.with',args=step.with as JsonObject|undefined;
    if(step.call==='switchboard.mcp')refs.push({name:args!.name as string,path:path+'.name',args:args!.arguments});
    if(step.call==='switchboard.agent')for(const [i,name] of (args!.enabled_tools as string[]).entries()){
      const p=path+'.enabled_tools.'+i;
      if(nativeAppToolNames.includes(name)){checked.push({path:p,message:'Reviewed native app name'});unresolved.push({path:p,message:'Native app authorization/login not checked'});}
      else refs.push({name,path:p});
    }
  }
  const limits=['jq syntax and runtime results not checked','Provider login, upstream health, dispatch authorization and domain outcomes not guaranteed'];
  const catalog=refs.length?await load():undefined;
  if(catalog?.status==='unavailable'){
    for(const ref of refs)unresolved.push({path:ref.path,message:'Execution-profile catalog unavailable'});
    return {status:'unavailable',checked,unresolved,diagnostics,limits};
  }
  for(const ref of refs){
    const tool=catalog?.tools.find(t=>t.name===ref.name);
    if(!tool){diagnostics.push({path:ref.path,message:'Tool unavailable to execution profile'});continue;}
    checked.push({path:ref.path,message:'Execution-profile tool name'});
    if(ref.args===undefined)continue;
    const path=ref.path.replace(/\.name$/,'.arguments');
    if(dynamic(ref.args)){unresolved.push({path,message:'Dynamic arguments not checked'});continue;}
    try{
      if(!supported(tool.inputSchema))throw Error('unsupported');
      const validate=new Ajv({strict:true,addUsedSchema:false}).compile(tool.inputSchema);
      checked.push({path,message:'Literal arguments checked against advertised schema'});
      if(!validate(ref.args)){
        for(const error of validate.errors??[])diagnostics.push({path:path+error.instancePath,message:'Advertised input schema: '+error.keyword});
      }
    }catch{unresolved.push({path,message:'Unsupported advertised input schema'});}
  }
  return {status:diagnostics.length?'failed':unresolved.length?'incomplete':refs.length?'passed':'not_applicable',checked,unresolved,diagnostics,limits};
}
