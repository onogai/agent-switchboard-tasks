import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
// Execute the shipped pure UI helpers in Node, without a new browser/test dependency.
const usageHelpers=readFileSync('ui/usage-helpers.js','utf8').replace(/^export \{[^\n]*\};$/m,'');
const source=['tasks','jobs','usage','llm-config','usage-helpers','components','api','app'].map(name=>readFileSync('ui/'+name+'.js','utf8').replace(/^import .*;\n/gm,'').replace(/^export \{[^\n]*\};$/m,'').replace(/^export async function/gm,'async function')).join('\n');
const helpers=usageHelpers;
const charts=usageHelpers.replace(/^const timeLabel=.*;$/m,'');
test('custom range rejects DST gap and resolves earlier explicit fold offset',()=>{
  const previous=process.env.TZ;process.env.TZ='Europe/Madrid';
  try{
    const code=helpers+'\n'+
      '({fold:localInstant("2026-10-25T02:30"),normal:localInstant("2026-12-10T12:00"),gap:(()=>{try{localInstant("2026-03-29T02:30");return false}catch{return true}})()})';
    const result=runInNewContext(code);
    assert.equal(result.fold,'2026-10-25T02:30:00+02:00');assert.equal(result.normal,'2026-12-10T12:00:00+01:00');assert(result.gap);
  }finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}
});
test('chart preserves unknown, zero, scoped pp and account snapshot reset',()=>{
  const series=[
    {start:'2026-12-01T00:00:00Z',executions:1,metrics:{input:{total:0,samples:1}},quota:[{account:'a',window:'weekly',total:3,samples:1,eligible:1}],utilization:[{account:'a',window:'weekly',used_percent:12,reset_at:'r1',fetched_at:'x'}]},
    {start:'2026-12-01T01:00:00Z',executions:1,metrics:{input:{total:null,samples:0}},quota:[],utilization:[]},
    {start:'2026-12-01T02:00:00Z',executions:0,metrics:{input:{total:null,samples:0}},quota:[{account:'b',window:'weekly',total:99,samples:1,eligible:1}],utilization:[{account:'a',window:'weekly',used_percent:0,reset_at:'r2',fetched_at:'y'}]}
  ];
  const sample=(metric:string)=>JSON.parse(JSON.stringify(runInNewContext(charts+'\nchartSamples({series},metric,"a")',{series,metric,timeLabel:String})));
  assert.deepEqual(sample('input').map((x:any)=>x.value),[0,null,null]);
  assert.deepEqual(sample('weekly').map((x:any)=>x.value),[3,null,null]);
  assert.deepEqual(sample('util_weekly').map((x:any)=>[x.value,x.reset]),[[12,'r1'],[null,null],[0,'r2']]);
});

