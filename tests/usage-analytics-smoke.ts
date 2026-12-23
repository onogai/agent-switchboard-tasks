import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {randomUUID,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PgBoss} from 'pg-boss';
import {databaseConfig} from '../src/common/db-config.js';
import {usageStorage} from '../src/usage/usage-storage.js';
import {analyticsMaintenance,boundedTransaction} from '../src/usage/usage-facts.js';
import {threadObservationsSql} from '../src/usage/usage-report.js';
const admin=readFileSync(process.env.ADMIN_TOKEN_FILE!,'utf8').trim();
const root='http://127.0.0.1:8776/internal/ui/api/';
const boss=new PgBoss({...databaseConfig(),schedule:false,supervise:false,migrate:false});
const date=(hours:number)=>new Date(Date.now()+hours*3600000).toISOString();
const from=date(-1),to=date(1),task='analytics-'+randomUUID(),account='analytics-account-'+randomUUID(),accountHash=createHash('md5').update(account).digest('hex');
const query=new URLSearchParams({from,to,timezone:'Europe/Madrid',bucket:'1h',task});
const response=(path:string)=>fetch(root+path,{headers:{Authorization:'Bearer '+admin}});
const dashboard=async(extra:Record<string,string>={})=>{
  const r=await response('usage?'+new URLSearchParams({...Object.fromEntries(query),...extra}));
  const value=await r.json();assert.equal(r.status,200,JSON.stringify(value));return value;
};
const set={set:{ok:true}},agent={call:'switchboard.agent'};
const definition=(doSteps:unknown[])=>({document:{dsl:'1.0.3',name:'analytics-fixture',namespace:'switchboard',version:'1.0.0'},do:doSteps});
await boss.start();
const db=boss.getDb(),storage=usageStorage(db);
let maintenance:ReturnType<typeof analyticsMaintenance>|undefined;
const executor=readFileSync(process.env.EXECUTOR_TOKEN_FILE!,'utf8').trim();
const queueCall=async(path:string,body:object={})=>{const r=await fetch('http://127.0.0.1:8776/executor/'+path,{method:'POST',headers:{Authorization:'Bearer '+executor,'Content-Type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200);return r.json();};
async function queueRoundTrip(){const id=await boss.send('tasks3',{definition:definition([{set}])});assert(id);const {job}=await queueCall('claim');assert.equal(job.id,id);assert.equal((await queueCall('complete',{id,retry_count:job.retry_count,result:{steps:[{name:'set',status:'completed'}]}})).affected,1);}
try{
  if(process.argv[2]==='break-init'){
    await db.executeSql('ALTER TABLE usage_analytics.capture_state DROP COLUMN last_drained');
    console.log('Prepared disposable optional analytics initialization failure');
  }else if(process.argv[2]==='check-init-failure'){
    assert.equal((await response('usage?'+query)).status,503);
    assert.equal((await response('usage?days=7&timezone=UTC')).status,200);
    await queueRoundTrip();console.log('PASS queue startup, claim and settlement despite optional analytics initialization failure');
  }else {
  const complete=async(steps:unknown[],result:unknown,taskId=task)=>{
    const id=await boss.send('tasks3',{task_id:taskId,definition:definition(steps)});
    assert(id);const [job]=await boss.fetch('tasks3',{includeMetadata:true,batchSize:1});assert.equal(job.id,id);
    assert.equal((await boss.complete('tasks3',{id,retryCount:job.retryCount},result as object)).affected,1);return id;
  };
  const zero=await complete([{set}],{steps:[{name:'set',status:'completed'}]});
  const skipped=await complete([{agent}],{steps:[{name:'agent',status:'skipped'}]});
  const job=await complete([{set},{agent}],{steps:[{name:'set',status:'completed'},{name:'agent',status:'completed'}]});
  const orphan=randomUUID();
  const cancelled=await boss.send('tasks3',{task_id:task,definition:definition([{set}])});assert(cancelled);await boss.cancel('tasks3',cancelled);
  const scope={worker_id:'analytics-fixture',provider:'openai' as const,account_id:account};
  const thread=randomUUID(),otherThread=randomUUID();
  const exec=async(job_id:string,step_index:number,session_id:string,finished_at:string,overrides:object={})=>storage.recordAgentExecution({
    ...scope,execution_id:job_id+'/0/'+step_index,job_id,task_id:task,attempt:0,step_index,step_name:'agent',session_id,session_created_at:date(-4),started_at:date(-4),finished_at,
    model:'gpt-fixture',reasoning_effort:'low',usage:{input_tokens:100,cached_input_tokens:25,output_tokens:50},status:'succeeded',...overrides
  });
  const observation=async(session:string,weekly:number|null,hours:number,overrides:object={})=>storage.recordProviderObservation({
    ...scope,observation_id:randomUUID(),endpoint:'threads',request:{threads:[{thread_id:session,created_at:date(-4),descendant_thread_ids:[]}]},fetched_at:date(hours),http_status:200,
    response:{data_as_of:date(hours),threads:[{thread_id:session,data_status:'available',five_hour_limit_percent:2,weekly_limit_percent:weekly,groups:[{model:'gpt-effective',reasoning_effort:'medium',five_hour_limit_percent:2,weekly_limit_percent:weekly}]}]},...overrides
  });
  const post=async(path:string,body:object)=>{
    const r=await fetch(root+path,{method:'POST',headers:{Authorization:'Bearer '+admin,'Content-Type':'application/json'},body:JSON.stringify(body)});
    const v=await r.json();assert.equal(r.status,200,JSON.stringify(v));return v;
  };
  const rates={uncached_input:1000000,cached_input:2000000,output:3000000};
  const pricing={budgets:{pool:{label:'Fixture pool',unit:'QU',capacity:700,period_hours:168}},models:{'gpt-effective':{budgets:{pool:rates}}}};
  const {connection:actual}=await post('connections/create',{name:'Economics actual fixture',runtime:'codex-cli',auth_type:'chatgpt-oauth',pricing});
  const {connection:alternative}=await post('connections/create',{name:'Economics alternative fixture',runtime:'codex-cli',auth_type:'chatgpt-oauth',pricing});
  assert.equal((await post('connections/update',{id:actual.id,name:'Economics actual fixture'})).connection.pricing.budgets.pool.capacity,700);
  const estimate=await post('usage/calculate',{model:'gpt-effective',tokens:{uncached_input:75,cached_input:25,output:50},connection_ids:[actual.id,alternative.id]});
  assert.equal(estimate.results.length,2);assert.equal(estimate.results[0].budgets[0].amount,275);
  const client=new Client({name:'economics-smoke',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8776/mcp'),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(process.env.MCP_TOKEN_FILE!,'utf8').trim()}}}));
  try{
    const tools=await client.listTools();assert.equal(tools.tools.find(t=>t.name==='calculate_usage_economics')?.annotations?.readOnlyHint,true);
    const result=await client.callTool({name:'calculate_usage_economics',arguments:{model:'gpt-effective',tokens:{uncached_input:75,cached_input:25,output:50},connection_ids:[actual.id,alternative.id]}});
    assert(!result.isError);const content=result.content as {type:string;text:string}[];assert.deepEqual(JSON.parse(content[0].text),estimate);
    const call=async(name:string,args:Record<string,unknown>)=>{
      const r=await client.callTool({name,arguments:args});assert(!r.isError,JSON.stringify(r));
      return JSON.parse((r.content as {text:string}[])[0].text);
    };
    assert.equal((await call('validate_connection_pricing',{pricing})).valid,true);
    assert.equal((await call('validate_connection_pricing',{pricing:{models:{},budgets:{bad:{capacity:-1}}}})).valid,false);
    const changed={...pricing,budgets:{pool:{...pricing.budgets.pool,capacity:1400}}};
    const updated=(await call('set_connection_pricing',{id:alternative.id,pricing:changed})).connection;
    assert.equal(updated.pricing.budgets.pool.capacity,1400);assert.equal(updated.name,alternative.name);assert.equal(updated.auth_type,alternative.auth_type);
    assert.equal((await call('set_connection_pricing',{id:alternative.id,pricing:null})).connection.pricing,null);
    assert.equal((await call('set_connection_pricing',{id:alternative.id,pricing})).connection.pricing.budgets.pool.capacity,700);
  }finally{await client.close();}
  const before=await dashboard();assert.equal(before.total.runs.completed,3);assert.equal(before.total.runs.cancelled,1);assert.equal(before.total.unstarted_cancelled,1);assert.equal(before.total.no_runner_runs,2);assert.equal(before.total.metrics.input.completed_samples,2);
  // A cohort execution outside the interval contributes to the completed-job average only.
  await exec(job,1,thread,date(-2),{connection_id:actual.id,connection_name:actual.name});
  await observation(thread,8,-.4);await observation(thread,3,-.3);await observation(thread,null,-.2);
  await exec(orphan,0,otherThread,date(-.2),{connection_id:actual.id,connection_name:actual.name});await observation(otherThread,105,-.1);
  await storage.recordProviderObservation({...scope,observation_id:randomUUID(),endpoint:'account',request:{},fetched_at:date(-.1),http_status:200,response:{account_id:account,email:'private@example.invalid',plan_type:'plus',rate_limit:{primary_window:{limit_window_seconds:604800,used_percent:8,reset_at:Math.floor(Date.now()/1000)+3600},secondary_window:{limit_window_seconds:18000,used_percent:0,reset_at:Math.floor(Date.now()/1000)+3600}}}});
  const report=await dashboard();
  const actualMetric=report.total.economics.find((m:any)=>m.connection_id===actual.id&&m.scenario==='actual'&&m.id==='pool');
  const alternativeMetric=report.total.economics.find((m:any)=>m.connection_id===alternative.id&&m.scenario==='hypothetical'&&m.id==='pool');
  assert.equal(actualMetric.total,275);assert.equal(actualMetric.daily_capacity,100);assert.equal(actualMetric.daily_percent,275);
  assert.equal(actualMetric.average_per_completed_job,275);assert.equal(actualMetric.completed_samples,1);
  for(const [connection,scenario] of [[actual.id,'actual'],[alternative.id,'hypothetical']]){
    const metrics=report.profiles.flatMap((p:any)=>p.economics).filter((m:any)=>m.connection_id===connection&&m.scenario===scenario&&m.id==='pool'&&m.samples>0);
    assert.equal(metrics.reduce((sum:number,m:any)=>sum+m.total,0),275);
    assert.equal(metrics.reduce((sum:number,m:any)=>sum+m.samples,0),1);
    assert.equal(metrics[0].average,275);
    assert.equal(metrics[0].completed_samples,0);
  }
  const generalQuery=new URLSearchParams(query);generalQuery.delete('task');
  const generalResponse=await response('usage?'+generalQuery);assert.equal(generalResponse.status,200);
  assert.deepEqual((await generalResponse.json()).task_comparisons,[]);
  const taskReport=report;
  const pair=taskReport.task_comparisons.find((p:any)=>p.source.connection_id===actual.id&&p.target.connection_id===alternative.id);
  assert.equal(pair.jobs,1);assert.equal(pair.source_total,275);assert.equal(pair.target_total,275);
  assert.equal(alternativeMetric.total,275);assert.equal(alternativeMetric.average_per_completed_job,275);
  assert.equal(report.series.flatMap((b:any)=>b.economic_stacks).filter((s:any)=>s.key===JSON.stringify([actual.id,'budget','pool','actual'])).flatMap((s:any)=>s.models).reduce((n:number,m:any)=>n+m.amount,0),275);

  assert.equal(report.profiles.filter((p:any)=>p.profile_id===null).reduce((sum:number,p:any)=>sum+p.executions,0),report.total.executions);
  const unknownProfiles=await dashboard({profile:'unknown'});assert.deepEqual(unknownProfiles.total,report.total);assert.deepEqual(unknownProfiles.gauges,report.gauges);assert.ok(unknownProfiles.profiles.length>=1);assert.ok(unknownProfiles.profiles.every((p:any)=>p.profile_id===null));assert.equal(unknownProfiles.profile_options.filter((p:any)=>p.id===null).length,1);
  const missingProfile=await dashboard({profile:'00000000-0000-4000-8000-000000000001'});assert.deepEqual(missingProfile.total,report.total);assert.deepEqual(missingProfile.profiles,[]);
  assert.equal(report.total.executions,1);assert.equal(report.total.metrics.input.total,100);assert.equal(report.total.metrics.input.completed_samples,3);assert.equal(report.total.metrics.input.average_per_completed_job,100/3);
  assert.equal(report.total.cache_ratio,.25);assert.equal(report.total.quota.find((q:any)=>q.account===accountHash&&q.window==='weekly').total,105);
  assert.equal(report.total.quota.find((q:any)=>q.account===accountHash&&q.window==='weekly').average_per_completed_job,1);
  assert.equal(report.gauges.find((g:any)=>g.account===accountHash&&g.window==='5h').used_percent,0);
  assert(!JSON.stringify(report).includes('private@example.invalid'));assert(!JSON.stringify(report).includes(account));
  assert.equal(report.coverage.missing_job_facts,1);
  const scoped=await dashboard({account:accountHash});assert.equal(scoped.total.no_runner_runs,null);assert.equal(scoped.total.metrics.input.average_per_completed_job,null);
  assert.equal((await dashboard({from:date(-30),to:date(-29)})).gauges.find((g:any)=>g.account===accountHash&&g.window==='weekly').used_percent,8);
  assert.equal((await dashboard({limit:'1'})).jobs.length,1);assert.equal((await dashboard({limit:'1'})).job_count,4);
  const details=await (await response('job?job_id='+job)).json();assert.equal(details.analytics[0].quota.find((q:any)=>q.window==='weekly').consumption_pp,3);assert.equal(details.analytics[0].effective.model,'gpt-effective');assert.equal(details.analytics[0].economics.actual.budgets[0].amount,275);
  assert.equal((await post('connections/update',{id:alternative.id,name:alternative.name,pricing:null})).connection.pricing,null);
  // Another worker's conflicting logical launch is visible even through a different account filter.
  await exec(orphan,0,randomUUID(),date(-.1),{worker_id:'duplicate',account_id:'other-account'});
  const conflict=await dashboard({account:accountHash});assert.equal(conflict.total.executions,0);assert.equal(conflict.coverage.ambiguous_rows,1);
  // Exercise an exact-set mismatch with the same number of rows.
  const mismatch=await complete([{agent},{set}],{steps:[{name:'agent',status:'completed'},{name:'set',status:'completed'}]});
  await exec(mismatch,1,randomUUID(),date(-.1));
  assert.equal((await dashboard()).total.metrics.input.completed_samples,3);
  for(const params of [{days:'7'},{timezone:'Invalid/Zone'},{bucket:'5m',from:date(-100)},{from:to},{runner:'imaginary'}] as Record<string,string>[])
    assert.equal((await response('usage?'+new URLSearchParams({...Object.fromEntries(query),...params}))).status,400);
  const legacy=await (await response('usage?days=7&timezone=UTC')).json();assert.deepEqual(Object.keys(legacy).sort(),['from','groups','timezone','truncated']);
  // Capture retained terminal rows in a disposable second test maintenance instance.
  maintenance=analyticsMaintenance(db);await maintenance.start(false);assert(maintenance.ready);await maintenance.runOnce();
  for(let i=0;i<100;i++){
    const {rows}=await db.executeSql('SELECT job_id FROM usage_analytics.job_facts WHERE job_id=ANY($1::uuid[])',[[zero,skipped,job,cancelled,mismatch]]);
    if(rows.length===5)break;
    if(i===99)throw Error('Job facts were not captured');
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal((await dashboard()).total.runs.completed,4);
  assert.equal((await boss.getQueue('tasks3'))?.deleteAfterSeconds,604800);
  await db.executeSql("UPDATE pgboss.job SET completed_on=now()-interval '8 days' WHERE name='tasks3' AND id=$1",[zero]);
  // Use pg-boss's own retention sweep; clear its maintenance claim timestamp on this disposable queue.
  await db.executeSql("UPDATE pgboss.queue SET maintain_on=NULL WHERE name='tasks3'");
  await boss.supervise('tasks3');
  assert.equal(await boss.getJobById('tasks3',zero),null);
  const archived=await dashboard();assert.equal(archived.total.runs.completed,4);assert.equal(archived.jobs.find((j:any)=>j.job_id===zero).live,false);
  console.log('PASS usage range, cohorts, no-runner, ambiguity, quota revisions, scope, gauge independence, live/fact overlap and expired Job drilldown');
  // Backlog larger than a capture batch; prove exact idempotent restart and retention.
  const backlog=Array.from({length:260},()=>({data:{task_id:'backlog-fixture',definition:definition([{set}])}}));
  await boss.insert('tasks3',backlog);
  const claims=await boss.fetch('tasks3',{batchSize:300,includeMetadata:true});assert.equal(claims.length,260);
  await boss.complete('tasks3',claims.map(j=>j.id),{steps:[{name:'set',status:'completed'}]});
  await maintenance.runOnce();
  const {rows:captured}=await db.executeSql("SELECT count(*)::int AS n FROM usage_analytics.job_facts WHERE task_id='backlog-fixture'");
  assert.equal(captured[0].n,260);
  await maintenance.stop();maintenance=analyticsMaintenance(db);await maintenance.start(false);await maintenance.runOnce();
  const {rows:again}=await db.executeSql("SELECT count(*)::int AS n FROM usage_analytics.job_facts WHERE task_id='backlog-fixture'");assert.equal(again[0].n,260);
  const ancient=randomUUID();await exec(ancient,0,randomUUID(),date(-181*24));
  await db.executeSql("INSERT INTO usage_analytics.job_facts VALUES($1,'expired-fixture',now()-interval '181 days',now()-interval '181 days',now()-interval '181 days','completed',0,'{0}')",[ancient]);
  await storage.recordProviderObservation({...scope,observation_id:ancient,endpoint:'account',request:{},response:{},http_status:200,fetched_at:date(-181*24)});
  await maintenance.runOnce();
  for(const [table,key] of [['executions','job_id'],['job_facts','job_id'],['observations','observation_id']]){
    const {rows}=await db.executeSql('SELECT 1 FROM usage_analytics.'+table+' WHERE '+key+'=$1',[ancient]);assert.equal(rows.length,0);
  }
  assert.equal((await dashboard()).total.runs.completed,4);
  // A locked analytics table cannot stall queue claims or settlements.
  assert(db.beginTransaction);const lock=await db.beginTransaction();
  try{
    await lock.db.executeSql('LOCK TABLE usage_analytics.job_facts IN ACCESS EXCLUSIVE MODE');
    const pending=response('usage?'+query);
    await queueRoundTrip();
    assert.equal((await pending).status,503);
    const {rows:stateBefore}=await db.executeSql('SELECT last_drained FROM usage_analytics.capture_state');
    await maintenance.runOnce();
    const {rows:stateAfter}=await db.executeSql('SELECT last_drained FROM usage_analytics.capture_state');
    assert.deepEqual(stateAfter,stateBefore);
  }finally{await lock.rollback();}
  await maintenance.runOnce();
  console.log('PASS bounded backlog, restart, retention, query and maintenance failure isolation');
  // Daily buckets must follow local calendar days, including 23/25-hour days.
  const spring=await dashboard({from:'2026-03-28T00:00:00+01:00',to:'2026-03-31T00:00:00+02:00',bucket:'1d'});
  assert.deepEqual(spring.series.map((s:any)=>(Date.parse(s.to)-Date.parse(s.from))/3600000),[24,23,24]);
  const autumn=await dashboard({from:'2026-10-24T00:00:00+02:00',to:'2026-10-27T00:00:00+01:00',bucket:'1d'});
  assert.deepEqual(autumn.series.map((s:any)=>(Date.parse(s.to)-Date.parse(s.from))/3600000),[24,25,24]);
  // Use the same normalized dashboard query on a representative 180-day retained
  // dataset: one agent invocation/hour, 12 tasks, 30 batched thread snapshots/session,
  // account snapshots every 15 minutes. All identities and values are synthetic.
  await db.executeSql(`WITH seed AS (
    SELECT i,md5('bench-job-'||i)::uuid job_id,md5('bench-thread-'||i) session_id,now()-i*interval '1 hour' finished
    FROM generate_series(1,4320) i
  ) INSERT INTO usage_analytics.executions(worker_kind,execution_id,worker_id,provider,account_id,job_id,task_id,session_id,session_created_at,finished_at,payload)
  SELECT 'multistep',job_id||'/0/0','bench-worker','openai','bench-account',job_id,'bench-'||i%12,session_id,finished-interval '5 seconds',finished,
  jsonb_build_object('attempt',0,'step_index',0,'started_at',to_char(finished-interval '5 seconds','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'status','succeeded','model','gpt-fixture','reasoning_effort','low',
  'usage',jsonb_build_object('input_tokens',100,'cached_input_tokens',25,'output_tokens',50,'reasoning_output_tokens',10)) FROM seed`);
  await db.executeSql(`INSERT INTO usage_analytics.job_facts
    SELECT job_id,task_id,finished_at-interval '5 seconds',finished_at-interval '5 seconds',finished_at,'completed',0,'{0}'::int[]
    FROM usage_analytics.executions WHERE worker_id='bench-worker'`);
  await db.executeSql(`WITH batches AS (
    SELECT (i-1)/20 batch,jsonb_agg(jsonb_build_object('thread_id',md5('bench-thread-'||i),'descendant_thread_ids','[]'::jsonb)) request,
      jsonb_agg(jsonb_build_object('thread_id',md5('bench-thread-'||i),'data_status','available','five_hour_limit_percent',1,'weekly_limit_percent',0.1,
      'groups',jsonb_build_array(jsonb_build_object('model','gpt-fixture','reasoning_effort','low','five_hour_limit_percent',1,'weekly_limit_percent',0.1)))) response
      FROM generate_series(1,4320) i GROUP BY (i-1)/20
  ), seed AS (
    SELECT batch,n,request,response,least(now(),now()-(batch*20+20)*interval '1 hour'+n*interval '1 hour') fetched
    FROM batches CROSS JOIN generate_series(1,30) n
  ) INSERT INTO usage_analytics.observations(worker_kind,observation_id,worker_id,provider,account_id,endpoint,fetched_at,payload)
  SELECT 'multistep',md5('bench-thread-observation-'||batch||'-'||n)::uuid,'bench-worker','openai','bench-account','threads',fetched,
    jsonb_build_object('worker_id','bench-worker','observation_id',md5('bench-thread-observation-'||batch||'-'||n)::uuid,'provider','openai','account_id','bench-account',
      'endpoint','threads','request',jsonb_build_object('threads',request),'response',jsonb_build_object('threads',response),'http_status',200,'fetched_at',to_char(fetched,'YYYY-MM-DD"T"HH24:MI:SS"Z"')) FROM seed`);
  await db.executeSql(`WITH seed AS (SELECT i,now()-i*interval '15 minutes' fetched FROM generate_series(1,17280) i)
    INSERT INTO usage_analytics.observations(worker_kind,observation_id,worker_id,provider,account_id,endpoint,fetched_at,payload)
    SELECT 'multistep',md5('bench-account-observation-'||i)::uuid,'bench-worker','openai','bench-account','account',fetched,
    jsonb_build_object('worker_id','bench-worker','observation_id',md5('bench-account-observation-'||i)::uuid,'provider','openai','account_id','bench-account','endpoint','account','request','{}'::jsonb,'http_status',200,'fetched_at',to_char(fetched,'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'response',jsonb_build_object('plan_type','plus','rate_limit',jsonb_build_object('primary_window',jsonb_build_object('limit_window_seconds',18000,'used_percent',i%100),'secondary_window',jsonb_build_object('limit_window_seconds',604800,'used_percent',i%100)))) FROM seed`);
  await db.executeSql('ANALYZE usage_analytics.executions');await db.executeSql('ANALYZE usage_analytics.observations');await db.executeSql('ANALYZE usage_analytics.job_facts');
  const {rows:sessionRows}=await db.executeSql("SELECT provider,account_id,session_id FROM usage_analytics.executions WHERE worker_id='bench-worker' AND finished_at>=now()-interval '90 days'");
  const {rows:plan}=await boundedTransaction(db,conn=>conn.executeSql('EXPLAIN (ANALYZE, BUFFERS) '+threadObservationsSql,[JSON.stringify(sessionRows)]),true);
  console.log('BENCH EXPLAIN\n'+plan.map(r=>r['QUERY PLAN']).join('\n'));
  const longQuery=new URLSearchParams({from:date(-90*24+.01),to:date(0),timezone:'Europe/Madrid',bucket:'1d',limit:'10'});
  const start=performance.now();
  const longReads=[response('usage?'+longQuery),response('usage?'+longQuery)];
  const claimStart=performance.now();await queueRoundTrip();const claimMs=Math.round(performance.now()-claimStart);
  const longResponses=await Promise.all(longReads);
  for(const r of longResponses){const v=await r.json();assert.equal(r.status,200,JSON.stringify(v));assert(v.total.executions>=2150);assert(v.series.length<=91);}
  console.log('BENCH retained executions=4320, job facts=4320, thread observations=6480, account snapshots=17280; 2 concurrent 90d reads='+Math.round(performance.now()-start)+'ms, claim+settlement='+claimMs+'ms; statement_timeout=3000ms, lock_timeout=250ms, max dashboard reads=2');
  }
}finally{await maintenance?.stop();await boss.stop();}

