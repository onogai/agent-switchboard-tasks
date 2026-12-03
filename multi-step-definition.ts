import {validate,type Specification} from '@openworkflowspec/sdk';
import {Ajv} from 'ajv';
import {buildCodexToolOverrides} from './codex-tool-overrides.js';

export type Definition=Specification.Workflow;
export type JsonObject=Record<string,unknown>;
export class DefinitionError extends Error {}
export class StepError extends Error {}
export function object(value:unknown):value is JsonObject{
  return typeof value==='object'&&value!==null&&!Array.isArray(value);
}
function reject(path:string,message:string):never{throw new DefinitionError(path+': '+message);}
function fields(value:unknown,allowed:string[],path:string):JsonObject{
  if(!object(value))reject(path,'expected object');
  if(Object.keys(value).some(k=>!allowed.includes(k)))reject(path,'unsupported property');
  return value;
}
export function expression(value:string):string|undefined{
  if(!value.startsWith('${'))return undefined;
  if(!value.endsWith('}')||!value.slice(2,-1).trim())throw new DefinitionError('Invalid expression delimiters');
  return value.slice(2,-1).trim();
}
function template(value:unknown,path:string){
  if(typeof value==='string'){try{expression(value);}catch{reject(path,'invalid expression delimiters');}}
  else if(Array.isArray(value))value.forEach((v,i)=>template(v,path+'.'+i));
  else if(object(value))for(const v of Object.values(value))template(v,path);
}
function transform(value:unknown,path:string){
  if(typeof value==='string'){
    try{if(!expression(value))reject(path,'expected strict jq expression');}catch{reject(path,'expected strict jq expression');}
  }else if(!object(value))reject(path,'expected object or expression');
  template(value,path);
}
export function outputValidator(value:unknown,path:string){
  const schema=fields(value,['format','document'],path);
  if((schema.format!==undefined&&schema.format!=='json')||!object(schema.document))reject(path,'expected inline JSON schema');
  try{return new Ajv({strict:true,addUsedSchema:false}).compile(schema.document);}
  catch{reject(path,'invalid or unsupported inline JSON schema');}
}
export type AgentConfig={
  instructions:string;input?:unknown;enabled_tools:string[];
  model?:string;reasoning_effort?:string;session_mode?:'fresh';file_artifacts?:boolean;
};
function agentConfig(value:unknown,path:string):AgentConfig{
  const args=fields(value,['instructions','input','enabled_tools','model','reasoning_effort','session_mode','file_artifacts'],path);
  if(typeof args.instructions!=='string'||!args.instructions.trim())reject(path+'.instructions','expected nonempty instructions');
  if(!Array.isArray(args.enabled_tools))reject(path+'.enabled_tools','expected explicit tool allowlist');
  try{buildCodexToolOverrides(args.enabled_tools);}catch{reject(path+'.enabled_tools','invalid or unsupported tool allowlist');}
  if(args.model!==undefined&&(typeof args.model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(args.model)))reject(path+'.model','expected model identifier');
  if(args.reasoning_effort!==undefined&&(typeof args.reasoning_effort!=='string'||!['none','minimal','low','medium','high','xhigh'].includes(args.reasoning_effort)))reject(path+'.reasoning_effort','unsupported reasoning effort');
  if(args.session_mode!==undefined&&args.session_mode!=='fresh')reject(path+'.session_mode','only fresh sessions are supported');
  if(args.file_artifacts!==undefined&&typeof args.file_artifacts!=='boolean')reject(path+'.file_artifacts','expected boolean');
  if('input' in args)template(args.input,path+'.input');
  return args as AgentConfig;
}
export function validateDefinition(raw:unknown):Definition{
  const d=fields(raw,['document','do'],'definition');
  try{validate('Workflow',d as unknown as Definition);}
  catch{reject('definition','OWS schema validation failed');}
  const definition=d as unknown as Definition;
  if(definition.document.dsl!=='1.0.3')reject('document.dsl','expected 1.0.3');
  if(!definition.do.length)reject('do','at least one step required');
  const names=new Set<string>();
  for(const [index,item] of definition.do.entries()){
    const entries=Object.entries(item);
    const path='do.'+index;
    if(entries.length!==1)reject(path,'expected one named step');
    const [name,step]=entries[0];
    if(names.has(name))reject(path,'duplicate step name');
    names.add(name);
    fields(step,['call','with','set','if','input','output','export'],path);
    if(step.if!==undefined){
      if(typeof step.if!=='string'||!expression(step.if))reject(path+'.if','expected strict jq expression');
    }
    if(step.input!==undefined){
      const input=fields(step.input,['from'],path+'.input');
      if(!('from' in input))reject(path+'.input','missing from');
      transform(input.from,path+'.input.from');
    }
    if(step.output!==undefined){
      const output=fields(step.output,['as','schema'],path+'.output');
      if('as' in output)transform(output.as,path+'.output.as');
      if('schema' in output)outputValidator(output.schema,path+'.output.schema');
    }
    if(step.export!==undefined){
      const exp=fields(step.export,['as'],path+'.export');
      if(!('as' in exp))reject(path+'.export','missing as');
      transform(exp.as,path+'.export.as');
    }
    if('set' in step){
      if('call' in step||'with' in step)reject(path,'set cannot be combined with call');
      if(!object(step.set)&&(typeof step.set!=='string'||!expression(step.set)))reject(path+'.set','expected object or expression');
      template(step.set,path+'.set');
      continue;
    }
    if(step.call==='switchboard.agent'){
      agentConfig(step.with,path+'.with');
      if(!step.output?.schema)reject(path+'.output.schema','agent requires inline JSON schema');
      if(step.output.as!==undefined)reject(path+'.output.as','transform agent output in a subsequent set step');
      const schema=step.output.schema as {document?:JsonObject};
      if(schema.document?.type!=='object')reject(path+'.output.schema','agent output must be a JSON object');
      continue;
    }
    if(step.call==='switchboard.convert_html'){
      const args=fields(step.with,['html','mode'],path+'.with');
      if(typeof args.html!=='string')reject(path+'.with.html','expected HTML string or expression');
      if(args.mode!=='markdown'&&args.mode!=='text')reject(path+'.with.mode','expected markdown or text');
      template(args.html,path+'.with.html');
      continue;
    }
    if(step.call!=='switchboard.mcp')reject(path+'.call','unsupported binding; expected switchboard.mcp, switchboard.agent or switchboard.convert_html');
    const args=fields(step.with,['name','arguments'],path+'.with');
    if(typeof args.name!=='string'||!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(args.name))reject(path+'.with.name','expected static MCP tool name');
    if(!object(args.arguments)&&(typeof args.arguments!=='string'||!expression(args.arguments)))reject(path+'.with.arguments','expected object or expression');
    template(args.arguments,path+'.with.arguments');
  }
  return definition;
}
