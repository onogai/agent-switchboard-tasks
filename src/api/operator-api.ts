import {pricingSchema} from '../connections/llm-profiles.js';
import {configuredEconomics,economicsCalculatorShape} from '../usage/usage-calculator.js';
import {createAuthStore} from '../connections/connection-auth-store.js';
import express from 'express';
import cronstrue from 'cronstrue';
import {readFileSync} from 'node:fs';
import {z} from 'zod';
import type {PgBoss} from 'pg-boss';
import {jobListShape,listJobs,countJobs,getJob} from '../tasks/job-query.js';
import {claimBlockReason} from '../tasks/claim-gate.js';
import {scheduleControl,taskQueue} from '../tasks/schedule-control.js';
import {QueueError,safeError} from '../common/db-config.js';
import {getJobArtifact,artifactShape} from '../tasks/job-artifacts.js';
import {usageQueryShape,isExplicit,UsageInputError} from '../usage/usage-range.js';
import {usageReader} from '../usage/usage-report.js';
import {validateDefinition,DefinitionError} from '../tasks/definition.js';
import {llmMetadata,profileListShape,profileCreateShape,profileUpdateShape,idShape,connectionListShape,connectionCreateShape,connectionUpdateShape,focusedAssignmentShape,profileReferences} from '../connections/llm-profiles.js';

function scheduleDescription(cron:string):string|null{
  try{return cronstrue.toString(cron,{use24HourTimeFormat:true,verbose:false});}
  catch{return null;}
}

const identity={task_id:z.string().min(1).max(100)};
const pageShape={...jobListShape,offset:z.coerce.number().int().min(0).max(2147483647).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)};
const tokens=(key:string)=>`CASE WHEN jsonb_typeof(payload->'usage'->'${key}')='number' THEN (payload->'usage'->>'${key}')::numeric END`;
const metrics=`count(*)::int AS executions,count(DISTINCT job_id)::int AS jobs,
  count(${tokens('input_tokens')})::int AS input_samples,
  count(${tokens('cached_input_tokens')})::int AS cached_samples,
  count(${tokens('output_tokens')})::int AS output_samples,
  sum(${tokens('input_tokens')}) AS input_tokens,
  sum(${tokens('cached_input_tokens')}) AS cached_input_tokens,
  sum(${tokens('output_tokens')}) AS output_tokens,
  round(avg(extract(epoch from (finished_at-(payload->>'started_at')::timestamptz))),2) AS avg_seconds`;
