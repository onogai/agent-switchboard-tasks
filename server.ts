import {usageStorage,executionShape,observationShape,observationReadShape,sessionQueryShape} from './usage-storage.js';
import express,{type ErrorRequestHandler} from 'express';
import {requiredEnv,attemptShape as attempt,payload,type Attempt,type Payload} from './contracts.js';
import type {CommandResponse,SendOptions} from 'pg-boss';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { PgBoss } from 'pg-boss';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {databaseConfig,safeError,QueueError} from './db-config.js';
import {artifactShape,getJobArtifact} from './job-artifacts.js';
import {validateDefinition,DefinitionError} from './definition.js';
import {claimBlockReason} from './claim-gate.js';

function secret(name:string) {
  const value = readFileSync(requiredEnv(name), 'utf8').trim();
  if (value.length < 32) throw new Error('Missing or weak secret: '+name);
  return value;
}
const fatal=(error:unknown):never=>{console.error('Tasks startup/runtime:',safeError(error));process.exit(1);};
process.on('unhandledRejection',fatal);
process.on('uncaughtException',fatal);
const token=secret('MCP_TOKEN_FILE'),executorToken=secret('EXECUTOR_TOKEN_FILE');
if(new Set([token,executorToken]).size!==2)fatal(Error('MCP and Executor credentials must differ'));
let boss!:PgBoss;
const queue = 'tasks3'; // persisted identity; do not rename
try{
  boss=new PgBoss({...databaseConfig(),schedule:true,supervise:true,migrate:true});
  boss.on('error',error=>console.error('pg-boss:',safeError(error)));
  await boss.start();
  // Refuse to strand remaining legacy work. Do not delete historical Jobs or queues.
  if((await boss.getSchedules('tasks2')).length)throw new QueueError('Remove legacy schedules before upgrading');
  const pending=await boss.getDb().executeSql("SELECT 1 FROM pgboss.job WHERE name='tasks2' AND state IN ('created','retry','active') LIMIT 1");
  if(pending.rows.length)throw new QueueError('Drain legacy Jobs before upgrading');
  await boss.createQueue(queue,{retryLimit:0,heartbeatSeconds:600,expireInSeconds:3600,retentionSeconds:86400,deleteAfterSeconds:604800});
}catch(error){fatal(error);}
const usage=usageStorage(boss.getDb());
try{await usage.init();}catch(error){console.error('Usage schema initialization failed:',safeError(error));}
const opts = {
  priority: z.number().int().min(0).max(100).default(0),
  retry_limit: z.number().int().min(0).max(10).default(0),
  heartbeat_seconds: z.number().int().min(10).max(86400).optional(),
  expire_in_seconds: z.number().int().min(10).max(1209600).optional(),
  retention_seconds: z.number().int().min(1).max(1209600).optional()
};
const jobOptions = (a:z.infer<z.ZodObject<typeof opts>>):SendOptions => ({
  priority: a.priority, retryLimit: a.retry_limit,
  ...(a.heartbeat_seconds === undefined ? {} : {heartbeatSeconds:a.heartbeat_seconds}),
  ...(a.expire_in_seconds === undefined ? {} : {expireInSeconds:a.expire_in_seconds}),
  ...(a.retention_seconds === undefined ? {} : {retentionSeconds:a.retention_seconds})
});
const definitionShape={definition:payload,input:z.record(z.unknown()).default({})};
function jobData(a:{definition:Payload,input:Payload}){
  try{validateDefinition(a.definition);}catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
  return {definition:a.definition,input:a.input};
}
const reply = (value:unknown) => ({content:[{type:'text' as const,text:JSON.stringify(value)}]});
const taskIdShape = z.string().min(1).max(100);
function publicTask<T extends {key:string}>(schedule:T|null|undefined){
  if(!schedule)return null;
  const {key,...data}=schedule;
  return {task_id:key,...data};
}
function publicJob<T extends {id:string}>(job:T|null|undefined){
  if(!job)return null;
  const {id,...data}=job;
  return {job_id:id,...data};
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
  tool('get_usage_observations','Read original provider usage observations for research. Use filters and small pages; observations are snapshots, not deltas.',observationReadShape,true,a=>usage.listProviderObservations(a));
  tool('preview_schedule','Preview future occurrences without creating a schedule.',{cron:z.string().min(1),timezone:z.string().default('UTC'),count:z.number().int().min(1).max(20).default(5)},true,async a=>({occurrences:boss.previewSchedule(a.cron,{tz:a.timezone,count:a.count})}));
  tool('list_jobs','List recent job executions, newest first. Use get_job for full results.',{
    task_id:z.string().optional(),
    state:z.enum(['created','retry','active','completed','cancelled','failed']).optional(),
    created_from:z.string().datetime({offset:true}).optional(),
    created_to:z.string().datetime({offset:true}).optional(),
    limit:z.number().int().min(1).max(100).default(20),
    offset:z.number().int().min(0).max(2147483647).default(0)
  },true,async a=>{
    // pg-boss 12.40 findJobs is oldest-first and has no state/time-range filters.
    // Reuse its pool and pinned schema; filter/order/limit in PostgreSQL.
    const {rows}=await boss.getDb().executeSql(`
      SELECT id AS job_id, CASE WHEN jsonb_typeof(data->'task_id')='string' THEN data->>'task_id' END AS task_id,
        state, retry_count, created_on, started_on, completed_on
      FROM pgboss.job
      WHERE name=$1
        AND ($2::text IS NULL OR data->'task_id'=to_jsonb($2::text))
        AND ($3::pgboss.job_state IS NULL OR state=$3::pgboss.job_state)
        AND ($4::timestamptz IS NULL OR created_on >= $4::timestamptz)
        AND ($5::timestamptz IS NULL OR created_on < $5::timestamptz)
      ORDER BY created_on DESC,id DESC
      LIMIT $6 OFFSET $7
    `,[queue,a.task_id??null,a.state??null,a.created_from??null,a.created_to??null,a.limit+1,a.offset]);
    return {jobs:rows.slice(0,a.limit),next_offset:rows.length>a.limit?a.offset+a.limit:null};
  });
  tool('get_job_artifact','Read an agent step artifact or native Codex session history. attempt_index starts at 0; omitted selects the latest recorded attempt. step_index is the zero-based Definition step index. Paginate by line and line_byte_offset.',artifactShape,true,a=>getJobArtifact(a,async id=>!!await boss.getJobById(queue,id)));
  tool('validate_definition','Validate a Task Definition without enqueueing.',{definition:payload},true,a=>{
    try{validateDefinition(a.definition);}catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
    return {valid:true};
  });
  tool('create_job','Enqueue a Job.',{...definitionShape,...opts},false,async a=>{
    const id=await boss.send(queue,jobData(a),jobOptions(a));
    if(!id)throw new QueueError('Job not enqueued');return {job_id:id};
  });
  tool('upsert_task','Create or replace a Task schedule.',{task_id:taskIdShape,cron:z.string().min(1),timezone:z.string().default('UTC'),missed:z.enum(['skip','once']).default('skip'),...definitionShape,...opts},false,async a=>{
    await boss.schedule(queue,a.cron,{...jobData(a),task_id:a.task_id},{...jobOptions(a),key:a.task_id,tz:a.timezone,missed:a.missed});
    return {task:publicTask(await boss.getSchedule(queue,a.task_id))};
  });
  tool('delete_task','Delete a Task schedule; generated Jobs are unaffected.',{task_id:taskIdShape},false,async a=>{await boss.unschedule(queue,a.task_id);return {removed:true};});
  tool('list_tasks','List Task schedules.',{},true,async()=>({tasks:(await boss.getSchedules(queue)).map(publicTask)}));
  tool('get_task','Read one Task schedule.',{task_id:taskIdShape},true,async a=>({task:publicTask(await boss.getSchedule(queue,a.task_id))}));
  tool('get_job','Read a Job and result.',{job_id:z.string().uuid()},true,async a=>({job:publicJob(await boss.getJobById(queue,a.job_id))}));
  return s;
}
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
const executorRoute=<S extends z.ZodRawShape>(path:string,shape:S,fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>)=>{
  app.post('/executor/'+path,express.json({limit:'1mb'}),async(req,res)=>{
    const parsed=z.object(shape).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:'Invalid request'});
    try{res.json(await fn(parsed.data));}
    catch(e){res.status(e instanceof QueueError?409:503).json({error:safeError(e)});}
  });
};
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
  try {await new Promise(resolve=>http.close(resolve));await boss.stop();process.exit(0);}
  catch(e){fatal(e);}
}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
