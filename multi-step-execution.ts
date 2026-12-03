import {loadJq} from 'jq-wasm';
import {convertHtml} from './file-artifact-hook.mjs';
import {isDeepStrictEqual} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {expression,object,validateDefinition,outputValidator,StepError,type JsonObject,type AgentConfig} from './multi-step-definition.js';

let engine:ReturnType<typeof loadJq>|undefined;
const maxBytes=512*1024;
function json(value:unknown):string{
  const text=JSON.stringify(value);
  if(text===undefined||Buffer.byteLength(text)>maxBytes)throw new StepError('Step data exceeds supported JSON size');
  return text;
}
async function evaluate(value:unknown,input:unknown,context:unknown,jobId:string|null):Promise<unknown>{
  if(typeof value==='string'){
    const program=expression(value);
    if(program===undefined)return value;
    const jq=await (engine??=loadJq());
    const result=jq.raw(json(input),program,['-c','--argjson','context',json(context),'--argjson','job_id',json(jobId)]);
    if(result.exitCode!==0)throw new StepError('jq expression failed');
    const rows=result.stdout.split('\n').filter(Boolean);
    if(rows.length!==1)throw new StepError('jq expression must produce exactly one value');
    if(Buffer.byteLength(rows[0])>maxBytes)throw new StepError('Step data exceeds supported JSON size');
    return JSON.parse(rows[0]);
  }
  if(Array.isArray(value)){
    const out:unknown[]=[];
    for(const entry of value)out.push(await evaluate(entry,input,context,jobId));
    return out;
  }
  if(object(value)){
    const out:[string,unknown][]=[];
    for(const [key,entry] of Object.entries(value))out.push([key,await evaluate(entry,input,context,jobId)]);
    return Object.fromEntries(out);
  }
  return value;
}
export type McpCall=(name:string,args:JsonObject,signal:AbortSignal)=>Promise<unknown>;
export type AgentRequest={index:number;name:string;config:AgentConfig;input:unknown;schema:JsonObject};
export type AgentResult={output:unknown;usage:Record<string,number>};
export type AgentCall=(request:AgentRequest)=>Promise<AgentResult>;
export type ExecutionResult={output:unknown;steps:{name:string;status:'completed'|'skipped'}[];usage:Record<string,number>};
export async function executeDefinition(raw:unknown,input:unknown,call:McpCall,signal:AbortSignal,deadline=Infinity,agent?:AgentCall,jobId:string|null=null):Promise<ExecutionResult>{
  const definition=validateDefinition(raw);
  const check=()=>{signal.throwIfAborted();if(Date.now()>=deadline)throw new StepError('Job deadline exceeded');};
  let current=input,context:unknown={};
  const steps:ExecutionResult['steps']=[];
  const usage:Record<string,number>=Object.create(null);
  json(current);
  for(const [index,item] of definition.do.entries()){
    const [name,step]=Object.entries(item)[0];
    try{
      check();
      if(step.if!==undefined){
        const condition=await evaluate(step.if,current,context,jobId);
        check();
        if(typeof condition!=='boolean')throw new StepError('Condition must produce a boolean');
        if(!condition){steps.push({name,status:'skipped'});continue;}
      }
      const selected=step.input?.from===undefined?current:await evaluate(step.input.from,current,context,jobId);
      let result:unknown;
      if('set' in step)result=await evaluate(step.set,selected,context,jobId);
      else if(step.call==='switchboard.agent'){
        if(!agent)throw new StepError('Agent Runner unavailable');
        const config=step.with as AgentConfig;
        const input=config.input===undefined?null:await evaluate(config.input,selected,context,jobId);
        json(input);check();
        const reply=await agent({index,name,config,input,schema:(step.output!.schema as {document:JsonObject}).document});
        result=reply.output;
        for(const [key,value] of Object.entries(reply.usage))usage[key]=(usage[key]??0)+value;
      }else if(step.call==='switchboard.convert_html'){
        const binding=step.with as JsonObject;
        const html=await evaluate(binding.html,selected,context,jobId);
        if(typeof html!=='string')throw new StepError('HTML conversion requires a string');
        json(html);check();
        try{result=convertHtml(html,binding.mode as 'markdown'|'text');}
        catch{throw new StepError('HTML conversion failed');}
      }else{
        const binding=step.with as JsonObject;
        const args=await evaluate(binding.arguments,selected,context,jobId);
        if(!object(args))throw new StepError('MCP arguments must be an object');
        json(args);
        check();
        result=await call(binding.name as string,args,signal);
      }
      check();
      json(result);
      current=step.output?.as===undefined?result:await evaluate(step.output.as,result,context,jobId);
      json(current);
      if(step.output?.schema!==undefined&&!outputValidator(step.output.schema,'output.schema')(current))throw new StepError('Output schema validation failed');
      if(step.export?.as!==undefined){context=await evaluate(step.export.as,current,context,jobId);json(context);}
      check();
      steps.push({name,status:'completed'});
    }catch(error){
      if(signal.aborted)throw signal.reason;
      throw new StepError('Step '+index+': '+(error instanceof StepError?error.message:'execution failed'));
    }
  }
  return {output:current,steps,usage};
}
function textValue(value:unknown):unknown{
  if(object(value)&&value.type==='text'&&typeof value.text==='string'){
    try{return JSON.parse(value.text);}catch{return value.text;}
  }
  return value;
}
// A duplicate text encoding is not useful. Preserve extra content rather than
// silently dropping it; use an explicit envelope only when both are needed.
export function normalizeMcp(raw:unknown):unknown{
  if(!object(raw)||!Array.isArray(raw.content))throw new StepError('Invalid MCP result');
  if(raw.isError===true)throw new StepError('MCP tool reported failure');
  if(raw.structuredContent!==undefined){
    const extra=raw.content.filter(v=>!(object(v)&&v.type==='text'&&isDeepStrictEqual(textValue(v),raw.structuredContent)));
    return extra.length?{structuredContent:raw.structuredContent,content:extra}:raw.structuredContent;
  }
  if(raw.content.length===1)return textValue(raw.content[0]);
  return raw.content.map(textValue);
}
export function privateMcp(url:string,token:string,signal:AbortSignal,deadline:number){
  let client:Client|undefined;
  const remaining=()=>Math.max(1,deadline-Date.now());
  const call:McpCall=async(name,args)=>{
    try{
      signal.throwIfAborted();
      if(!client){
        client=new Client({name:'switchboard-multi-step',version:'0.1.0'});
        const transport=new StreamableHTTPClientTransport(new URL(url),{
          requestInit:{headers:{Authorization:'Bearer '+token,'X-Switchboard-Tool-Mode':'direct'}},
          fetch: (input,init)=>fetch(input,{...init,redirect:'error',signal:AbortSignal.any([signal,...(init?.signal?[init.signal]:[])])})
        });
        await client.connect(transport,{signal,timeout:Math.min(10000,remaining())});
      }
      const result=await client.callTool({name,arguments:args},undefined,{signal,timeout:remaining()});
      return normalizeMcp(result);
    }catch(error){
      if(signal.aborted)throw signal.reason;
      if(error instanceof StepError)throw error;
      throw new StepError('MCP call failed or outcome unconfirmed');
    }
  };
  return {call,close:async()=>{if(client)await client.close();}};
}
