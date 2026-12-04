import express from 'express';
import {readFileSync} from 'node:fs';
import {z} from 'zod';
import type {PgBoss} from 'pg-boss';
import {scheduleControl,taskQueues} from './schedule-control.js';
import {QueueError,safeError} from './db-config.js';
import {getJobArtifact,artifactShape} from './job-artifacts.js';

const queue=z.enum(taskQueues);
const identity={queue,key:z.string().min(1).max(100)};
const states=z.enum(['created','retry','active','completed','cancelled','failed']);
const pageShape={queue:queue.optional(),task_id:z.string().max(256).optional(),state:states.optional(),
  from:z.string().datetime({offset:true}).optional(),to:z.string().datetime({offset:true}).optional(),
  offset:z.coerce.number().int().min(0).max(1000000).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)};
const tokens=(key:string)=>`CASE WHEN jsonb_typeof(payload->'usage'->'${key}')='number' THEN (payload->'usage'->>'${key}')::numeric END`;
const metrics=`count(*)::int AS executions,count(DISTINCT (worker_kind,job_id))::int AS jobs,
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
    return {tasks:await Promise.all(tasks.map(async s=>{
      let next:Date|null=null;
      if(!s.paused)try{next=boss.previewSchedule(s.cron,{tz:s.timezone,count:1})[0]??null;}catch{/* invalid/expired expression */}
      const last=s.lastJobId?await boss.getJobById(s.name,s.lastJobId):null;
      return {queue:s.name,key:s.key,cron:s.cron,timezone:s.timezone,paused:s.paused,pausedAt:s.pausedAt,next,
        task_id:typeof (s.data as {task_id?:unknown}|undefined)?.task_id==='string'?(s.data as {task_id:string}).task_id:s.key,
        last:last?{id:last.id,state:last.state,createdOn:last.createdOn,completedOn:last.completedOn}:null};
    }))};
  });
  route('get','/api/task',identity,async a=>({task:await schedules.get(a.queue,a.key)}));
  route('post','/api/task/action',{...identity,action:z.enum(['pause','resume','run','delete'])},async a=>{
    switch(a.action){
      case 'pause':return {task:await schedules.pause(a.queue,a.key)};
      case 'resume':return {task:await schedules.resume(a.queue,a.key)};
      case 'run':return schedules.runNow(a.queue,a.key);
      case 'delete':return schedules.remove(a.queue,a.key);
    }
  });
  route('get','/api/jobs',pageShape,async a=>{
    const params=[a.queue??null,a.task_id??null,a.state??null,a.from??null,a.to??null];
    const where=`name IN ('tasks2','tasks3') AND ($1::text IS NULL OR name=$1)
      AND ($2::text IS NULL OR data->'task_id'=to_jsonb($2::text))
      AND ($3::pgboss.job_state IS NULL OR state=$3::pgboss.job_state)
      AND ($4::timestamptz IS NULL OR created_on >= $4) AND ($5::timestamptz IS NULL OR created_on < $5)`;
    const {rows}=await db.executeSql(`SELECT name AS queue,id,CASE WHEN jsonb_typeof(data->'task_id')='string' THEN data->>'task_id' END AS task_id,
      state,retry_count,created_on,started_on,completed_on FROM pgboss.job WHERE ${where}
      ORDER BY created_on DESC,id DESC,name LIMIT $6 OFFSET $7`,[...params,a.limit+1,a.offset]);
    const counts=await db.executeSql(`SELECT state,count(*)::int AS count FROM pgboss.job WHERE ${where} GROUP BY state`,params);
    const current=await db.executeSql(`SELECT state,count(*)::int AS count FROM pgboss.job WHERE name IN ('tasks2','tasks3')
      AND state IN ('created','retry','active') GROUP BY state`);
    return {jobs:rows.slice(0,a.limit),next_offset:rows.length>a.limit?a.offset+a.limit:null,counts:counts.rows,current:current.rows};
  });
  route('get','/api/job',{queue,id:z.string().uuid()},async a=>{
    const job=await boss.getJobById(a.queue,a.id);
    if(!job)throw new QueueError('Unknown or expired Job');
    let executions:unknown[]|null=null;
    try{executions=(await db.executeSql(`SELECT payload FROM usage_analytics.executions WHERE worker_kind=$1 AND job_id=$2
      ORDER BY (payload->>'attempt')::int,(payload->>'step_index')::int NULLS FIRST,finished_at LIMIT 501`,[a.queue==='tasks2'?'legacy':'multistep',a.id])).rows.map(r=>r.payload);}catch{/* telemetry unavailable */}
    return {job,executions:executions?.slice(0,500)??null,executions_truncated:!!executions&&executions.length>500};
  });
  route('get','/api/artifact',{queue,...artifactShape,attempt:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    line_byte_offset:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limit:z.coerce.number().int().min(1).max(500).default(50),step:z.coerce.number().int().min(0).max(10000).optional()},async a=>{
    const {queue:q,step,...input}=a;
    if(q==='tasks3'&&step===undefined)throw new QueueError('Select a Multi-step agent step index');
    if(q==='tasks2'&&step!==undefined)throw new QueueError('Legacy jobs do not have step indexes');
    return getJobArtifact(input,async id=>!!await boss.getJobById(q,id),
      q==='tasks3'?{artifacts:'/step-artifacts',sessions:'/step-sessions',archived:'/step-archived-sessions'}:undefined,step);
  });
  route('get','/api/usage',{days:z.coerce.number().int().min(1).max(90).default(7),timezone:z.string().min(1).max(100).default('UTC')},async a=>{
    const {rows}=await db.executeSql(`SELECT 1 FROM pg_timezone_names WHERE name=$1`,[a.timezone]);
    if(!rows.length)throw new QueueError('Unknown timezone');
    const from=new Date(Date.now()-a.days*86400000).toISOString();
    const groups=await db.executeSql(`WITH observations AS (
      SELECT *,to_char(finished_at AT TIME ZONE $2,'YYYY-MM-DD') AS day,
        payload->>'model' AS model FROM usage_analytics.executions WHERE finished_at >= $1::timestamptz
    ) SELECT CASE WHEN grouping(day)=0 THEN 'day' WHEN grouping(task_id)=0 THEN 'task'
      WHEN grouping(model)=0 THEN 'model' ELSE 'total' END AS dimension,
      day,task_id,model,worker_kind,${metrics}
      FROM observations GROUP BY GROUPING SETS ((),(day),(worker_kind,task_id),(model))
      ORDER BY dimension,day DESC,worker_kind,task_id,model LIMIT 5001`,[from,a.timezone]);
    return {from,timezone:a.timezone,groups:groups.rows.slice(0,5000),truncated:groups.rows.length>5000};
  });
  return router;
}
