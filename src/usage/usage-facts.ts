import type {PgBoss} from 'pg-boss';
import {taskQueue} from '../tasks/schedule-control.js';
import type {ExecutionOwner} from './usage-normalize.js';
export type Db=ReturnType<PgBoss['getDb']>;
type Step={call:unknown;has_set:boolean;object:boolean};
const object=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
export type JobFact={job_id:string;task_id:string|null;state:string;retry_count:number;created_on:Date;started_on:Date|null;completed_on:Date|null;expected_steps:number[]|null;live:boolean};
type LiveFact=Omit<JobFact,'expected_steps'>&{definition_steps:unknown;result_steps:unknown};
// Compact projection from the original Job, not the current Task. No inputs, outputs,
// schemas, or agent instructions leave PostgreSQL in this projection.
export const liveColumns=`
 j.id AS job_id,CASE WHEN jsonb_typeof(j.data->'task_id')='string' THEN j.data->>'task_id' END AS task_id,
 j.state::text AS state,j.retry_count,j.created_on,j.started_on,j.completed_on,
 CASE WHEN j.data#>>'{definition,document,dsl}'='1.0.3' AND jsonb_typeof(j.data#>'{definition,do}')='array'
 THEN (SELECT jsonb_agg(CASE WHEN jsonb_typeof(s.step)='object' THEN
   (SELECT jsonb_object_agg(e.key,jsonb_build_object('call',e.value->'call','has_set',e.value ? 'set','object',jsonb_typeof(e.value)='object'))
    FROM jsonb_each(s.step) e) END ORDER BY s.ord)
   FROM jsonb_array_elements(j.data#>'{definition,do}') WITH ORDINALITY s(step,ord)) END AS definition_steps,
 CASE WHEN jsonb_typeof(j.output->'steps')='array' THEN
  (SELECT jsonb_agg(jsonb_build_object('name',s->'name','status',s->'status') ORDER BY ord)
   FROM jsonb_array_elements(j.output->'steps') WITH ORDINALITY x(s,ord)) END AS result_steps,
 true AS live`;
