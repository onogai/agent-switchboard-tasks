import {attributeUsageEconomics,preparePricing,type PricingConnection,type PreparedPricing} from './usage-calculator.js';
import {createHash} from 'node:crypto';
import {accountSamples,latestGaugeSamples,logicalKey,nativeMetrics,normalizeThreads,uniqueLogicalOwners,type ExecutionOwner,type Observation,type Window} from './usage-normalize.js';
import {boundedTransaction,completeExecutionSet,liveColumns,liveFact,terminalWhere,type Db,type JobFact} from './usage-facts.js';
import {bucketIndex,rangeSpec,timeBuckets,UsageInputError,type Range,type UsageQuery} from './usage-range.js';

const rowLimit=20000,observationLimit=60000,byteLimit=32*1024*1024;
const windows=['5h','weekly'] as const;
const nativeKeys=['input','cached','uncached','output','reasoning','duration_seconds'] as const;
type NativeKey=typeof nativeKeys[number];
type Native=ReturnType<typeof nativeMetrics>;
type Thread=ReturnType<typeof normalizeThreads> extends Map<string,infer T>?T:never;
type Execution=ExecutionOwner&{connection_id:string|null;connection_name:string|null;profile_id:string|null;profile_name:string|null;candidate:boolean;task_id:string|null;session_created_at:string|null;finished_at:string;started_at:string;model:string|null;effort:string|null;status:string;usage:unknown};
type Enriched=Execution&{native:Native;thread:Thread|undefined};
const opaque=(value:string)=>createHash('md5').update(value).digest('hex');
const safeLabel=(value:unknown)=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)?value:null;
const date=(v:unknown)=>v==null?null:new Date(v as string).toISOString();
const quotaKey=(account:string,window:Window)=>account+':'+window;
const matchTask=(task:string|null,a:UsageQuery)=>a.unlinked?task===null:a.task===undefined||a.task===task;
const matchScope=(e:Execution,a:UsageQuery)=>!a.account||e.account_id!==null&&opaque(e.account_id)===a.account;
const scoped=(a:UsageQuery)=>!!(a.runner||a.provider||a.account);
const inRange=(t:string,r:Range)=>Date.parse(t)>=Date.parse(r.from)&&Date.parse(t)<Date.parse(r.to);
function bound<T>(rows:T[],limit=rowLimit){if(rows.length>limit)throw Error('Usage query exceeds resource budget');return rows;}
async function observations(db:Db,sql:string,params:any[]):Promise<Observation[]>{
  // Reject, never silently truncate totals. Measure expanded JSON before crossing the DB boundary.
  const {rows}=await db.executeSql(`WITH selected AS MATERIALIZED (${sql} LIMIT ${observationLimit+1}),
    budget AS (SELECT count(*) n,coalesce(sum(octet_length(payload::text)),0) bytes FROM selected)
    SELECT payload FROM selected,budget WHERE n<=${observationLimit} AND bytes<=${byteLimit}
    UNION ALL SELECT NULL::jsonb FROM budget WHERE n>${observationLimit} OR bytes>${byteLimit}`,params);
  if(rows.some(r=>r.payload===null))throw Error('Usage observation budget exceeded');
  return rows.map(r=>r.payload);
}
async function loadFacts(db:Db,r:Range,a:UsageQuery):Promise<JobFact[]>{
  const {rows}=await db.executeSql(`SELECT ${liveColumns},NULL::int[] AS expected_steps FROM pgboss.job j
    WHERE ${terminalWhere} AND j.completed_on >= $1::timestamptz AND j.completed_on < $2::timestamptz
      AND ($3::text IS NULL OR j.data->>'task_id'=$3) AND (NOT $4::boolean OR jsonb_typeof(j.data->'task_id') IS DISTINCT FROM 'string')
    UNION ALL
    SELECT f.job_id,f.task_id,f.state,f.retry_count,f.created_on,f.started_on,f.completed_on,NULL::jsonb,NULL::jsonb,false,f.expected_steps
      FROM usage_analytics.job_facts f WHERE f.completed_on >= $1::timestamptz AND f.completed_on < $2::timestamptz
      AND ($3::text IS NULL OR f.task_id=$3) AND (NOT $4::boolean OR f.task_id IS NULL)
      AND NOT EXISTS(SELECT 1 FROM pgboss.job j WHERE ${terminalWhere} AND j.id=f.job_id)
    LIMIT ${rowLimit+1}`,[r.from,r.to,a.task??null,!!a.unlinked]);
  return bound(rows).map(row=>row.live?liveFact(row):{
    job_id:row.job_id,task_id:row.task_id,state:row.state,retry_count:row.retry_count,created_on:row.created_on,
    started_on:row.started_on,completed_on:row.completed_on,expected_steps:row.expected_steps,live:false
  });
}
async function loadExecutions(db:Db,jobIds:string[],r:Range|null,a:UsageQuery):Promise<Execution[]>{
  // Include all physical launches for relevant Jobs, then exact session matches
  // outside that set. Thus account/task/time filters cannot hide ownership conflicts.
  const {rows}=await db.executeSql(`WITH jobs AS MATERIALIZED (
    SELECT unnest($1::uuid[]) AS job_id UNION
    SELECT job_id FROM usage_analytics.executions WHERE worker_kind='multistep' AND finished_at >= $2::timestamptz AND finished_at < $3::timestamptz
    AND ($4::text IS NULL OR task_id=$4) AND (NOT $5::boolean OR task_id IS NULL)
    AND ($6::text IS NULL OR md5(account_id)=$6)
  ), own AS MATERIALIZED (
    SELECT e.worker_kind,e.worker_id,e.execution_id,e.provider,e.account_id,e.session_id FROM usage_analytics.executions e JOIN jobs j USING(job_id) WHERE e.worker_kind='multistep'
  ), sessions AS (SELECT DISTINCT provider,account_id,session_id FROM own WHERE account_id IS NOT NULL AND session_id IS NOT NULL),
  keys AS (SELECT worker_kind,worker_id,execution_id FROM own UNION
    SELECT e.worker_kind,e.worker_id,e.execution_id FROM usage_analytics.executions e JOIN sessions s USING(provider,account_id,session_id) WHERE e.worker_kind='multistep')
  SELECT e.job_id,e.task_id,e.worker_id,e.provider,e.account_id,e.session_id,e.session_created_at,e.finished_at,
    e.payload->'attempt' AS attempt,e.payload->'step_index' AS step_index,
    e.payload->>'started_at' AS started_at,e.payload->>'model' AS model,e.payload->>'reasoning_effort' AS effort,
    e.payload->>'connection_id' AS connection_id,e.payload->>'connection_name' AS connection_name,
    e.payload->>'profile_id' AS profile_id,e.payload->>'profile_name' AS profile_name,
    e.payload->>'status' AS status,jsonb_build_object('input_tokens',CASE WHEN jsonb_typeof(e.payload#>'{usage,input_tokens}')='number' THEN e.payload#>'{usage,input_tokens}' END,'cached_input_tokens',CASE WHEN jsonb_typeof(e.payload#>'{usage,cached_input_tokens}')='number' THEN e.payload#>'{usage,cached_input_tokens}' END,'output_tokens',CASE WHEN jsonb_typeof(e.payload#>'{usage,output_tokens}')='number' THEN e.payload#>'{usage,output_tokens}' END,'reasoning_output_tokens',CASE WHEN jsonb_typeof(e.payload#>'{usage,reasoning_output_tokens}')='number' THEN e.payload#>'{usage,reasoning_output_tokens}' END) AS usage,
    EXISTS(SELECT 1 FROM jobs j WHERE j.job_id=e.job_id) AS candidate
    FROM keys k JOIN usage_analytics.executions e USING(worker_kind,worker_id,execution_id)
    LIMIT ${rowLimit+1}`,[jobIds,r?.from??null,r?.to??null,a.task??null,!!a.unlinked,a.account??null]);
  return bound(rows).map(row=>({...row,finished_at:date(row.finished_at)!}));
}
// Build one exact membership set per relevant provider/account. Each scoped
// observation scans its bounded request thread array once, not once per session.
export const threadObservationsSql=`WITH scope AS MATERIALIZED (
  SELECT provider,account_id,jsonb_object_agg(session_id,true) AS sessions
  FROM jsonb_to_recordset($1::jsonb) AS s(provider text,account_id text,session_id text)
  WHERE session_id IS NOT NULL GROUP BY provider,account_id
)
SELECT o.payload FROM usage_analytics.observations o JOIN scope s USING(provider,account_id)
WHERE o.endpoint='threads' AND o.worker_kind='multistep' AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.payload#>'{request,threads}')='array'
    THEN o.payload#>'{request,threads}' ELSE '[]'::jsonb END) t WHERE s.sessions ? (t->>'thread_id')
)`;
async function enrich(db:Db,rows:Execution[]):Promise<Enriched[]>{
  const unique=new Set(uniqueLogicalOwners(rows));
  const candidates=rows.filter(e=>e.candidate&&unique.has(e));
  const sessions=[...new Map(candidates.filter(e=>e.account_id&&e.session_id).map(e=>[JSON.stringify([e.provider,e.account_id,e.session_id]),{provider:e.provider,account_id:e.account_id,session_id:e.session_id}])).values()];
  const observationsForThreads=sessions.length?await observations(db,threadObservationsSql,[JSON.stringify(sessions)]):[];
  const threads=normalizeThreads(rows,observationsForThreads);
  return candidates.map(e=>({...e,native:nativeMetrics(e.usage,e.started_at,e.finished_at),thread:threads.get(logicalKey(e))}));
}
type Metric={total:number|null;samples:number;completed_total:number|null;completed_samples:number};
const metric=():Metric=>({total:null,samples:0,completed_total:null,completed_samples:0});
function add(m:Metric,value:number|null,completed=false){
  if(value===null)return;
  if(completed){m.completed_total=(m.completed_total??0)+value;m.completed_samples++;}
  else{m.total=(m.total??0)+value;m.samples++;}
}
const finish=(m:Metric)=>({...m,average:m.samples?m.total!/m.samples:null,average_per_completed_job:m.completed_samples?m.completed_total!/m.completed_samples:null});
const effective=(e:Enriched)=>{
  const groups=e.thread?.groups?.value.groups;
  if(!groups?.length)return {model:null,effort:null};
  const models=new Set(groups.map(g=>g.model)),efforts=new Set(groups.map(g=>g.effort));
  return {model:models.size>1?'Mixed':groups[0].model,effort:efforts.size>1?'Mixed':groups[0].effort};
};
async function loadPricing(db:Db):Promise<(PricingConnection&{name:string})[]>{
  const {rows}=await db.executeSql('SELECT id,name,pricing FROM tasks_admin.llm_connections ORDER BY id LIMIT 101');
  return bound(rows,100).map(row=>({id:String(row.id),name:String(row.name),pricing:row.pricing}));
}
function executionEconomics(e:Enriched,connections:readonly PricingConnection[],prepared:PreparedPricing[]){
  return attributeUsageEconomics({connection_id:e.connection_id??null,requested_model:e.model,effective_model:effective(e).model,
    tokens:{uncached_input:e.native.uncached,cached_input:e.native.cache_cached,output:e.native.output}},connections,prepared);
}
type Attribution=ReturnType<typeof executionEconomics>;
type EconomicMetric={connection_id:string;kind:'budget'|'currency';id:string;label:string;unit:string;daily_capacity:number|null;primary:boolean};
function economicCatalog(connections:readonly PreparedPricing[]):EconomicMetric[]{
  const catalog:EconomicMetric[]=[];
  for(const connection of connections){
    const p=connection.parsed;if(!p.success)continue;
    for(const [id,b] of Object.entries(p.data.budgets))catalog.push({connection_id:connection.id,kind:'budget',id,label:b.label,unit:b.unit,daily_capacity:b.capacity/b.period_hours*24,primary:b.primary});
    const currencies=new Set(Object.values(p.data.models).flatMap(m=>m.currency?[m.currency.code]:[]));
    for(const code of currencies)catalog.push({connection_id:connection.id,kind:'currency',id:code,label:code,unit:code,daily_capacity:null,primary:true});
  }
  if(catalog.length>100)throw new UsageInputError('Too many configured economic metrics');
  return catalog;
}
function economicValue(e:Attribution,m:EconomicMetric,scenario:'actual'|'hypothetical'):number|null|undefined{
  if(scenario==='actual'&&e.connection_id!==m.connection_id)return undefined;
  if(scenario==='hypothetical'&&e.connection_id===m.connection_id)return undefined;
  const r=scenario==='actual'?e.actual:e.hypothetical.find(r=>r.connection_id===m.connection_id);
  if(!r||r.reason)return null;
  if(m.kind==='budget')return r.budgets.find(b=>b.budget_id===m.id)?.amount;
  return r.currency?.currency===m.id?r.currency.amount:undefined;
}
function aggregate(accounts:string[],includeCohort:boolean,catalog:readonly EconomicMetric[]=[]){
  const economics=catalog.flatMap(m=>(['actual','hypothetical'] as const).map(scenario=>({definition:m,scenario,metric:metric(),eligible:0,completed_eligible:0})));

  const metrics=Object.fromEntries(nativeKeys.map(k=>[k,metric()])) as Record<NativeKey,Metric>;
  const quota=new Map<string,{account:string;window:Window;metric:Metric;eligible:number}>();
  const getQuota=(account:string,window:Window)=>{
    const key=quotaKey(account,window);
    let entry=quota.get(key);if(!entry){entry={account,window,metric:metric(),eligible:0};quota.set(key,entry);}return entry;
  };
  let unknownConnection=0;
  let executions=0,unknownAccount=0,pairedInput=0,pairedCached=0,pairedSamples=0,complete=0,zero=0,unstarted=0,executed=0;
  let completedPairedInput=0,completedPairedCached=0,completedPairedJobs=0;
  const states={completed:0,failed:0,cancelled:0},jobIds=new Set<string>();
  function execution(e:Enriched,economic?:Attribution){
    if(economic?.actual_unavailable)unknownConnection++;
    if(economic)for(const entry of economics){const value=economicValue(economic,entry.definition,entry.scenario);if(value!==undefined){entry.eligible++;add(entry.metric,value);}}
    executions++;jobIds.add(e.job_id);if(!e.account_id)unknownAccount++;
    for(const k of nativeKeys)add(metrics[k],e.native[k]);
    if(e.native.cache_input!==null){pairedInput+=e.native.cache_input;pairedCached+=e.native.cache_cached!;pairedSamples++;}
    if(e.account_id)for(const window of windows){const q=getQuota(opaque(e.account_id),window);q.eligible++;add(q.metric,e.thread?.quota[window]?.value??null);}
  }
  function job(f:JobFact,rows:Execution[],normalized:Enriched[],attributions:ReadonlyMap<Enriched,Attribution>=new Map()){
    if(f.state in states)states[f.state as keyof typeof states]++;
    if(f.started_on){executed++;}else if(f.state==='cancelled')unstarted++;
    const covered=completeExecutionSet(f,rows)&&rows.every(e=>e.task_id===f.task_id);
    if(covered)complete++;
    if(includeCohort&&covered&&f.started_on&&!rows.length)zero++;
    if(!includeCohort||f.state!=='completed'||!f.started_on||!covered||normalized.length!==rows.length)return;
    for(const entry of economics){
      const values=normalized.map(e=>{const a=attributions.get(e);return a?economicValue(a,entry.definition,entry.scenario):null;}).filter(v=>v!==undefined);
      if(!values.length)continue;
      entry.completed_eligible++;
      if(values.every(v=>v!==null))add(entry.metric,values.reduce<number>((sum,v)=>sum+v!,0),true);
    }
    for(const k of nativeKeys){const values=normalized.map(e=>e.native[k]);if(values.every(v=>v!==null))add(metrics[k],values.reduce<number>((s,v)=>s+v!,0),true);}
    if(normalized.every(e=>e.native.cache_input!==null)){
      completedPairedJobs++;for(const e of normalized){completedPairedInput+=e.native.cache_input!;completedPairedCached+=e.native.cache_cached!;}
    }
    if(normalized.every(e=>e.account_id!==null))for(const account of accounts)for(const window of windows){
      const values=normalized.filter(e=>opaque(e.account_id!)===account).map(e=>e.thread?.quota[window]?.value??null);
      if(values.every(v=>v!==null))add(getQuota(account,window).metric,values.reduce<number>((s,v)=>s+v!,0),true);
    }
  }
  function result(){
    return {unknown_connection_executions:unknownConnection,economics:economics.map(({definition,scenario,metric:m,eligible,completed_eligible})=>({...definition,scenario,eligible,completed_eligible,...finish(m),daily_percent:definition.daily_capacity!==null&&m.total!==null?m.total/definition.daily_capacity*100:null})),executions,unknown_account_executions:unknownAccount,jobs_with_telemetry:jobIds.size,runs:states,executed_runs:executed,unstarted_cancelled:unstarted,
      no_runner_runs:includeCohort?zero:null,complete_execution_sets:includeCohort?complete:null,
      metrics:Object.fromEntries(nativeKeys.map(k=>[k,finish(metrics[k])])),
      cache_ratio:pairedInput?pairedCached/pairedInput:null,cache_samples:pairedSamples,
      completed_cache_ratio:completedPairedInput?completedPairedCached/completedPairedInput:null,completed_cache_jobs:completedPairedJobs,
      quota:[...quota.values()].sort((a,b)=>quotaKey(a.account,a.window).localeCompare(quotaKey(b.account,b.window))).map(q=>({account:q.account,window:q.window,window_seconds:q.window==='5h'?18000:604800,scope:'account',aggregation:'sum',unit:'pp',eligible:q.eligible,...finish(q.metric)}))};
  }
  return {execution,job,result};
}
type Aggregate=ReturnType<typeof aggregate>;
function group<K>(map:Map<K,Aggregate>,key:K,accounts:string[],cohort:boolean,catalog:readonly EconomicMetric[]=[]){let v=map.get(key);if(!v){v=aggregate(accounts,cohort,catalog);map.set(key,v);}return v;}
function byJob<T extends {job_id:string}>(rows:T[]){const result=new Map<string,T[]>();for(const row of rows){const a=result.get(row.job_id)??[];a.push(row);result.set(row.job_id,a);}return result;}
function jobProjection(f:JobFact,rows:Execution[],enriched:Enriched[],scope:UsageQuery,catalog:readonly EconomicMetric[],attributions:ReadonlyMap<Enriched,Attribution>){
  const m=aggregate([],false,catalog);for(const e of enriched)if(matchScope(e,scope))m.execution(e,attributions.get(e));
  return {job_id:f.job_id,task_id:f.task_id,state:f.state,retry_count:f.retry_count,created_on:date(f.created_on),started_on:date(f.started_on),completed_on:date(f.completed_on),live:f.live,
    complete:completeExecutionSet(f,rows)&&rows.every(e=>e.task_id===f.task_id),no_runner:!!f.started_on&&f.expected_steps?.length===0&&rows.length===0,metrics:m.result()};
}
async function accountInfo(db:Db,days:number){
  const {rows}=await db.executeSql(`SELECT DISTINCT account_id FROM (
    SELECT account_id FROM usage_analytics.observations WHERE worker_kind='multistep' AND provider='openai' AND fetched_at>=now()-($1::int*interval '1 day')
    UNION SELECT account_id FROM usage_analytics.executions WHERE worker_kind='multistep' AND provider='openai' AND finished_at>=now()-($1::int*interval '1 day')
  ) a WHERE account_id IS NOT NULL ORDER BY account_id LIMIT 101`,[days]);
  return bound(rows,100).map(row=>({id:opaque(row.account_id as string),label:'Codex · '+opaque(row.account_id as string).slice(0,8),runner:'codex',provider:'openai'}));
}
async function accountObservations(db:Db,days:number,a:UsageQuery){
  return observations(db,`SELECT (payload-'request'-'response') || jsonb_build_object('request','{}'::jsonb,'response',
      jsonb_build_object('rate_limit',payload#>'{response,rate_limit}','plan_type',payload#>'{response,plan_type}','data_as_of',payload#>'{response,data_as_of}')
      || CASE WHEN payload->'response' ? 'account_id' THEN jsonb_build_object('account_id',payload#>'{response,account_id}') ELSE '{}'::jsonb END
      || CASE WHEN payload->'response' ? 'provider' THEN jsonb_build_object('provider',payload#>'{response,provider}') ELSE '{}'::jsonb END
    ) AS payload FROM usage_analytics.observations WHERE worker_kind='multistep' AND endpoint='account' AND provider='openai'
      AND fetched_at>=now()-($1::int*interval '1 day') AND ($2::text IS NULL OR md5(account_id)=$2)`,[days,a.account??null]);
}
function gaugeProjection(observations:Observation[],accounts:string[],buckets:Awaited<ReturnType<typeof timeBuckets>>){
  const samples=accountSamples(observations),latest=latestGaugeSamples(samples);
  const last=new Map<string,Observation>();
  for(const o of observations){const account=opaque(o.account_id),old=last.get(account);if(!old||Date.parse(o.fetched_at)>Date.parse(old.fetched_at)||o.fetched_at===old.fetched_at&&o.observation_id>old.observation_id)last.set(account,o);}
  const now=Date.now(),gauges=accounts.flatMap(account=>windows.map(window=>{
    const item=latest.find(x=>opaque(x.account_id)===account&&x.sample.value.window===window),attempt=last.get(account);
    const stale=item&&(now-Date.parse(item.sample.fetched_at)>2700000||item.sample.value.reset_at!==null&&Date.parse(item.sample.value.reset_at)<=now);
    return {account,window,window_seconds:window==='5h'?18000:604800,scope:'account',aggregation:'last',unit:'percent',used_percent:item?.sample.value.used_percent??null,remaining_percent:item?.sample.value.remaining_percent??null,reset_at:item?.sample.value.reset_at??null,plan:item?.sample.value.plan??null,
      fetched_at:item?.sample.fetched_at??null,data_as_of:item?.sample.data_as_of??null,last_observed:attempt?.fetched_at??null,last_http_status:attempt?.http_status??null,status:!item?'unknown':stale?'stale':'observed'};
  }));
  type Sample=ReturnType<typeof accountSamples>[number]['sample'];
  const history=new Map<string,Sample>();
  for(const s of samples){const index=bucketIndex(buckets,s.sample.fetched_at);if(index<0)continue;
    const k=JSON.stringify([index,opaque(s.account_id),s.sample.value.window]),old=history.get(k);
    if(!old||Date.parse(s.sample.fetched_at)>Date.parse(old.fetched_at)||s.sample.fetched_at===old.fetched_at&&s.sample.key>old.key)history.set(k,s.sample);
  }
  const utilization=buckets.map((_,index)=>accounts.flatMap(account=>windows.map(window=>{
    const s=history.get(JSON.stringify([index,account,window]));return {account,window,used_percent:s?.value.used_percent??null,reset_at:s?.value.reset_at??null,fetched_at:s?.fetched_at??null};
  })));
  return {gauges,utilization};
}
export function usageReader(db:Db,maintenance:{readonly ready:boolean;days:number}){
  let active=0;
  async function read<T>(fn:(conn:Db)=>Promise<T>){
    if(active>=2)throw Error('Usage analytics busy');
    active++;
    try{return await boundedTransaction(db,fn,true);}finally{active--;}
  }
  async function dashboard(a:UsageQuery){
    const r=rangeSpec(a);
    if(!maintenance.ready)throw Error('Usage analytics unavailable');
    return read(async conn=>{
      const buckets=await timeBuckets(conn,r),allAccounts=await accountInfo(conn,maintenance.days);
      if(a.account&&!allAccounts.some(x=>x.id===a.account))throw new UsageInputError('Unknown account');
      const accounts=allAccounts.filter(x=>!a.account||a.account===x.id).map(x=>x.id),includeCohort=!scoped(a);
      if(accounts.length*buckets.length>5000)throw new UsageInputError('Narrow the period or select an account');
      if((a.metric==='5h'||a.metric==='weekly')&&accounts.length!==1)throw new UsageInputError('Select one account for quota ranking');
      const facts=await loadFacts(conn,r,a),rows=await loadExecutions(conn,facts.map(f=>f.job_id),r,a),normalized=await enrich(conn,rows);
      const rawJobs=byJob(rows.filter(e=>e.candidate)),knownJobs=byJob(normalized);
      const connections=await loadPricing(conn),prepared=preparePricing(connections),catalog=economicCatalog(prepared);
      const attributions=new Map<Enriched,Attribution>();
      const attribution=(e:Enriched)=>{let value=attributions.get(e);if(!value){value=executionEconomics(e,connections,prepared);attributions.set(e,value);}return value;};
      const today=new Date(),dayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:r.timezone,year:'numeric',month:'2-digit',day:'2-digit'});
      const day=dayFormat.format(today),daily=aggregate([],false,catalog);
      const total=aggregate(accounts,includeCohort,catalog),tasks=new Map<string|null,Aggregate>(),models=new Map<string,Aggregate>();
      const series=buckets.map(()=>aggregate([],false,catalog));
      const stacks=buckets.map(()=>new Map<string,Map<string,number>>());
      const profiles=new Map<string,{id:string|null;name:string|null;at:string;model:string|null;effort:string|null;aggregate:Aggregate}>();
      const profileOptions=new Map<string|null,{id:string|null;name:string|null;at:string}>();
      const knownInterval=normalized.filter(e=>inRange(e.finished_at,r)&&matchTask(e.task_id,a)&&matchScope(e,a));
      for(const e of knownInterval){
        const economics=attribution(e);
        if(dayFormat.format(new Date(e.finished_at))===day)daily.execution(e,economics);
        total.execution(e,economics);group(tasks,e.task_id,accounts,includeCohort,catalog).execution(e,economics);
        const index=bucketIndex(buckets,e.finished_at);if(index>=0){
          series[index].execution(e,economics);
          for(const m of catalog)for(const scenario of ['actual','hypothetical'] as const){
            const value=economicValue(economics,m,scenario);if(value==null)continue;
            const key=JSON.stringify([m.connection_id,m.kind,m.id,scenario]);
            let stack=stacks[index].get(key);if(!stack){stack=new Map();stacks[index].set(key,stack);}
            const label=safeLabel(economics.model)??'Unknown';
            const name=stack.has(label)||stack.size<12?label:'Other';
            stack.set(name,(stack.get(name)??0)+value);
          }
        }
        const model=JSON.stringify({requested_model:safeLabel(e.model),requested_effort:safeLabel(e.effort),effective_model:effective(e).model,effective_effort:effective(e).effort});
        group(models,model,[],false).execution(e);
        const id=e.profile_id??null,observed=effective(e),actualModel=observed.model??e.model,actualEffort=observed.effort??e.effort;
        const key=JSON.stringify([id,actualModel,actualEffort]);
        let p=profiles.get(key);if(!p){p={id,name:e.profile_name,at:e.finished_at,model:actualModel,effort:actualEffort,aggregate:aggregate([],false,catalog)};profiles.set(key,p);}
        const option=profileOptions.get(id);if(!option||(e.profile_name&&e.finished_at>=option.at))profileOptions.set(id,{id,name:e.profile_name,at:e.finished_at});
        if(e.profile_name&&e.finished_at>=p.at){p.name=e.profile_name;p.at=e.finished_at;}
        p.aggregate.execution(e,economics);
      }
      const associated=facts.filter(f=>includeCohort||(knownJobs.get(f.job_id)??[]).some(e=>matchScope(e,a)));
      const comparison=new Map<string,{source:EconomicMetric;target:EconomicMetric;jobs:number;source_total:number;target_total:number}>();
      const compareBudgets=catalog.filter(m=>m.primary&&m.kind==='budget'&&m.daily_capacity!==null);
      for(const f of associated){
        const raw=rawJobs.get(f.job_id)??[],known=knownJobs.get(f.job_id)??[];
        for(const e of known)attribution(e);
        if((a.task||a.unlinked)&&includeCohort&&f.state==='completed'&&f.started_on&&known.length>0&&known.length===raw.length&&completeExecutionSet(f,raw)&&raw.every(e=>e.task_id===f.task_id)){
          for(const source of compareBudgets){
            const values=known.map(e=>economicValue(attribution(e),source,'actual'));
            if(!values.every((v):v is number=>typeof v==='number'))continue;
            for(const target of compareBudgets){
              if(target.connection_id===source.connection_id)continue;
              const alternatives=known.map(e=>economicValue(attribution(e),target,'hypothetical'));
              if(!alternatives.every((v):v is number=>typeof v==='number'))continue;
              const key=JSON.stringify([source.connection_id,source.id,target.connection_id,target.id]);
              let pair=comparison.get(key);
              if(!pair){pair={source,target,jobs:0,source_total:0,target_total:0};comparison.set(key,pair);}
              pair.jobs++;pair.source_total+=values.reduce((n,v)=>n+v,0);pair.target_total+=alternatives.reduce((n,v)=>n+v,0);
            }
          }
        }
        total.job(f,raw,known,attributions);group(tasks,f.task_id,accounts,includeCohort,catalog).job(f,raw,known,attributions);
      }
      const {gauges,utilization}=gaugeProjection(await accountObservations(conn,maintenance.days,a),accounts,buckets);
      const {rows:state}=await conn.executeSql('SELECT coverage_start,last_drained FROM usage_analytics.capture_state WHERE singleton');
      const coverageStart=state[0]?Math.max(+new Date(state[0].coverage_start),Date.now()-maintenance.days*86400000):null;
      const drained=state[0]?.last_drained?+new Date(state[0].last_drained):null;
      const knownFactIds=new Set(facts.map(f=>f.job_id));
      const outsideCohort=[...new Set(knownInterval.filter(e=>!knownFactIds.has(e.job_id)).map(e=>e.job_id))];
      const {rows:otherFacts}=await conn.executeSql(`SELECT job_id FROM usage_analytics.job_facts WHERE job_id=ANY($1::uuid[]) UNION SELECT j.id FROM pgboss.job j WHERE ${terminalWhere} AND j.completed_on IS NOT NULL AND j.id=ANY($1::uuid[])`,[outsideCohort]);
      const coverage={start:coverageStart===null?null:new Date(coverageStart).toISOString(),last_drained:drained===null?null:new Date(drained).toISOString(),
        uncertain:coverageStart===null||Date.parse(r.from)<coverageStart||drained===null||Date.now()-drained>7*86400000,
        retention_days:maintenance.days,ambiguous_rows:rows.filter(e=>e.candidate&&inRange(e.finished_at,r)&&matchTask(e.task_id,a)&&matchScope(e,a)).length-knownInterval.length,
        missing_job_facts:outsideCohort.length-otherFacts.length};
      const {rows:missing}=await conn.executeSql(`SELECT count(*)::int AS count FROM pgboss.job j WHERE ${terminalWhere} AND j.completed_on IS NULL`);
      const limit=a.limit??50,offset=a.offset??0;
      const taskRows=[...tasks].map(([task_id,v])=>({task_id,...v.result()}));
      const rank=(x:typeof taskRows[number]):number|null=>{
        const metric=a.metric??'input',m=a.economic_metric?x.economics.find(e=>JSON.stringify([e.connection_id,e.kind,e.id,e.scenario])===a.economic_metric):metric==='5h'||metric==='weekly'?x.quota.find(q=>q.account===accounts[0]&&q.window===metric):x.metrics[metric];
        switch(a.sort){
          case 'runs':return x.executed_runs;
          case 'executions':return x.executions;
          case 'no_runner':return x.no_runner_runs;
          case 'total':return m?.total??null;
          case 'average':return m?.average??null;
          case 'average_job':return m?.average_per_completed_job??null;
          case 'cache_ratio':return x.cache_ratio;
          default:if(a.economic_metric)return m?.average_per_completed_job??null;return accounts.length===1?x.quota.find(q=>q.account===accounts[0]&&q.window==='weekly')?.total??null:x.metrics.input.total;
        }
      };
      taskRows.sort((x,y)=>{const aRank=rank(x),bRank=rank(y);
        return (aRank===null?(bRank===null?0:1):bRank===null?-1:(aRank-bRank)*(a.order==='asc'?1:-1))||
          (y.metrics.input.total??-1)-(x.metrics.input.total??-1)||String(x.task_id??'').localeCompare(String(y.task_id??''));});
      const jobs=associated.sort((x,y)=>+new Date(y.completed_on!)-+new Date(x.completed_on!)||x.job_id.localeCompare(y.job_id));
      const detail=!!(a.task||a.unlinked);
      const modelRows=[...models].map(([k,v])=>({...JSON.parse(k),...v.result()})).sort((x,y)=>y.executions-x.executions||JSON.stringify(x).localeCompare(JSON.stringify(y)));
      const profileRows=[...profiles.values()].map(p=>{
        const {executions,unknown_account_executions,metrics,cache_ratio,cache_samples,economics}=p.aggregate.result();
        return {profile_id:p.id,profile_name:p.name,model:p.model,reasoning_effort:p.effort,executions,unknown_account_executions,
          metrics:Object.fromEntries(nativeKeys.map(k=>{const {total,samples,average}=metrics[k];return [k,{total,samples,average}];})),
          cache_ratio,cache_samples,economics};
      }).sort((x,y)=>y.executions-x.executions||String(x.profile_id).localeCompare(String(y.profile_id)));
      const selectedProfiles=a.profile?profileRows.filter(p=>a.profile==='unknown'?p.profile_id===null:p.profile_id===a.profile):profileRows;
      const response={range:r,economic_catalog:catalog,economic_connections:connections.map(({id,name})=>({id,name})),daily_economics:{date:day,executions:daily.result().executions,unknown_connection_executions:daily.result().unknown_connection_executions,metrics:daily.result().economics,range:r},accounts:allAccounts,profile_scope:a.profile??null,profile_options:[...profileOptions.values()].map(({id,name})=>({id,name})).slice(0,500),profiles:selectedProfiles.slice(0,100),profiles_truncated:selectedProfiles.length>100,scope:{runner:a.runner??null,provider:a.provider??null,account:a.account??null,task:a.task??null,unlinked:!!a.unlinked},
        task_comparisons:[...comparison.values()],
        coverage:{...coverage,terminal_without_completion:missing[0]?.count??0},gauges,total:total.result(),
        series:buckets.map((b,i)=>({...b,...series[i].result(),economic_stacks:[...stacks[i]].map(([key,models])=>({key,models:[...models].map(([model,amount])=>({model,amount}))})),utilization:utilization[i]})),
        tasks:taskRows.slice(detail?0:offset,(detail?0:offset)+limit),task_count:taskRows.length,next_offset:!detail&&taskRows.length>offset+limit?offset+limit:null,
        models:modelRows.slice(0,100),models_truncated:modelRows.length>100,
        jobs:detail?jobs.slice(offset,offset+limit).map(f=>jobProjection(f,rawJobs.get(f.job_id)??[],knownJobs.get(f.job_id)??[],a,catalog,attributions)):[],
        job_count:detail?jobs.length:null,job_next_offset:detail&&jobs.length>offset+limit?offset+limit:null};
      if(Buffer.byteLength(JSON.stringify(response))>2*1024*1024)throw Error('Usage response exceeds resource budget');
      return response;
    });
  }
  async function job(jobId:string){
    if(!maintenance.ready)return null;
    return read(async conn=>{
      const rows=await loadExecutions(conn,[jobId],null,{}),enriched=await enrich(conn,rows),connections=await loadPricing(conn),prepared=preparePricing(connections);
      return enriched.sort((a,b)=>a.attempt-b.attempt||(a.step_index??-1)-(b.step_index??-1)||a.finished_at.localeCompare(b.finished_at)).slice(0,500).map(e=>({attempt:e.attempt,step_index:e.step_index,runner:'codex',runner_instance:opaque(e.worker_id),provider:e.provider,account:e.account_id?opaque(e.account_id):null,
        connection_id:e.connection_id??null,connection_name:e.connection_name??null,economics:executionEconomics(e,connections,prepared),
        metrics:e.native,requested_model:safeLabel(e.model),requested_effort:safeLabel(e.effort),effective:effective(e),groups:e.thread?.groups?.value.groups??null,
        quota:windows.map(window=>({window,consumption_pp:e.thread?.quota[window]?.value??null,fetched_at:e.thread?.quota[window]?.fetched_at??null,data_as_of:e.thread?.quota[window]?.data_as_of??null})),
        observed_status:e.thread?.attempt?.value??(e.account_id&&e.session_id&&e.session_created_at&&Date.now()-Date.parse(e.finished_at)<21600000?'pending':'unknown'),last_observed:e.thread?.attempt?.fetched_at??null}));
    });
  }
  return {read,dashboard,job};
}
