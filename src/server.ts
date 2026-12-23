import {configuredEconomics,economicsCalculatorShape} from './src/usage/usage-calculator.js';
import {createAuthStore} from './src/connections/connection-auth-store.js';
import {usageReader} from './src/usage/usage-report.js';
import {analyticsMaintenance} from './src/usage/usage-facts.js';
import {usageStorage,executionShape,observationShape,observationReadShape,sessionQueryShape} from './src/usage/usage-storage.js';
import express,{type ErrorRequestHandler} from 'express';
import {requiredEnv,attemptShape as attempt,payload,type Attempt,type Payload} from './src/common/contracts.js';
import type {CommandResponse,SendOptions} from 'pg-boss';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {databaseConfig,safeError,QueueError} from './src/common/db-config.js';
import {artifactShape,getJobArtifact} from './src/tasks/job-artifacts.js';
import {validateDefinition,DefinitionError} from './src/tasks/definition.js';
import {scheduleControl,taskQueue} from './src/tasks/schedule-control.js';
import {jobListShape,listJobs,getJob} from './src/tasks/job-query.js';
import {operatorApi} from './src/api/operator-api.js';
import {claimBlockReason} from './src/tasks/claim-gate.js';
import {authoringDefinition,authoringInstructions} from './src/tasks/authoring.js';
import {searchShape,searchExecutionTools,preflightDefinition} from './src/tasks/execution-catalog.js';
import {llmMetadata,profileListShape,profileCreateShape,profileUpdateShape,idShape,connectionListShape,resolveProfileShape,assignmentShape,withLlmMetadata,connectionStatusShape,connectionPricingShape,validatePricingShape,pricingSchema} from './src/connections/llm-profiles.js';

function secret(name:string) {
  const value = readFileSync(requiredEnv(name), 'utf8').trim();
  if (value.length < 32) throw new Error('Missing or weak secret: '+name);
  return value;
}
const fatal=(error:unknown):never=>{console.error('Tasks startup/runtime:',safeError(error));process.exit(1);};
process.on('unhandledRejection',fatal);
process.on('uncaughtException',fatal);
const token=secret('MCP_TOKEN_FILE'),executorToken=secret('EXECUTOR_TOKEN_FILE'),adminToken=secret('ADMIN_TOKEN_FILE');
if(new Set([token,executorToken,adminToken]).size!==3)fatal(Error('MCP, Executor and admin credentials must differ'));
let boss!:PgBoss;
const queue = taskQueue;
try{
  boss=new PgBoss({...databaseConfig(),schedule:true,supervise:true,migrate:true});
  boss.on('error',error=>console.error('pg-boss:',safeError(error)));
  await boss.start();
  await boss.createQueue(queue,{retryLimit:0,heartbeatSeconds:600,expireInSeconds:3600,retentionSeconds:86400,deleteAfterSeconds:604800});
}catch(error){fatal(error);}
const schedules=scheduleControl(boss);
try{await schedules.init();}catch(error){fatal(error);}
const llm=llmMetadata(boss.getDb());
try{await llm.init();}catch(error){fatal(error);}
const usage=usageStorage(boss.getDb());
try{await usage.init();}catch(error){fatal(error);}
const analytics=analyticsMaintenance(boss.getDb());
await analytics.start();
const opts = {
  priority: z.number().int().min(0).max(100).default(0).describe('Job priority; larger values are preferred'),
  retry_limit: z.number().int().min(0).max(10).default(0).describe('Additional attempts after failure; use only for safe-to-repeat side effects'),
  heartbeat_seconds: z.number().int().min(10).max(86400).optional().describe('Heartbeat timeout in seconds; queue default 600'),
  expire_in_seconds: z.number().int().min(10).max(1209600).optional().describe('Job expiry in seconds; queue default 3600'),
  retention_seconds: z.number().int().min(1).max(1209600).optional().describe('Retention for queued Jobs in seconds; queue default 86400')
};
const jobOptions = (a:z.infer<z.ZodObject<typeof opts>>):SendOptions => ({
  priority: a.priority, retryLimit: a.retry_limit,
  ...(a.heartbeat_seconds === undefined ? {} : {heartbeatSeconds:a.heartbeat_seconds}),
  ...(a.expire_in_seconds === undefined ? {} : {expireInSeconds:a.expire_in_seconds}),
  ...(a.retention_seconds === undefined ? {} : {retentionSeconds:a.retention_seconds})
});
const definitionShape={...assignmentShape,definition:authoringDefinition,input:z.record(z.unknown()).default({}).describe('Initial current value for each Job')};
function jobData(a:{definition:Payload,input:Payload,llm_profile_id?:string,llm_profile?:string}){
  try{validateDefinition(a.definition);}catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
  return {definition:a.definition,input:a.input,...(a.llm_profile_id===undefined?{}:{llm_profile_id:a.llm_profile_id}),...(a.llm_profile===undefined?{}:{llm_profile:a.llm_profile})};
}
const reply = (value:unknown) => ({content:[{type:'text' as const,text:JSON.stringify(value)}]});
const taskIdShape = z.string().min(1).max(100);
const taskTextShape={title:z.string().trim().min(1).max(160).nullable().optional(),description:z.string().trim().min(1).max(1000).nullable().optional()};
function taskText(data:unknown){
  const parsed=z.object(taskTextShape).safeParse(data??{});
  return parsed.success?Object.fromEntries(Object.entries(parsed.data).filter(([,v])=>typeof v==='string')):{};
}
type TaskRow=NonNullable<Awaited<ReturnType<typeof schedules.getTask>>>;
const taskMetadata=({task_id,cron,timezone,paused,createdOn,updatedOn,pausedAt,data}:TaskRow)=>
  ({task_id,cron,timezone,paused,createdOn,updatedOn,pausedAt,...taskText(data)});