export const terminalWhere="j.name='"+taskQueue+"' AND j.state IN ('completed','failed','cancelled')";
export function expectedSteps(definition:unknown,result:unknown,state:string,retry:number):number[]|null{
  if(!Array.isArray(definition)||!definition.length)return null;
  const names=new Map<string,{index:number;agent:boolean}>();
  for(const [index,item] of definition.entries()){
    if(!object(item)||Object.keys(item).length!==1)return null;
    const [name,value]=Object.entries(item)[0];
    if(!name||names.has(name)||!object(value))return null;
    const step=value as Step;
    if(step.object!==true||typeof step.has_set!=='boolean')return null;
    if(step.has_set?step.call!==null:(typeof step.call!=='string'||!['switchboard.agent','switchboard.mcp','switchboard.convert_html'].includes(step.call)))return null;
    names.set(name,{index,agent:step.call==='switchboard.agent'});
  }
  if(![...names.values()].some(s=>s.agent))return [];
  if(state!=='completed'||retry!==0||!Array.isArray(result)||result.length!==names.size)return null;
  const completed:number[]=[],seen=new Set<string>();
  for(const row of result){
    if(!object(row)||typeof row.name!=='string'||seen.has(row.name)||!names.has(row.name)||(row.status!=='completed'&&row.status!=='skipped'))return null;
    seen.add(row.name);const step=names.get(row.name)!;
    if(step.agent&&row.status==='completed')completed.push(step.index);
  }
  return completed.sort((a,b)=>a-b);
}
export function liveFact(row:LiveFact):JobFact{
  const {definition_steps,result_steps,...fact}=row;
  return {...fact,expected_steps:expectedSteps(definition_steps,result_steps,row.state,row.retry_count)};
}
export function completeExecutionSet(fact:Pick<JobFact,'expected_steps'>,rows:(ExecutionOwner&{status?:unknown})[]){
  const expected=fact.expected_steps;
  if(expected===null||rows.length!==expected.length)return false;
  const actual=new Set<number>();
  for(const row of rows){
    if(row.attempt!==0||row.step_index===null||row.status!=='succeeded'||actual.has(row.step_index))return false;
    actual.add(row.step_index);
  }
  return expected.every(index=>actual.has(index));
}
export async function boundedTransaction<T>(db:Db,fn:(conn:Db)=>Promise<T>,readOnly=false){
  if(!db.beginTransaction)throw Error('Analytics transactions unavailable');
  const tx=await db.beginTransaction();
  try{
    if(readOnly)await tx.db.executeSql('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.db.executeSql("SET LOCAL statement_timeout='3000ms'");
    await tx.db.executeSql("SET LOCAL lock_timeout='250ms'");
    const result=await fn(tx.db);await tx.commit();return result;
  }catch(e){await tx.rollback();throw e;}
}
export const retentionDays=()=>{
  const n=Number(process.env.USAGE_RETENTION_DAYS??180);
  return Number.isInteger(n)&&n>=92&&n<=3650?n:180;
};
export function analyticsMaintenance(db:Db){
  let ready=false,stopped=false,timer:ReturnType<typeof setTimeout>|undefined,running:Promise<void>|undefined;
  const days=retentionDays();
  async function init(){
    await boundedTransaction(db,async conn=>{
      await conn.executeSql("CREATE TABLE IF NOT EXISTS usage_analytics.job_facts (job_id uuid PRIMARY KEY,task_id text,created_on timestamptz NOT NULL,started_on timestamptz,completed_on timestamptz NOT NULL,state text NOT NULL,retry_count int NOT NULL,expected_steps int[])");
      await conn.executeSql("CREATE TABLE IF NOT EXISTS usage_analytics.capture_state (singleton boolean PRIMARY KEY CHECK(singleton),coverage_start timestamptz NOT NULL,last_drained timestamptz)");
      await conn.executeSql("INSERT INTO usage_analytics.capture_state VALUES(true,now()-interval '7 days',null) ON CONFLICT DO NOTHING");
      for(const sql of [
        'CREATE INDEX IF NOT EXISTS usage_facts_completion ON usage_analytics.job_facts(completed_on,job_id)',
        'CREATE INDEX IF NOT EXISTS usage_execution_finished ON usage_analytics.executions(finished_at)',
        'CREATE INDEX IF NOT EXISTS usage_execution_job ON usage_analytics.executions(job_id)',
        'CREATE INDEX IF NOT EXISTS usage_execution_session ON usage_analytics.executions(provider,account_id,session_id) WHERE session_id IS NOT NULL',
        'CREATE INDEX IF NOT EXISTS usage_observation_time ON usage_analytics.observations(fetched_at)',
        'CREATE INDEX IF NOT EXISTS usage_observation_scope ON usage_analytics.observations(endpoint,provider,account_id,fetched_at)'
      ])await conn.executeSql(sql);
    });
    ready=true;
  }
  async function captureBatch(){
    return boundedTransaction(db,async conn=>{
      // Limit before projecting definitions/results. Captured IDs are never selected again.
      const {rows}=await conn.executeSql(`SELECT ${liveColumns} FROM (
        SELECT j.* FROM pgboss.job j WHERE ${terminalWhere} AND j.completed_on IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM usage_analytics.job_facts f WHERE f.job_id=j.id)
        ORDER BY j.completed_on,j.id LIMIT 250
      ) j`);
      if(rows.length){
        const records=rows.map(row=>{const {live,...fact}=liveFact(row);return fact;});
        await conn.executeSql(`INSERT INTO usage_analytics.job_facts(job_id,task_id,created_on,started_on,completed_on,state,retry_count,expected_steps)
          SELECT job_id,task_id,created_on,started_on,completed_on,state,retry_count,expected_steps
          FROM jsonb_to_recordset($1::jsonb) AS f(job_id uuid,task_id text,created_on timestamptz,started_on timestamptz,completed_on timestamptz,state text,retry_count int,expected_steps int[])
          ON CONFLICT(job_id) DO NOTHING`,[JSON.stringify(records)]);
      }
      if(rows.length<250)await conn.executeSql(`UPDATE usage_analytics.capture_state SET
        coverage_start=CASE WHEN (last_drained IS NULL AND coverage_start<now()-interval '7 days')
          OR last_drained<now()-interval '7 days' THEN greatest(coverage_start,now()-interval '7 days') ELSE coverage_start END,
        last_drained=now() WHERE singleton`);
      return rows.length<250;
    });
  }
  async function cleanup(table:'executions'|'observations'|'job_facts',clock:string){
    await boundedTransaction(db,async conn=>{
      // ctid identifies a physical row only within this single statement; no queue writes.
      await conn.executeSql(`DELETE FROM usage_analytics.${table} WHERE ctid IN
        (SELECT ctid FROM usage_analytics.${table} WHERE ${clock}<now()-($1::int*interval '1 day') ORDER BY ${clock} LIMIT 500)`,[days]);
    });
  }
  async function tick(){
    if(!ready||stopped)return;
    const deadline=Date.now()+10000;
    let drained=false;
    for(let i=0;i<8&&!stopped&&Date.now()<deadline;i++){if(await captureBatch()){drained=true;break;}}
    if(drained)for(const [table,clock] of [['executions','finished_at'],['observations','fetched_at'],['job_facts','completed_on']] as const){
      if(stopped||Date.now()>=deadline)break;await cleanup(table,clock);
    }
  }
  async function runOnce(){
    if(stopped||!ready)return;
    if(running)return running;
    running=tick().catch(()=>console.error('Usage analytics maintenance unavailable')).finally(()=>{running=undefined;});
    return running;
  }
  function schedule(delay:number){
    if(stopped||!ready)return;
    timer=setTimeout(()=>{
      void runOnce().finally(()=>schedule(900000));
    },delay);timer.unref();
  }
  return {get ready(){return ready;},days,async start(loop=true){try{await init();if(loop)schedule(0);}catch{console.error('Usage analytics optional initialization unavailable');}},
    runOnce,async stop(){stopped=true;if(timer)clearTimeout(timer);await running;}};
}
