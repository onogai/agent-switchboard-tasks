import {validate,type Specification} from '@openworkflowspec/sdk';
import {Ajv} from 'ajv';
import {buildCodexToolOverrides} from '../execution/codex-tool-overrides.js';

export type Definition=Specification.Workflow;
export type JsonObject=Record<string,unknown>;
export class DefinitionError extends Error {}
export class StepError extends Error {}
export function isJsonObject(value:unknown):value is JsonObject{
  return typeof value==='object'&&value!==null&&!Array.isArray(value);
}
function reject(path:string,message:string):never{throw new DefinitionError(path+': '+message);}
function validateFields(value:unknown,allowed:string[],path:string):JsonObject{
  if(!isJsonObject(value))reject(path,'expected object');
  for(const key of Object.keys(value))if(!allowed.includes(key))reject(path+'.'+key,'unsupported property');
  return value;
}
export function expression(value:string):string|undefined{
  if(!value.startsWith('${'))return undefined;
  if(!value.endsWith('}')||!value.slice(2,-1).trim())throw new DefinitionError('Invalid expression delimiters');
  return value.slice(2,-1).trim();
}
function validateTemplate(value:unknown,path:string){
  if(typeof value==='string'){try{expression(value);}catch{reject(path,'invalid expression delimiters');}}
  else if(Array.isArray(value))value.forEach((v,i)=>validateTemplate(v,path+'.'+i));
  else if(isJsonObject(value))for(const [key,v] of Object.entries(value))validateTemplate(v,path+'.'+key);
}
function strictExpression(value:unknown,path:string):boolean{
  if(typeof value!=='string')return false;
  try{return expression(value)!==undefined;}catch{reject(path,'invalid expression delimiters; use ${ jq }');}
}
function validateTransform(value:unknown,path:string){
  if(typeof value==='string'){
    if(!strictExpression(value,path))reject(path,'expected strict jq expression');
  }else if(!isJsonObject(value))reject(path,'expected object or expression');
  validateTemplate(value,path);
}
export function compileOutputValidator(value:unknown,path:string){
  const schema=validateFields(value,['format','document'],path);
  if((schema.format!==undefined&&schema.format!=='json')||!isJsonObject(schema.document))reject(path,'expected inline JSON schema');
  try{return new Ajv({strict:true,addUsedSchema:false}).compile(schema.document);}
  catch{reject(path,'invalid or unsupported inline JSON schema');}
}
export const llmProfileIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type AgentConfig={
  instructions:string;input?:unknown;enabled_tools:string[];
  llm_profile_id?:string;
  llm_profile?:string;
};
function validateAgentConfig(value:unknown,path:string):AgentConfig{
  if(isJsonObject(value))for(const key of ['model','reasoning_effort'])if(Object.hasOwn(value,key))reject(path+'.'+key,'legacy inline LLM setting; remove and assign an llm_profile_id');
  const args=validateFields(value,['instructions','input','enabled_tools','llm_profile_id','llm_profile'],path);
  if(typeof args.instructions!=='string'||!args.instructions.trim())reject(path+'.instructions','expected nonempty instructions');
  if(!Array.isArray(args.enabled_tools))reject(path+'.enabled_tools','expected explicit tool allowlist');
  try{buildCodexToolOverrides(args.enabled_tools);}catch{reject(path+'.enabled_tools','invalid or unsupported tool allowlist');}
  if(Object.hasOwn(args,'llm_profile_id')&&(typeof args.llm_profile_id!=='string'||!llmProfileIdPattern.test(args.llm_profile_id)))reject(path+'.llm_profile_id','expected literal profile UUID');
  if(Object.hasOwn(args,'llm_profile')&&(typeof args.llm_profile!=='string'||!args.llm_profile.trim()||args.llm_profile.length>120||args.llm_profile.includes('${')))reject(path+'.llm_profile','expected literal profile name');
  if(Object.hasOwn(args,'llm_profile')&&Object.hasOwn(args,'llm_profile_id'))reject(path+'.llm_profile','specify name or UUID, not both');
  if('input' in args)validateTemplate(args.input,path+'.input');
  return args as AgentConfig;
}
export function validateDefinition(raw:unknown):Definition{
  const d=validateFields(raw,['document','do'],'definition');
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
    validateFields(step,['call','with','set','if','input','output','export'],path);
    if(step.if!==undefined){
      if(!strictExpression(step.if,path+'.if'))reject(path+'.if','expected strict jq expression');
    }
    if(step.input!==undefined){
      const input=validateFields(step.input,['from'],path+'.input');
      if(!('from' in input))reject(path+'.input','missing from');
      validateTransform(input.from,path+'.input.from');
    }
    if(step.output!==undefined){
      const output=validateFields(step.output,['as','schema'],path+'.output');
      if('as' in output)validateTransform(output.as,path+'.output.as');
      if('schema' in output)compileOutputValidator(output.schema,path+'.output.schema');
    }
    if(step.export!==undefined){
      const exp=validateFields(step.export,['as'],path+'.export');
      if(!('as' in exp))reject(path+'.export','missing as');
      validateTransform(exp.as,path+'.export.as');
    }
    if('set' in step){
      if('call' in step||'with' in step)reject(path,'set cannot be combined with call');
      if(!isJsonObject(step.set)&&!strictExpression(step.set,path+'.set'))reject(path+'.set','expected object or expression');
      validateTemplate(step.set,path+'.set');
      continue;
    }
    if(step.call==='switchboard.agent'){
      validateAgentConfig(step.with,path+'.with');
      if(!step.output?.schema)reject(path+'.output.schema','agent requires inline JSON schema');
      if(step.output.as!==undefined)reject(path+'.output.as','transform agent output in a subsequent set step');
      const schema=step.output.schema as {document?:JsonObject};
      if(schema.document?.type!=='object')reject(path+'.output.schema','agent output must be a JSON object');
      continue;
    }
    if(step.call==='switchboard.convert_html'){
      const args=validateFields(step.with,['html','mode'],path+'.with');
      if(typeof args.html!=='string')reject(path+'.with.html','expected HTML string or expression');
      if(args.mode!=='markdown'&&args.mode!=='text')reject(path+'.with.mode','expected markdown or text');
      validateTemplate(args.html,path+'.with.html');
      continue;
    }
    if(step.call==='switchboard.compact_with_refs'||step.call==='switchboard.restore_from_refs'){
      const compact=step.call==='switchboard.compact_with_refs';
      const args=validateFields(step.with,compact?['data','types']:['data','refs','escape'],path+'.with');
      if(!Object.hasOwn(args,'data'))reject(path+'.with.data','missing data');
      validateTemplate(args.data,path+'.with.data');
      if(compact){
        if(args.types!==undefined&&(!Array.isArray(args.types)||args.types.some(t=>t!=='url')))reject(path+'.with.types','expected array of supported reference types');
      }else{
        if(!isJsonObject(args.refs)&&!strictExpression(args.refs,path+'.with.refs'))reject(path+'.with.refs','expected object or expression');
        validateTemplate(args.refs,path+'.with.refs');
        if(args.escape!==undefined&&args.escape!=='none'&&args.escape!=='html')reject(path+'.with.escape','expected none or html');
      }
      continue;
    }
    if(step.call!=='switchboard.mcp')reject(path+'.call','unsupported binding; expected switchboard.mcp, switchboard.agent, switchboard.convert_html, switchboard.compact_with_refs or switchboard.restore_from_refs');
    const args=validateFields(step.with,['name','arguments'],path+'.with');
    if(typeof args.name!=='string'||!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(args.name))reject(path+'.with.name','expected static MCP tool name');
    if(!isJsonObject(args.arguments)&&!strictExpression(args.arguments,path+'.with.arguments'))reject(path+'.with.arguments','expected object or expression');
    validateTemplate(args.arguments,path+'.with.arguments');
  }
  return definition;
}
