import {test} from 'node:test';
import assert from 'node:assert/strict';
import {nativeMetrics,normalizeThreads,logicalKey,latestGauges,uniqueLogicalOwners,type ExecutionOwner,type Observation} from '../src/usage/usage-normalize.js';
const owner:ExecutionOwner={job_id:'job',attempt:0,step_index:1,worker_id:'worker-a',provider:'openai',account_id:'account-a',session_id:'thread-a'};
const thread=(overrides:object={})=>({thread_id:'thread-a',data_status:'available',usage_source:'included_plan',five_hour_limit_percent:2,weekly_limit_percent:4,groups:[{model:'gpt-test',reasoning_effort:'low',speed:'standard',five_hour_limit_percent:2,weekly_limit_percent:4}],...overrides});
const observation=(n:number,entries:unknown[],overrides:Partial<Observation>={}):Observation=>({worker_id:'worker-a',observation_id:String(n),provider:'openai',account_id:'account-a',endpoint:'threads',request:{threads:[{thread_id:'thread-a',created_at:'2026-12-01T00:00:00Z',descendant_thread_ids:[]}]},response:{data_as_of:'2026-12-01T0'+n+':00:00.123456Z',threads:entries},http_status:200,fetched_at:'2026-12-01T0'+n+':30:00Z',...overrides});
const get=(rows:Observation[],owners=[owner])=>normalizeThreads(owners,rows).get(logicalKey(owner));
test('native metrics retain valid values independently and do not double count cached/reasoning',()=>{
  assert.deepEqual(nativeMetrics({input_tokens:10,cached_input_tokens:3,output_tokens:4,reasoning_output_tokens:2},'2026-12-01T00:00:00Z','2026-12-01T00:00:01Z'),{input:10,cached:3,output:4,reasoning:2,uncached:7,cache_input:10,cache_cached:3,duration_seconds:1});
  assert.deepEqual(nativeMetrics({input_tokens:0,cached_input_tokens:2,output_tokens:'3',reasoning_output_tokens:-1},'bad','bad'),{input:0,cached:2,output:null,reasoning:null,uncached:null,cache_input:null,cache_cached:null,duration_seconds:null});
});
test('latest valid resource revisions independent of later missing data and latest attempt',()=>{
  const first=observation(1,[thread()]),second=observation(2,[thread({five_hour_limit_percent:0,weekly_limit_percent:null,groups:[]})]),third=observation(3,[thread({data_status:'unavailable',five_hour_limit_percent:100})]);
  const r=get([third,first,second])!;
  assert.equal(r.quota['5h']?.value,0);assert.equal(r.quota.weekly?.value,4);assert.equal(r.attempt?.value,'unavailable');
  assert.equal(r.groups?.value.quota['5h'],2);assert.equal(r.groups?.value.groups[0].effort,'low');
});
test('malformed watermark fallback, precise ordering and stable tie break',()=>{
  const a=observation(1,[thread({weekly_limit_percent:7})],{response:{data_as_of:'2026-12-01T00:00:00.123457Z',threads:[thread({weekly_limit_percent:7})]}});
  const b=observation(2,[],{response:{data_as_of:'2026-12-01T00:00:00.123456Z',threads:[thread({weekly_limit_percent:8})]}});
  assert.equal(get([a,b])?.quota.weekly?.value,7);
  const c=observation(3,[],{response:{data_as_of:'bad',threads:[thread({weekly_limit_percent:1})]}});
  assert.equal(get([a,b,c])?.quota.weekly?.value,1);
});
test('requested membership, conflicts, failed HTTP and account scope',()=>{
  const first=observation(1,[thread(),thread({thread_id:'unrequested',weekly_limit_percent:999})]);
  const other:ExecutionOwner={...owner,job_id:'other',session_id:'unrequested'};
  assert.equal(normalizeThreads([owner,other],[first]).size,1);
  const conflict=observation(2,[thread(),thread({weekly_limit_percent:99})]);
  const invalid=observation(3,[],{response:{account_id:'wrong',threads:[thread({weekly_limit_percent:999})]}});
  const failure=observation(4,[thread({weekly_limit_percent:999})],{http_status:429});
  assert.equal(get([first,conflict,invalid,failure])?.quota.weekly?.value,4);
  assert.equal(get([first,conflict])?.attempt?.value,'invalid');
  assert.equal(get([first,observation(5,[])])?.attempt?.value,'missing');
  assert.equal(get([first,invalid,failure])?.attempt?.value,'http_error');
  assert.equal(get([first], [{...owner,account_id:'different'}]),undefined);
});
test('ownership ambiguity checked before any reporting scope',()=>{
  const rows=[owner,{...owner,worker_id:'other',session_id:'other'}];
  assert.equal(uniqueLogicalOwners(rows).length,0);assert.equal(get([observation(1,[thread()])],rows),undefined);
  assert.equal(get([observation(1,[thread()])],[owner,{...owner,job_id:'different'}]),undefined);
});
test('account gauges use window duration and latest value per account, not worker sums',()=>{
  const account=(n:number,used:number,worker_id='worker-a')=>observation(n,[],{worker_id,endpoint:'account',response:{account_id:'account-a',email:'private@example.invalid',plan_type:'plus',rate_limit:{primary_window:{limit_window_seconds:604800,used_percent:used,reset_at:1796169600},secondary_window:{limit_window_seconds:18000,used_percent:0,reset_at:1796169600}}}});
  const g=latestGauges([account(1,90),account(2,4,'worker-b'),account(3,NaN)]);
  assert.equal(g.length,2);assert.equal(g.find(x=>x.sample.value.window==='weekly')?.sample.value.used_percent,4);
  assert.equal(g.find(x=>x.sample.value.window==='5h')?.sample.value.remaining_percent,100);assert(!JSON.stringify(g).includes('private@'));
});