// Small DOM fixture for this test only: execute the shipped app, including
// its real loadVersion guard, handlers, tables, SVG and details.
class FixtureNode {
  children:FixtureNode[]=[];textContent='';value='';open=false;dataset:Record<string,string>={};
  onclick?:()=>void;onchange?:()=>void;oninput?:()=>void;
  private events=new Map<string,()=>void>();
  constructor(readonly tag:string){}
  append(...nodes:FixtureNode[]){this.children.push(...nodes);}
  replaceChildren(...nodes:FixtureNode[]){this.children=nodes;this.textContent='';}
  setAttribute(_name:string,_value:string){}
  removeAttribute(_name:string){}
  addEventListener(name:string,fn:()=>void){this.events.set(name,fn);}
  showModal(){this.open=true;}
  close(){this.open=false;this.events.get('close')?.();}
  querySelectorAll(tag:string):FixtureNode[]{return this.children.flatMap(n=>[...(n.tag===tag?[n]:[]),...n.querySelectorAll(tag)]);}
}
const allText=(node:FixtureNode):string=>[node.textContent,...node.children.map(allText)].join(' ');
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
test('Usage view preserves range and scope, handles races, drilldown, loading/error/empty states',async()=>{
  const ids=new Map(['notice','filters','content','refresh','close','detail','detail-title','detail-body'].map(id=>[id,new FixtureNode(id)]));
  const get=(id:string)=>ids.get(id)!;
  const tabs=['tasks','jobs','usage'].map(tab=>{const n=new FixtureNode('button');n.dataset.tab=tab;return n;});
  const document={getElementById:get,querySelectorAll:()=>tabs,createElement:(tag:string)=>new FixtureNode(tag),createElementNS:(_ns:string,tag:string)=>new FixtureNode(tag)};
  type Reply={ok:boolean;json:()=>Promise<unknown>};
  const reply=(value:unknown,ok=true):Reply=>({ok,json:async()=>value});
  const pending:{url:URL;resolve:(r:Reply)=>void}[]=[];
  const fetch=(path:string)=>{
    const url=new URL(path,'http://fixture/');
    if(url.pathname==='/api/tasks')return Promise.resolve(reply({tasks:[],claim_block_reason:null}));
    if(url.pathname==='/api/usage')return new Promise<Reply>(resolve=>pending.push({url,resolve}));
    if(url.pathname==='/api/job')return Promise.resolve(reply({job:{state:'completed',output:{result:{ok:true},steps:[]}},executions:[],analytics:[{attempt:0,step_index:1,account:'account-fixture',requested_model:'gpt-requested',requested_effort:'low',effective:{model:'gpt-effective',effort:'medium'},quota:[{window:'5h',consumption_pp:0},{window:'weekly',consumption_pp:2}],last_observed:null,observed_status:'available'}]}));
    throw Error('Unexpected request '+path);
  };
  runInNewContext(source,{document,Node:FixtureNode,fetch,URLSearchParams,setInterval:()=>0,confirm:()=>true});
  await tick();
  const take=()=>{const p=pending.shift();assert(p,'Expected Usage request');return p;};
  const selectControl=(label:string)=>{const l=[...get('filters').querySelectorAll('label'),...get('content').querySelectorAll('label')].find(n=>n.textContent===label);assert(l,label);return l.querySelectorAll('select')[0];};
  const selectValue=(label:string,value:string)=>{const n=selectControl(label);n.value=value;n.onchange?.();};
  const metric={total:0,samples:1,average:0,average_per_completed_job:0,completed_samples:1},unknown={...metric,total:null,samples:0,average:null,average_per_completed_job:null,completed_samples:0};
  const metrics={input:metric,cached:unknown,uncached:unknown,output:metric,reasoning:unknown,duration_seconds:metric};
  const aggregate={runs:{completed:1,failed:0,cancelled:0},executed_runs:1,unstarted_cancelled:0,executions:1,no_runner_runs:0,jobs_with_telemetry:1,unknown_account_executions:0,metrics,cache_ratio:null,quota:[]};
  const data=(request:URL,name:string,empty=false)=>({
    range:{from:request.searchParams.get('from'),to:request.searchParams.get('to'),timezone:'Europe/Madrid',bucket:'1h'},
    scope:{account:request.searchParams.get('account'),task:request.searchParams.get('task')},
    accounts:[{id:'account-fixture',label:'Codex fixture'}],gauges:empty?[]:[{account:'account-fixture',window:'weekly',used_percent:0,remaining_percent:100,status:'observed',reset_at:null,fetched_at:null}],
    total:aggregate,coverage:{uncertain:true,start:null,last_drained:null,retention_days:180,ambiguous_rows:0,missing_job_facts:0,terminal_without_completion:0},
    series:[{start:'2026-12-01T10:00:00Z',...aggregate,metrics:empty?{...metrics,input:unknown}:metrics,utilization:[]}],
    tasks:empty?[]:[{task_id:name,...aggregate}],task_count:empty?0:1,next_offset:null,models:[],models_truncated:false,
    jobs:[{job_id:'live-job',live:true,state:'completed',retry_count:0,complete:true,completed_on:null,metrics:aggregate},{job_id:'expired-job',live:false,state:'completed',retry_count:0,complete:true,completed_on:null,metrics:aggregate}],job_count:2,job_next_offset:null
  });
  const click=(root:FixtureNode,label:string)=>{const n=root.querySelectorAll('button').find(n=>n.textContent===label);assert(n,label);n.onclick?.();};
  tabs[2].onclick?.();assert.match(allText(get('content')),/Loading/);
  const old=take();selectValue('Period','1h');const fresh=take();
  assert.equal(Math.round((Date.parse(fresh.url.searchParams.get('to')!)-Date.parse(fresh.url.searchParams.get('from')!))/3600000),1);
  fresh.resolve(reply(data(fresh.url,'fresh-task')));await tick();
  assert.match(allText(get('content')),/Daily economics/);assert.match(allText(get('content')),/No pricing configured/);
  click(get('content'),'Provider quotas');
  assert.match(allText(get('content')),/Current account quota/);assert.match(allText(get('content')),/100% remaining/);
  assert(!allText(get('content')).includes('fresh-task'));
  assert(!get('content').querySelectorAll('h2').some(n=>n.textContent==='Period summary'));
  assert.match(allText(get('content')),/Consumption in selected period/);
  click(get('content'),'Tokens');assert.match(allText(get('content')),/Input tokens/);assert(!allText(get('content')).includes('100% remaining'));
  click(get('content'),'By Task');assert.match(allText(get('content')),/fresh-task/);assert(!allText(get('content')).includes('100% remaining'));
  assert.equal(pending.length,0,'Tab switches reuse the loaded report');
  old.resolve(reply(data(old.url,'stale-task')));await tick();assert(!allText(get('content')).includes('stale-task'));
  assert.equal(fresh.url.searchParams.get('bucket'),'auto');
  assert.equal(fresh.url.searchParams.get('account'),null);
  click(get('content'),'fresh-task');const detail=take();
  assert.equal(detail.url.searchParams.get('task'),'fresh-task');assert.equal(detail.url.searchParams.get('from'),fresh.url.searchParams.get('from'));assert.equal(detail.url.searchParams.get('account'),null);
  detail.resolve(reply(data(detail.url,'fresh-task')));await tick();
  assert.match(allText(get('content')),/expired-job \(expired\)/);
  assert(!get('content').querySelectorAll('button').some(n=>n.textContent==='expired-job'));
  click(get('content'),'live-job');await tick();assert.match(allText(get('detail-body')),/gpt-effective/);
  get('detail').close();click(get('content'),'← All tasks');const back=take();back.resolve(reply({error:'Usage unavailable'},false));await tick();
  assert.match(allText(get('content')),/Usage unavailable/);
  click(get('content'),'Retry');const retry=take();retry.resolve(reply(data(retry.url,'',true)));await tick();
  assert.match(allText(get('content')),/No records/);click(get('content'),'Tokens');assert.match(allText(get('content')),/No known values/);
});
