import {operatorApi} from './operator-api.js';
import {scheduleControl} from './schedule-control.js';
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
import {queueBlock,claimBlockedPrefix} from './runtime-gate.js';
import {artifactShape,getJobArtifact} from './job-artifacts.js';
import {validateDefinition,DefinitionError} from './multi-step-definition.js';
import {multiStepBlock} from './runtime-gate.js';

function secret(name:string) {
  const value = readFileSync(requiredEnv(name), 'utf8').trim();
  if (value.length < 32) throw new Error('Missing or weak secret: '+name);
  return value;
}
const fatal=(error:unknown):never=>{console.error('Tasks startup/runtime:',safeError(error));process.exit(1);};
process.on('unhandledRejection',fatal);
process.on('uncaughtException',fatal);
const token=secret('MCP_TOKEN_FILE'),workerToken=secret('WORKER_TOKEN_FILE');
const multiStepToken=secret('MULTI_STEP_WORKER_TOKEN_FILE');
const adminToken=secret('ADMIN_TOKEN_FILE');
if(new Set([token,workerToken,multiStepToken,adminToken]).size!==4)fatal(Error('Tasks credentials must differ'));
let boss!:PgBoss;
const queue = 'tasks2'; // persisted identity; do not rename
const multiStepQueue = 'tasks3';
try{
  boss=new PgBoss({...databaseConfig(),schedule:true,supervise:true,migrate:true});
  boss.on('error',error=>console.error('pg-boss:',safeError(error)));
  await boss.start();
  await boss.createQueue(queue,{
    retryLimit:1,heartbeatSeconds:600,expireInSeconds:3600,
    retentionSeconds:86400,deleteAfterSeconds:604800
  });
  await boss.createQueue(multiStepQueue,{retryLimit:0,heartbeatSeconds:600,expireInSeconds:3600,retentionSeconds:86400,deleteAfterSeconds:604800});
}catch(error){fatal(error);}
const schedules=scheduleControl(boss);
try{await schedules.init();}catch(error){fatal(error);}
const usage=usageStorage(boss.getDb());
try{await usage.init();}catch(error){console.error('Usage schema initialization failed:',safeError(error));}
let lastBlock:string|null=null;
const requireClaim=()=>{
  const reason=queueBlock();
  if(reason!==lastBlock){
    if(reason)console.error('Queue claims blocked:',reason);
    else console.log('Queue claims enabled');
    lastBlock=reason;
  }
  if(reason)throw new QueueError(claimBlockedPrefix+reason);
};
const opts = {
  priority: z.number().int().min(0).max(100).default(0),
  retry_limit: z.number().int().min(0).max(10).default(1),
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
const multiOpts={...opts,retry_limit:z.number().int().min(0).max(10).default(0)};
const definitionShape={definition:payload,input:z.record(z.unknown()).default({})};
function multiData(a:{definition:Payload,input:Payload}){
  try{validateDefinition(a.definition);}catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
  return {definition:a.definition,input:a.input};
}
const reply = (value:unknown) => ({content:[{type:'text' as const,text:JSON.stringify(value)}]});
const key = z.string().min(1).max(100);
const settle = async (fn:(name:string,id:{id:string,retryCount:number},data?:object)=>Promise<CommandResponse>, a:Attempt, data?:object,queueName=queue) => {
  const result = await fn(queueName, {id:a.id,retryCount:a.retry_count}, ...(data === undefined ? [] : [data]));
  if (result.affected !== 1) throw new QueueError('Attempt not accepted');
  return result;
};
const claimJob = async()=>{
  requireClaim();
  const [j]=await boss.fetch<Payload>(queue,{batchSize:1,includeMetadata:true});
  return {job:j?{id:j.id,retry_count:j.retryCount,data:j.data,priority:j.priority,heartbeat_seconds:j.heartbeatSeconds,started_on:j.startedOn,expire_in_seconds:j.expireInSeconds}:null};
};
const completeShape={...attempt,result:payload.default({})};
const failShape={...attempt,error:z.string().min(1)};
const heartbeatJob=(a:Attempt)=>settle((name,id)=>boss.touch(name,id),a);
const completeJob=(a:Attempt & {result:Payload})=>settle(boss.complete.bind(boss),a,a.result);
const failJob=(a:Attempt & {error:string})=>settle(boss.fail.bind(boss),a,{error:a.error});
const claimMultiStep=async()=>{
  if(multiStepBlock())return {job:null};
  const [j]=await boss.fetch<Payload>(multiStepQueue,{batchSize:1,includeMetadata:true});
  return {job:j?{id:j.id,retry_count:j.retryCount,data:j.data,priority:j.priority,heartbeat_seconds:j.heartbeatSeconds,started_on:j.startedOn,expire_in_seconds:j.expireInSeconds}:null};
};
function createServer() {
  const s = new McpServer({name:'switchboard-tasks',version:'0.1.0'});
  const tool = <S extends z.ZodRawShape>(name:string, description:string, inputSchema:S, readOnlyHint:boolean, fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>|unknown) =>
    s.registerTool<z.ZodRawShape,z.ZodRawShape>(name,{description,inputSchema,annotations:{readOnlyHint,destructiveHint:!readOnlyHint}},async (a:unknown)=>{
      try { return reply(await fn(z.object(inputSchema).parse(a))); }
      catch(e) { return {isError:true,content:[{type:'text' as const,text:safeError(e)}]}; }
    });
  tool('create_job','Enqueue a standalone Job for execution by a worker.',{data:payload,...opts},false,async a=>{
    const id=await boss.send(queue,a.data,jobOptions(a));
    if(!id) throw new QueueError('Job not enqueued');
    return {id};
  });
  tool('upsert_task','Create or replace a scheduled Task that generates Jobs. missed=once coalesces scheduler downtime, not legacy merge_next.',{key,cron:z.string().min(1),timezone:z.string().default('UTC'),missed:z.enum(['skip','once']).default('skip'),data:payload,...opts},false,async a=>{
    return {task:await schedules.upsert(queue,a.key,a.cron,{...a.data,task_id:a.data.task_id??a.key},{...jobOptions(a),tz:a.timezone,missed:a.missed})};
  });
  tool('delete_task','Delete a scheduled Task; already generated Jobs are unaffected.',{key},false,async a=>{
    return schedules.remove(queue,a.key);
  });
  tool('get_usage_observations','Read original provider usage observations for research. Use filters and small pages; observations are snapshots, not deltas.',observationReadShape,true,a=>usage.observations(a));
  tool('list_tasks','List scheduled Task definitions.',{},true,async()=>({tasks:await schedules.list(queue)}));
  tool('get_task','Read one scheduled Task definition.',{key},true,async a=>({task:await schedules.get(queue,a.key)}));
  tool('preview_task','Preview future occurrences without creating a schedule.',{cron:z.string().min(1),timezone:z.string().default('UTC'),count:z.number().int().min(1).max(20).default(5)},true,async a=>({occurrences:boss.previewSchedule(a.cron,{tz:a.timezone,count:a.count})}));
  tool('claim_job','Claim one ready job; retain id and retry_count for all outcome calls.',{},false,claimJob);
  tool('heartbeat_job','Renew heartbeat for exact attempt, not absolute execution timeout.',attempt,false,heartbeatJob);
  tool('complete_job','Complete exact attempt with structured result.',completeShape,false,completeJob);
  tool('fail_job','Fail exact attempt, subject to retry policy.',failShape,false,failJob);
  tool('get_job','Read stored job metadata and result.',{id:z.string().uuid()},true,async a=>({job:await boss.getJobById(queue,a.id)}));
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
      SELECT id, CASE WHEN jsonb_typeof(data->'task_id')='string' THEN data->>'task_id' END AS task_id,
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
  tool('get_job_artifact','Read a Job attempt artifact or native Codex session history. Paginate by line and line_byte_offset.',artifactShape,true,a=>getJobArtifact(a,async id=>!!await boss.getJobById(queue,id)));
  tool('validate_definition','Validate a Multi-step Task Definition without enqueueing.',{definition:payload},true,a=>{
    try{validateDefinition(a.definition);}catch(e){if(e instanceof DefinitionError)throw new QueueError(e.message);throw e;}
    return {valid:true};
  });
  tool('create_multi_step_job','Enqueue a Multi-step Job.',{...definitionShape,...multiOpts},false,async a=>{
    const id=await boss.send(multiStepQueue,multiData(a),jobOptions(a));
    if(!id)throw new QueueError('Job not enqueued');return {id};
  });
  tool('upsert_multi_step_task','Create or replace a Multi-step schedule.',{key,cron:z.string().min(1),timezone:z.string().default('UTC'),missed:z.enum(['skip','once']).default('skip'),...definitionShape,...multiOpts},false,async a=>{
    return {task:await schedules.upsert(multiStepQueue,a.key,a.cron,{...multiData(a),task_id:a.key},{...jobOptions(a),tz:a.timezone,missed:a.missed})};
  });
  tool('delete_multi_step_task','Delete a Multi-step schedule; generated Jobs are unaffected.',{key},false,async a=>{return schedules.remove(multiStepQueue,a.key);});
  tool('list_multi_step_tasks','List Multi-step schedules.',{},true,async()=>({tasks:await schedules.list(multiStepQueue)}));
  tool('get_multi_step_task','Read one Multi-step schedule.',{key},true,async a=>({task:await schedules.get(multiStepQueue,a.key)}));
  tool('get_multi_step_job','Read a Multi-step Job and result.',{id:z.string().uuid()},true,async a=>({job:await boss.getJobById(multiStepQueue,a.id)??null}));
  tool('pause_task','Pause a schedule without interrupting existing Jobs.',{key},false,async a=>({task:await schedules.pause(queue,a.key)}));
  tool('resume_task','Resume a paused schedule without replaying missed occurrences.',{key},false,async a=>({task:await schedules.resume(queue,a.key)}));
  tool('run_task','Enqueue a manual Job from the stored schedule definition.',{key},false,async a=>schedules.runNow(queue,a.key));
  tool('pause_multi_step_task','Pause a schedule without interrupting existing Jobs.',{key},false,async a=>({task:await schedules.pause(multiStepQueue,a.key)}));
  tool('resume_multi_step_task','Resume a paused schedule without replaying missed occurrences.',{key},false,async a=>({task:await schedules.resume(multiStepQueue,a.key)}));
  tool('run_multi_step_task','Enqueue a manual Job from the stored schedule definition.',{key},false,async a=>schedules.runNow(multiStepQueue,a.key));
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
// Worker routes use dedicated credentials; no MCP or admin dispatch.
app.use('/worker',authorize(workerToken));
const workerRoute=<S extends z.ZodRawShape>(path:string,shape:S,fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>,prefix='/worker/')=>{
  app.post(prefix+path,express.json({limit:'1mb'}),async(req,res)=>{
    const parsed=z.object(shape).safeParse(req.body);
    if(!parsed.success)return res.status(400).json({error:'Invalid request'});
    try{res.json(await fn(parsed.data));}
    catch(e){res.status(e instanceof QueueError?409:503).json({error:safeError(e)});}
  });
};
workerRoute('claim',{},claimJob);
workerRoute('heartbeat',attempt,heartbeatJob);
workerRoute('complete',completeShape,completeJob);
workerRoute('fail',failShape,failJob);
app.use('/multi-step-worker',authorize(multiStepToken));
workerRoute('claim',{},claimMultiStep,'/multi-step-worker/');
workerRoute('heartbeat',attempt,a=>settle((name,id)=>boss.touch(name,id),a,undefined,multiStepQueue),'/multi-step-worker/');
workerRoute('complete',completeShape,a=>settle(boss.complete.bind(boss),a,a.result,multiStepQueue),'/multi-step-worker/');
workerRoute('fail',failShape,a=>settle(boss.fail.bind(boss),a,{error:a.error},multiStepQueue),'/multi-step-worker/');
for(const [kind,prefix] of [['legacy','/worker/'],['multistep','/multi-step-worker/']] as const){
  workerRoute('usage/execution',executionShape,a=>usage.execution(kind,a),prefix);
  workerRoute('usage/observation',observationShape,a=>usage.observation(kind,a),prefix);
  workerRoute('usage/sessions',sessionQueryShape,a=>usage.sessions(kind,a),prefix);
}
app.use('/internal/ui',authorize(adminToken),express.json({limit:'32kb'}),operatorApi(boss,schedules));
const rejectRequest:ErrorRequestHandler=(_error,_req,res,_next)=>{console.error('Tasks request rejected');if(!res.headersSent)res.status(400).json({error:'Invalid request'});};
app.use(rejectRequest);
const http=app.listen(8776,'0.0.0.0',()=>{
  lastBlock=queueBlock();
  console.log('Tasks MCP ready; Queue claims:',lastBlock||'enabled');
});
async function stop(){
  if(stopping)return;
  stopping=true;
  try {await new Promise(resolve=>http.close(resolve));await boss.stop();process.exit(0);}
  catch(e){fatal(e);}
}
process.on('SIGTERM',()=>void stop());process.on('SIGINT',()=>void stop());