function taskDetail(task:TaskRow|null){
  if(!task)return null;
  const data=task.data as {definition?:unknown;input?:unknown;llm_profile_id?:unknown;llm_profile?:unknown}|null;
  const options=task.options;
  return {...task,config:{
    task_id:task.task_id,cron:task.cron,timezone:task.timezone??undefined,...taskText(data),
    definition:data?.definition,input:data?.input,...(data?.llm_profile_id===undefined?{}:{llm_profile_id:data.llm_profile_id}),...(data?.llm_profile===undefined?{}:{llm_profile:data.llm_profile}),missed:options?.missed,
    priority:options?.priority,retry_limit:options?.retryLimit,
    heartbeat_seconds:options?.heartbeatSeconds,expire_in_seconds:options?.expireInSeconds,
    retention_seconds:options?.retentionSeconds
  }};
}
const applyAttemptCommand = async (fn:(name:string,id:{id:string,retryCount:number},data?:object)=>Promise<CommandResponse>, a:Attempt, data?:object) => {
  const result = await fn(queue, {id:a.id,retryCount:a.retry_count}, ...(data === undefined ? [] : [data]));
  if (result.affected !== 1) throw new QueueError('Attempt not accepted');
  return result;
};
const completeShape={...attempt,result:payload.default({})};
const failShape={...attempt,error:z.string().min(1)};
const heartbeatJob=(a:Attempt)=>applyAttemptCommand((name,id)=>boss.touch(name,id),a);
const completeJob=(a:Attempt & {result:Payload})=>applyAttemptCommand(boss.complete.bind(boss),a,a.result);
const failJob=(a:Attempt & {error:string})=>applyAttemptCommand(boss.fail.bind(boss),a,{error:a.error});
const claimJob=async()=>{
  if(claimBlockReason())return {job:null};
  const [j]=await boss.fetch<Payload>(queue,{batchSize:1,includeMetadata:true});
  return {job:j?{id:j.id,retry_count:j.retryCount,data:j.data,priority:j.priority,heartbeat_seconds:j.heartbeatSeconds,started_on:j.startedOn,expire_in_seconds:j.expireInSeconds}:null};
};
function createServer() {
  const s = new McpServer({name:'switchboard-tasks',version:'0.1.0'});
  const tool = <S extends z.ZodRawShape>(name:string, description:string, inputSchema:S, readOnlyHint:boolean, fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>|unknown) =>
    s.registerTool<z.ZodRawShape,z.ZodRawShape>(name,{description,inputSchema,annotations:{readOnlyHint,destructiveHint:!readOnlyHint}},async (a:unknown)=>{
      try { return reply(await fn(z.object(inputSchema).parse(a))); }
      catch(e) { return {isError:true,content:[{type:'text' as const,text:safeError(e)}]}; }
    });
  tool('calculate_usage_economics','Estimate consumption using current configured Connection tariffs and identical normalized tokens. Input excludes cached tokens; output includes reasoning. Null means unknown. Independent daily budgets and currencies are not summed.',economicsCalculatorShape,true,a=>configuredEconomics(a,llm.listConnections));
  tool('get_usage_observations','Read original provider usage observations for research. Use filters and small pages; observations are snapshots, not deltas.',observationReadShape,true,a=>usage.listProviderObservations(a));
  tool('preview_schedule','Preview future occurrences without creating a schedule.',{cron:z.string().min(1),timezone:z.string().default('UTC'),count:z.number().int().min(1).max(20).default(5)},true,async a=>({occurrences:boss.previewSchedule(a.cron,{tz:a.timezone,count:a.count})}));
  tool('list_jobs','List recent job executions, newest first. Use get_job for full results.',jobListShape,true,a=>listJobs(boss,a));
  tool('get_job_artifact','Read an agent step artifact or native Codex session history. attempt_index starts at 0; omitted selects the latest recorded attempt. step_index is the zero-based Definition step index. Paginate by line and line_byte_offset.',artifactShape,true,a=>getJobArtifact(a,async id=>!!await boss.getJobById(queue,id)));
  tool('list_llm_profiles','Find reusable LLM Profiles by name or intended use. Archived profiles are excluded by default. IDs are stable; status is advisory. Choose profiles according to privacy of the data and cost model.',profileListShape,true,async a=>{const page=await llm.listProfiles(a);return {...page,profiles:page.profiles.map(p=>{const cost=String(p.cost_model??'unknown'),privacy=String(p.privacy??'unknown');const costs:Record<string,string>={'pay-per-use':'Pay per use — consumes paid usage.','quota':'Quota — consumes a limited allowance; overage charges may apply.','self-hosted':'Self-hosted — consumes own compute resources.'};const policies:Record<string,string>={'local':'Local — inference on private infrastructure; tools may still send data externally.','private-cloud':'Private cloud — external provider without general model training; retention policies apply.','data-sharing':'Data sharing — data may be used for model training; use only public or non-sensitive information.'};return {...p,cost_model:cost,privacy,description:String(p.description)+'\nCost model: '+(costs[cost]??'Unknown — cost policy unspecified.')+'\nPrivacy: '+(policies[privacy]??'Unknown — do not assume confidentiality.')};})};});
  tool('get_llm_profile','Read one LLM Profile by ID, including archived profiles.',idShape,true,async a=>({profile:await llm.getProfile(a.id)}));
  tool('create_llm_profile','Create an active LLM Profile using an existing Connection and explicit model and effort.',profileCreateShape,false,async a=>({profile:await llm.createProfile(a)}));
  tool('update_llm_profile','Update an active LLM Profile by ID; previous execution facts are unaffected.',profileUpdateShape,false,async a=>({profile:await llm.updateProfile(a)}));
  tool('archive_llm_profile','Archive a non-default profile. Existing assignments remain usable, new assignments will not be allowed.',idShape,false,async a=>({profile:await llm.archiveProfile(a.id)}));
  tool('set_default_llm_profile','Set the global default to an active LLM Profile.',idShape,false,async a=>({profile:await llm.setDefault(a.id)}));
  tool('validate_connection_pricing','Validate non-secret Connection pricing before saving. Rates are per million tokens; null clears pricing.',validatePricingShape,true,async a=>{
    const result=pricingSchema.nullable().safeParse(a.pricing);
    return result.success?{valid:true,pricing:result.data}:{valid:false,issues:result.error.issues};
  });
  tool('set_connection_pricing','Replace only the selected Connection pricing configuration. Read existing pricing with list_connections before editing; null clears pricing. Historical estimates use current tariffs.',connectionPricingShape,false,async a=>({connection:await llm.setConnectionPricing(a)}));
  tool('list_connections','List sanitized LLM Connection metadata; never returns credentials.',connectionListShape,true,a=>llm.listConnections(a));
  tool('instructions','Read versioned Task authoring instructions and examples.',{},true,authoringInstructions);
  tool('search_execution_tools','Read execution-profile direct MCP metadata, not execution permission. Search/list by query or retrieve exact name and schema.',searchShape,true,a=>searchExecutionTools(a));
  tool('validate_definition','Validate local structure and advisory execution-profile preflight. valid alone is not an execution guarantee. Read tasks_instructions and tasks_search_execution_tools.',{definition:authoringDefinition,...assignmentShape,task_id:taskIdShape.optional()},true,async a=>{
    try{
      const definition=validateDefinition(a.definition);
      const current=a.task_id?await schedules.getTask(a.task_id):null;
      if(a.task_id&&!current)throw new QueueError('Unknown Task');
      const reference_validation=await llm.diagnoseReferences({definition,...(a.llm_profile_id===undefined?{}:{llm_profile_id:a.llm_profile_id}),...(a.llm_profile===undefined?{}:{llm_profile:a.llm_profile})},current?.data);
      return {valid:true,reference_validation,preflight:await preflightDefinition(definition)};
    }
    catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
  });
  tool('create_job','Enqueue one Job after local validation. Read tasks_instructions and tasks_search_execution_tools; use validate_definition first for advisory preflight.',{...definitionShape,...opts},false,async a=>{
    const data=jobData(a);
    return withLlmMetadata(boss.getDb(),async conn=>{
      await llm.checkReferences(data,null,conn);
      const id=await boss.send(queue,data,{...jobOptions(a),db:conn});
      if(!id)throw new QueueError('Job not enqueued');return {job_id:id};
    });
  });
  tool('upsert_task','Create or fully replace a recurring Task; paused state is preserved. Use explicit timezone (UTC default), missed=skip or once. Read tasks_instructions and tasks_search_execution_tools; validate_definition provides advisory preflight.',{task_id:taskIdShape,cron:z.string().min(1),timezone:z.string().default('UTC'),missed:z.enum(['skip','once']).default('skip').describe('Skip missed occurrences or enqueue one catch-up; paused time is not replayed'),...definitionShape,...opts,...taskTextShape},false,async a=>{
    const data={...jobData(a),task_id:a.task_id,...(a.title===undefined?{}:{title:a.title}),...(a.description===undefined?{}:{description:a.description})};
    return {task:taskDetail(await schedules.upsertTask(a.task_id,a.cron,data,{...jobOptions(a),key:a.task_id,tz:a.timezone,missed:a.missed},(conn,current)=>llm.checkReferences(data,current?.data,conn)))};
  });
  tool('delete_task','Delete a Task schedule; generated Jobs are unaffected.',{task_id:taskIdShape},false,async a=>{return schedules.deleteTask(a.task_id);});
  tool('list_tasks','List compact Task metadata only. Use get_task for full detail or include_definition=true for the legacy full-list response.',{include_definition:z.boolean().default(false)},true,async a=>{
    const tasks=await schedules.listTasks();
    return {tasks:a.include_definition?tasks:tasks.map(taskMetadata)};
  });
  tool('get_task','Read one Task schedule including task.config, ready to submit to upsert_task. Legacy data/options are retained.',{task_id:taskIdShape},true,async a=>({task:taskDetail(await schedules.getTask(a.task_id))}));
  tool('set_task_paused','Pause or resume scheduled Job creation. Existing Jobs are unaffected; resume does not catch up the paused period.',{task_id:taskIdShape,paused:z.boolean()},false,async a=>({task:taskDetail(await schedules.setTaskPaused(a.task_id,a.paused))}));
  tool('run_task','Enqueue a Job from the stored Task even when its schedule is paused.',{task_id:taskIdShape},false,a=>schedules.runTask(a.task_id));
  tool('get_job','Read a Job and result.',{job_id:z.string().uuid()},true,async a=>({job:await getJob(boss,a.job_id)}));
  return s;
}
const authStore=createAuthStore();
const app=express();
app.disable('x-powered-by');
let stopping=false;
app.get('/health',async(_req,res)=>{
  if(stopping)return res.status(503).json({ok:false});
  try {await boss.getSchedules(queue);res.json({ok:true});}
  catch {res.status(503).json({ok:false});}
});
const authorize=(credential:string):express.RequestHandler=>(req,res,next)=>{
  const supplied=Buffer.from(req.get('authorization')??'');
  const expected=Buffer.from('Bearer '+credential);
  if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return res.status(401).json({error:'Unauthorized'});
  if(stopping)return res.status(503).end();
  next();
};
app.use('/internal/ui',authorize(adminToken),express.json({limit:'1mb'}),operatorApi(boss,schedules,usageReader(boss.getDb(),analytics),llm,authStore));
app.use('/mcp',authorize(token));
app.post('/mcp',express.json({limit:'1mb'}),async(req,res)=>{
  const s=createServer();
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  res.on('close',()=>{void s.close().catch(()=>{});});
  try {await s.connect(transport);await transport.handleRequest(req,res,req.body);}
  catch(e){console.error('MCP:',safeError(e));if(!res.headersSent)res.status(500).json({jsonrpc:'2.0',id:null,error:{code:-32603,message:'Internal error'}});}
});
app.all('/mcp',(_req,res)=>res.status(405).end());
// Executor routes use dedicated credentials; no MCP or admin dispatch.
app.use('/executor',authorize(executorToken));
// Readiness authenticates and checks the live queue without claiming a Job.
app.get('/executor/health',async(_req,res)=>{
  try{await boss.getSchedules(queue);res.json({ok:true});}
  catch{res.status(503).json({ok:false});}
});
const executorRoute=<S extends z.ZodRawShape>(path:string,shape:S,fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>,strict=false)=>{
  app.post('/executor/'+path,express.json({limit:'1mb'}),async(req,res)=>{
    const schema=z.object(shape);
    const parsed=(strict?schema.strict():schema).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:'Invalid request'});
    try{res.json(await fn(parsed.data));}
    catch(e){res.status(e instanceof QueueError?409:503).json({error:safeError(e)});}
  });
};
executorRoute('llm/resolve',resolveProfileShape,a=>llm.resolve(a),true);
executorRoute('llm/connections',connectionListShape,a=>llm.listConnections(a),true);
executorRoute('llm/connection',idShape,a=>llm.getConnection(a.id),true);
executorRoute('llm/status',connectionStatusShape,a=>llm.setConnectionStatus(a),true);
executorRoute('llm/auth/poll',{},async()=>authStore.poll(),true);
executorRoute('llm/auth/current',{id:z.string().uuid()},async a=>({current:authStore.isCurrent(a.id)}),true);
executorRoute('llm/auth/ack',{id:z.string().uuid()},async a=>({acknowledged:authStore.acknowledge(a.id)}),true);
executorRoute('llm/auth/delete',{...idShape,command_id:z.string().uuid()},async a=>{
  if(!authStore.isDeleteCurrent(a.id,a.command_id))throw new QueueError('Deletion command unavailable');
  return llm.deleteConnection(a.id);
},true);
executorRoute('llm/auth/state',{
  connection_id:z.string().uuid(),
  command_id:z.string().uuid(),
  status:z.object({
    state:z.enum(['starting','waiting','connected','failed','cancelling','confirming','cancelled']),
    verification_url:z.literal('https://auth.openai.com/codex/device').optional(),
    user_code:z.string().regex(/^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/).optional(),
    error:z.string().max(200).optional(),
  }).strict(),
},async a=>{
  const {state}=a.status;
  authStore.report(a.connection_id,a.command_id,state==='waiting'?a.status:{state,...(a.status.error?{error:a.status.error}:{})});
  return {ok:true};
},true);
executorRoute('claim',{},claimJob);
executorRoute('heartbeat',attempt,heartbeatJob);
executorRoute('complete',completeShape,completeJob);
executorRoute('fail',failShape,failJob);
executorRoute('usage/execution',executionShape,a=>usage.recordAgentExecution(a));
executorRoute('usage/observation',observationShape,a=>usage.recordProviderObservation(a));
executorRoute('usage/sessions',sessionQueryShape,a=>usage.listSessionsForUsagePolling(a));
const rejectRequest:ErrorRequestHandler=(_error,_req,res,_next)=>{console.error('Tasks request rejected');if(!res.headersSent)res.status(400).json({error:'Invalid request'});};
app.use(rejectRequest);
const http=app.listen(8776,'0.0.0.0',()=>{
  console.log('Tasks MCP ready; job claims:',claimBlockReason()||'enabled');
});
async function stop(){
  if(stopping)return;
  stopping=true;
  try {await new Promise(resolve=>http.close(resolve));await analytics.stop();await boss.stop();process.exit(0);}
  catch(e){fatal(e);}
}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