export function operatorApi(boss:PgBoss,schedules:ReturnType<typeof scheduleControl>,analytics:ReturnType<typeof usageReader>,llm:ReturnType<typeof llmMetadata>,authStore:ReturnType<typeof createAuthStore>=createAuthStore()){
  const router=express.Router();
  const db=boss.getDb();
  function route<S extends z.ZodRawShape>(method:'get'|'post',path:string,shape:S,fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>){
    router[method](path,async(req,res)=>{
      const parsed=z.object(shape).strict().safeParse(method==='get'?req.query:req.body);
      if(!parsed.success){res.status(400).json({error:'Invalid request'});return;}
      try{res.json(await fn(parsed.data));}
      catch(e){res.status(e instanceof UsageInputError?400:e instanceof QueueError?409:503).json({error:e instanceof UsageInputError?e.message:path==='/api/usage'&&!(e instanceof QueueError)?'Usage analytics unavailable or busy; narrow the period and retry':safeError(e)});}
    });
  }
  router.get('/',(_req,res)=>{res.type('html').send(readFileSync(new URL('../../ui/index.html',import.meta.url),'utf8'));});
  router.get('/app.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/app.js',import.meta.url),'utf8'));});
  router.get('/tasks.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/tasks.js',import.meta.url),'utf8'));});
  router.get('/jobs.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/jobs.js',import.meta.url),'utf8'));});
  router.get('/usage.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/usage.js',import.meta.url),'utf8'));});
  router.get('/llm-config.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/llm-config.js',import.meta.url),'utf8'));});
  router.get('/usage-helpers.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/usage-helpers.js',import.meta.url),'utf8'));});
  router.get('/api.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/api.js',import.meta.url),'utf8'));});
  router.get('/components.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('../../ui/components.js',import.meta.url),'utf8'));});
  router.get('/style.css',(_req,res)=>{res.type('css').send(readFileSync(new URL('../../ui/style.css',import.meta.url),'utf8'));});
  router.use('/api/connections/auth',(_req,res,next)=>{
    res.set('Cache-Control','no-store');
    next();
  });
  route('post','/api/connections/auth/action',{
    ...idShape,action:z.enum(['login','cancel','logout','set-key','remove-key']),command_id:z.string().uuid().optional(),api_key:z.string().min(1).max(8192).optional(),
  },async a=>{
    const c=await llm.getConnection(a.id);
    const external=a.action==='set-key'||a.action==='remove-key';
    if(external!==(c.auth_type==='external-api')||(a.action==='set-key')!==(a.api_key!==undefined))throw new QueueError('Invalid Connection credential operation');
    return {command:authStore.enqueue(a.id,a.action,a.command_id,a.api_key)};
  });
  route('post','/api/connections/delete',idShape,async a=>{
    await llm.assertConnectionUnused(a.id);
    return {command:authStore.enqueue(a.id,'delete')};
  });
  route('post','/api/connections/auth/status',{...idShape,command_id:z.string().uuid()},async a=>{
    return {status:authStore.status(a.id,a.command_id),superseded:!authStore.isLatest(a.id,a.command_id)};
  });
  route('post','/api/connections/pricing/validate',{pricing:z.unknown()},async a=>{
    const parsed=pricingSchema.nullable().safeParse(a.pricing);
    return parsed.success?{valid:true,pricing:parsed.data}:{valid:false,issues:parsed.error.issues.map(i=>({path:i.path,message:i.message}))};
  });
  route('post','/api/connections/list',connectionListShape,a=>llm.listConnections(a));
  route('post','/api/connections/create',connectionCreateShape,async a=>({connection:await llm.createConnection(a)}));
  route('post','/api/connections/update',connectionUpdateShape,async a=>({connection:await llm.updateConnection(a)}));
  route('post','/api/llm-profiles/list',profileListShape,a=>llm.listProfiles(a));
  route('post','/api/llm-profiles/get',idShape,async a=>({profile:await llm.getProfile(a.id)}));
  route('post','/api/llm-profiles/create',profileCreateShape,async a=>({profile:await llm.createProfile(a)}));
  route('post','/api/llm-profiles/update',profileUpdateShape,async a=>({profile:await llm.updateProfile(a)}));
  route('get','/api/llm-profiles/usage',{},async()=>({usage:await llm.profileUsage(taskQueue)}));
  route('post','/api/llm-profiles/delete',{...idShape,confirmed_tasks:z.array(z.string())},a=>llm.deleteProfile(a.id,taskQueue,a.confirmed_tasks));
  route('post','/api/llm-profiles/archive',idShape,async a=>({profile:await llm.archiveProfile(a.id)}));
  route('post','/api/llm-profiles/default',idShape,async a=>({profile:await llm.setDefault(a.id)}));
  route('post','/api/task/llm-profile',focusedAssignmentShape,async a=>({task:await schedules.assignProfile(a.task_id,a.llm_profile_id,async(conn,candidate,prior)=>{
    try{validateDefinition((candidate as Record<string,unknown>).definition);}
    catch(e){if(e instanceof DefinitionError)throw new QueueError('Definition repair required: '+e.message);throw e;}
    await llm.checkReferences(candidate,prior,conn);
  })}));
  route('get','/api/llm-inventory',{offset:z.coerce.number().int().min(0).max(2147483647).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)},async a=>{
    const {rows}=await db.executeSql(`SELECT * FROM (
      SELECT 'schedule' AS kind,key AS id,'enabled' AS state,data FROM pgboss.schedule WHERE name=$1
      UNION ALL SELECT 'schedule',task_id,'paused',data FROM tasks_admin.paused_tasks
      UNION ALL SELECT 'job',id::text,state::text,data FROM pgboss.job WHERE name=$1 AND state IN ('created','retry','active')
      ) inventory ORDER BY kind,id LIMIT $2 OFFSET $3`,[taskQueue,a.limit+1,a.offset]);
    const items=await Promise.all(rows.slice(0,a.limit).map(async row=>{
      let repair:string|null=null;
      try{validateDefinition(row.data?.definition);}catch(e){repair=e instanceof DefinitionError?e.message:'Definition validation failed';}
      const refs=profileReferences(row.data),validation=await llm.diagnoseReferences(row.data,undefined);
      return {kind:row.kind,id:row.id,state:row.state,repair,references:refs.references,diagnostics:validation.diagnostics.map(d=>d.code==='archived_profile'?{...d,severity:'advisory',message:'Existing archived reference; verify assignment intentionally retained'}:d)};
    }));
    return {items,next_offset:rows.length>a.limit?a.offset+a.limit:null};
  });
  route('get','/api/tasks',{},async()=>{
    const tasks=await schedules.listTasks();
    return {claim_block_reason:claimBlockReason(),tasks:await Promise.all(tasks.map(async s=>{
      let next:Date|null=null;
      if(!s.paused)try{next=boss.previewSchedule(s.cron,{tz:s.timezone,count:1})[0]??null;}catch{/* invalid/expired expression */}
      const {jobs}=await listJobs(boss,{task_id:s.task_id,limit:1,offset:0});
      const data=s.data as Record<string,unknown>|null;
      return {title:typeof data?.title==='string'?data.title:null,description:typeof data?.description==='string'?data.description:null,task_id:s.task_id,cron:s.cron,schedule_description:scheduleDescription(s.cron),timezone:s.timezone,paused:s.paused,pausedAt:s.pausedAt,next,last:jobs[0]??null,llm_profile_id:(s.data as Record<string,unknown>)?.llm_profile_id??null};
    }))};
  });
  route('get','/api/task',identity,async a=>{
    const task=await schedules.getTask(a.task_id);
    if(!task)return {task:null};
    let repair:string|null=null;
    try{validateDefinition((task.data as Record<string,unknown>).definition);}catch(e){repair=e instanceof DefinitionError?e.message:'Definition validation failed';}
    const refs=profileReferences(task.data);
    return {task,repair,reference_validation:await llm.diagnoseReferences(task.data,task.data),references:refs.references,needs_default:refs.needsDefault};
  });
  route('post','/api/task/metadata',{...identity,title:z.string().trim().min(1).max(160).nullable(),description:z.string().trim().min(1).max(1000).nullable()},async a=>({task:await schedules.updateTaskText(a.task_id,{title:a.title,description:a.description})}));
  route('post','/api/task/action',{...identity,action:z.enum(['pause','resume','run','delete'])},async a=>{
    switch(a.action){
      case 'pause':return {task:await schedules.setTaskPaused(a.task_id,true)};
      case 'resume':return {task:await schedules.setTaskPaused(a.task_id,false)};
      case 'run':return schedules.runTask(a.task_id);
      case 'delete':return schedules.deleteTask(a.task_id);
    }
  });
  route('get','/api/jobs',pageShape,async a=>{
    const [page,counts,all]=await Promise.all([listJobs(boss,a),countJobs(boss,a),countJobs(boss)]);
    return {...page,counts,current:all.filter(r=>['created','retry','active'].includes(r.state)),claim_block_reason:claimBlockReason()};
  });
  route('get','/api/job',{job_id:z.string().uuid()},async a=>{
    const job=await getJob(boss,a.job_id);
    if(!job)throw new QueueError('Unknown or expired Job');
    let executions:unknown[]|null=null;
    try{executions=(await db.executeSql(`SELECT payload FROM usage_analytics.executions WHERE worker_kind='multistep' AND job_id=$1
      ORDER BY (payload->>'attempt')::int,(payload->>'step_index')::int NULLS FIRST,finished_at LIMIT 501`,[a.job_id])).rows.map(r=>r.payload);}catch{/* telemetry unavailable */}
    let analyticsDetail:unknown=null;
    try{analyticsDetail=await analytics.job(a.job_id);}catch{/* Optional analytics must not break Job/artifact access. */}
    return {job,executions:executions?.slice(0,500)??null,executions_truncated:!!executions&&executions.length>500,analytics:analyticsDetail};
  });
  route('get','/api/artifact',{...artifactShape,
    attempt_index:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    line_byte_offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit:z.coerce.number().int().min(1).max(500).default(50),
    step_index:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)},async a=>
      getJobArtifact(a,async id=>!!await boss.getJobById(taskQueue,id)));
  route('post','/api/usage/calculate',economicsCalculatorShape,a=>configuredEconomics(a,llm.listConnections));
  route('get','/api/usage',usageQueryShape,async a=>{
    if(isExplicit(a))return analytics.dashboard(a);
    const days=a.days??7,timezone=a.timezone??'UTC';
    return analytics.read(async db=>{
    const {rows}=await db.executeSql(`SELECT 1 FROM pg_timezone_names WHERE name=$1`,[timezone]);
    if(!rows.length)throw new QueueError('Unknown timezone');
    const from=new Date(Date.now()-days*86400000).toISOString();
    const groups=await db.executeSql(`WITH observations AS (
      SELECT *,to_char(finished_at AT TIME ZONE $2,'YYYY-MM-DD') AS day,
        payload->>'model' AS requested_model FROM usage_analytics.executions WHERE worker_kind='multistep' AND finished_at >= $1::timestamptz
    ) SELECT CASE WHEN grouping(day)=0 THEN 'day' WHEN grouping(task_id)=0 THEN 'task'
      WHEN grouping(requested_model)=0 THEN 'model' ELSE 'total' END AS dimension,
      day,task_id,requested_model,${metrics}
      FROM observations GROUP BY GROUPING SETS ((),(day),(task_id),(requested_model))
      ORDER BY dimension,day DESC,task_id,requested_model LIMIT 5001`,[from,timezone]);
    return {from,timezone,groups:groups.rows.slice(0,5000),truncated:groups.rows.length>5000};
    });
  });
  return router;
}
