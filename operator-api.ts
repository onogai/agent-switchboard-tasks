import express from 'express';
import {readFileSync} from 'node:fs';
import {z} from 'zod';
import type {PgBoss} from 'pg-boss';
import {jobListShape,listJobs} from './job-query.js';
import {claimBlockReason} from './claim-gate.js';
import {scheduleControl,taskQueue} from './schedule-control.js';
import {QueueError,safeError} from './db-config.js';
import {getJobArtifact,artifactShape} from './job-artifacts.js';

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
export function operatorApi(boss:PgBoss,schedules:ReturnType<typeof scheduleControl>){
  const router=express.Router();
  const db=boss.getDb();
  function route<S extends z.ZodRawShape>(method:'get'|'post',path:string,shape:S,fn:(a:z.infer<z.ZodObject<S>>)=>Promise<unknown>){
    router[method](path,async(req,res)=>{
      const parsed=z.object(shape).strict().safeParse(method==='get'?req.query:req.body);
      if(!parsed.success){res.status(400).json({error:'Invalid request'});return;}
      try{res.json(await fn(parsed.data));}
      catch(e){res.status(e instanceof QueueError?409:503).json({error:safeError(e)});}
    });
  }
  router.get('/',(_req,res)=>{res.type('html').send(readFileSync(new URL('./ui/index.html',import.meta.url),'utf8'));});
  router.get('/app.js',(_req,res)=>{res.type('application/javascript').send(readFileSync(new URL('./ui/app.js',import.meta.url),'utf8'));});
  router.get('/style.css',(_req,res)=>{res.type('css').send(readFileSync(new URL('./ui/style.css',import.meta.url),'utf8'));});
  route('get','/api/tasks',{},async()=>{
    const tasks=await schedules.list();
    return {claim_block_reason:claimBlockReason(),tasks:await Promise.all(tasks.map(async s=>{
      let next:Date|null=null;
      if(!s.paused)try{next=boss.previewSchedule(s.cron,{tz:s.timezone,count:1})[0]??null;}catch{/* invalid/expired expression */}
      const {jobs}=await listJobs(boss,{task_id:s.key,limit:1,offset:0});
      return {task_id:s.key,cron:s.cron,timezone:s.timezone,paused:s.paused,pausedAt:s.pausedAt,next,last:jobs[0]??null};
    }))};
  });
  const taskView=(s:Awaited<ReturnType<typeof schedules.get>>)=>{
    if(!s)return null;
    const {key,...data}=s;
    return {task_id:key,...data};
  };
  route('get','/api/task',identity,async a=>({task:taskView(await schedules.get(a.task_id))}));
  route('post','/api/task/action',{...identity,action:z.enum(['pause','resume','run','delete'])},async a=>{
    switch(a.action){
      case 'pause':return {task:taskView(await schedules.setTaskPaused(a.task_id,true))};
      case 'resume':return {task:taskView(await schedules.setTaskPaused(a.task_id,false))};
      case 'run':return schedules.runTask(a.task_id);
      case 'delete':return schedules.remove(a.task_id);
    }
  });
  route('get','/api/jobs',pageShape,async a=>{
    const params=[taskQueue,a.task_id??null,a.state??null,a.created_from??null,a.created_to??null];
    const counts=await db.executeSql(`SELECT state,count(*)::int AS count FROM pgboss.job WHERE name=$1
      AND ($2::text IS NULL OR data->'task_id'=to_jsonb($2::text))
      AND ($3::pgboss.job_state IS NULL OR state=$3::pgboss.job_state)
      AND ($4::timestamptz IS NULL OR created_on >= $4) AND ($5::timestamptz IS NULL OR created_on < $5) GROUP BY state`,params);
    const current=await db.executeSql(`SELECT state,count(*)::int AS count FROM pgboss.job WHERE name=$1
      AND state IN ('created','retry','active') GROUP BY state`,[taskQueue]);
    return {...await listJobs(boss,a),counts:counts.rows,current:current.rows,claim_block_reason:claimBlockReason()};
  });
  route('get','/api/job',{job_id:z.string().uuid()},async a=>{
    const stored=await boss.getJobById(taskQueue,a.job_id);
    if(!stored)throw new QueueError('Unknown or expired Job');
    const {id,...data}=stored;
    let executions:unknown[]|null=null;
    try{executions=(await db.executeSql(`SELECT payload FROM usage_analytics.executions WHERE worker_kind='multistep' AND job_id=$1
      ORDER BY (payload->>'attempt')::int,(payload->>'step_index')::int NULLS FIRST,finished_at LIMIT 501`,[a.job_id])).rows.map(r=>r.payload);}catch{/* telemetry unavailable */}
    return {job:{job_id:id,...data},executions:executions?.slice(0,500)??null,executions_truncated:!!executions&&executions.length>500};
  });
  route('get','/api/artifact',{...artifactShape,
    attempt_index:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    line_byte_offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit:z.coerce.number().int().min(1).max(500).default(50),
    step_index:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)},async a=>
      getJobArtifact(a,async id=>!!await boss.getJobById(taskQueue,id)));
  route('get','/api/usage',{days:z.coerce.number().int().min(1).max(90).default(7),timezone:z.string().min(1).max(100).default('UTC')},async a=>{
    const {rows}=await db.executeSql(`SELECT 1 FROM pg_timezone_names WHERE name=$1`,[a.timezone]);
    if(!rows.length)throw new QueueError('Unknown timezone');
    const from=new Date(Date.now()-a.days*86400000).toISOString();
    const groups=await db.executeSql(`WITH observations AS (
      SELECT *,to_char(finished_at AT TIME ZONE $2,'YYYY-MM-DD') AS day,
        payload->>'model' AS requested_model FROM usage_analytics.executions WHERE worker_kind='multistep' AND finished_at >= $1::timestamptz
    ) SELECT CASE WHEN grouping(day)=0 THEN 'day' WHEN grouping(task_id)=0 THEN 'task'
      WHEN grouping(requested_model)=0 THEN 'model' ELSE 'total' END AS dimension,
      day,task_id,requested_model,${metrics}
      FROM observations GROUP BY GROUPING SETS ((),(day),(task_id),(requested_model))
      ORDER BY dimension,day DESC,task_id,requested_model LIMIT 5001`,[from,a.timezone]);
    return {from,timezone:a.timezone,groups:groups.rows.slice(0,5000),truncated:groups.rows.length>5000};
  });
  return router;
}
