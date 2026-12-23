import {requestApi} from './api.js';
import {$,element,button,formatNumber,formatDateTime,queryParams,table,stats,stacked,timezone} from './components.js';
import {localInput,localInstant,timeLabel,chartSamples} from './usage-helpers.js';
function createUsageView({load,select,showNotice,openDetails,getDetailVersion,showJobDetails,connectionIdentity}){
const presets=[['1h','1 hour',1],['6h','6 hours',6],['24h','24 hours',24],['3d','3 days',72],['7d','7 days',168],['30d','30 days',720],['90d','90 days',2160],['custom','Custom']];
const usageMetrics=[['input','Input tokens'],['cached','Cached input'],['uncached','Uncached input'],['output','Output tokens'],['reasoning','Reasoning output'],['duration_seconds','Runner wall-clock (s)']];
let usagePreset='7d',usageRange=null,usageBucket='auto',usageAccount='',usageAccounts=[],usageTask=null,usageOffset=0,usageMetric='input',usageSort='default',usageOrder='desc',usageView='economics',quotaChartMetric='weekly',tokenChartMetric='input',usageChartAccount='';
let customFrom='',customTo='';
function resolvedUsageRange(){
  if(!usageRange){
    const hours=presets.find(p=>p[0]===usagePreset)?.[2]??168,to=new Date();
    const from=new Date(to);
    if(usagePreset==='7d'){from.setHours(0,0,0,0);from.setDate(from.getDate()-6);}
    else from.setTime(+to-hours*3600000);
    usageRange={from:from.toISOString(),to:to.toISOString()};
  }
  return usageRange;
}
function usageParams(){
  return {...resolvedUsageRange(),timezone,bucket:usageBucket,account:usageAccount,task:usageTask?.task_id??undefined,unlinked:usageTask&&usageTask.task_id===null?'true':undefined,offset:usageOffset,limit:30,metric:usageMetric,economic_metric:taskEconomicKey||undefined,sort:usageSort,order:usageOrder};
}
const accountLabel=id=>usageAccounts.find(a=>a.id===id)?.label??(id?'Codex · '+id.slice(0,8):'Unknown account');
const accountIds=()=>usageAccount?[usageAccount]:usageAccounts.map(a=>a.id);
const pct=v=>v==null?'—':formatNumber(Math.round(v*1000)/10)+'%';
const fmt=v=>v==null?'—':new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(v);
const metricOf=(r,metric)=>metric==='5h'||metric==='weekly'?r.quota.find(q=>q.account===accountIds()[0]&&q.window===metric):r.metrics[metric];
const metricLabel=k=>usageMetrics.find(x=>x[0]===k)?.[1]??(k==='5h'?'5h quota (pp)':'Weekly quota (pp)');
function renderUsageFilters(filters=$('filters')){
  filters.replaceChildren(select('Period',presets.map(([k,label])=>[k,label]),usagePreset,v=>{
    if(v==='custom'){const r=resolvedUsageRange();customFrom=localInput(new Date(r.from));customTo=localInput(new Date(r.to));usagePreset=v;renderUsageFilters(filters);return;}
    usagePreset=v;usageRange=null;usageOffset=0;load();
  }));
  if(usagePreset==='custom'){
    const input=(title,value,set)=>{const l=element('label',title),i=element('input');i.type='datetime-local';i.value=value;i.oninput=()=>set(i.value);l.append(i);return l;};
    filters.append(input('From',customFrom,v=>customFrom=v),input('To',customTo,v=>customTo=v),button('Apply',()=>{
      try{const from=localInstant(customFrom),to=localInstant(customTo),duration=Date.parse(to)-Date.parse(from);
        if(duration<=0||duration>90*86400000)throw Error('Choose a positive range of at most 90 days');
        usageRange={from,to};usageOffset=0;load();
      }catch(e){showNotice(e.message,true);}
    }));
  }
  if(usageTask)filters.append(button('← All tasks',()=>{usageTask=null;usageOffset=0;load();}));
}
function gaugeCards(data){
  const cards=element('div',null,'usage-gauges');
  for(const g of data.gauges){
    const card=element('div',null,'stat');
    card.append(element('span',accountLabel(g.account)+' · '+(g.window==='weekly'?'Weekly':'5-hour')+(g.plan?' · '+g.plan:'')),element('strong',g.used_percent==null||g.remaining_percent==null?'Unknown':fmt(g.remaining_percent)+'% remaining'));
    if(g.used_percent!=null&&g.remaining_percent!=null){const p=element('progress');p.max=100;p.value=g.remaining_percent;p.setAttribute('aria-label',g.window+' quota remaining: '+fmt(g.remaining_percent)+'%');p.className=g.remaining_percent<=10?'quota-low':g.remaining_percent<=25?'quota-warning':'quota-ok';card.append(p);}
    card.append(element('p','Reset: '+formatDateTime(g.reset_at)));
    const age=g.fetched_at?Math.max(0,Math.round((Date.now()-Date.parse(g.fetched_at))/60000)):null;
    card.append(element('p',(g.status==='observed'?'Updated':g.status)+(age==null?'':' · '+age+' min ago')+(g.last_http_status>=400?' · HTTP '+g.last_http_status:''),g.status==='observed'?'muted':'error'));
    cards.append(card);
  }
  if(!data.gauges.length)cards.append(element('p','No account observations yet.','muted'));
  return cards;
}
function coverageDetails(data){
  const t=data.total,c=data.coverage,d=element('details'),partial=c.uncertain||c.ambiguous_rows>0||c.missing_job_facts>0||c.terminal_without_completion>0||t.unknown_account_executions>0;
  d.append(element('summary',partial?'Data coverage · limitations':'Data coverage'));
  d.append(element('p',(c.uncertain?'Historical run coverage uncertain. ':'Job capture coverage start: ')+formatDateTime(c.start)+' · Last drained: '+formatDateTime(c.last_drained)+' · Retention: '+c.retention_days+' days.'),
    element('p',c.ambiguous_rows+' ambiguous execution rows excluded; '+c.missing_job_facts+' Jobs with resource events but no retained terminal fact; '+c.terminal_without_completion+' terminal rows without completion time (all retained). '+t.unknown_account_executions+' executions with unknown account.'),
    table(['Completed','Failed','Cancelled','Executed terminal Jobs','Unstarted cancelled','Agent executions','No Tasks runner invocation','Jobs with recorded executions'],[[t.runs.completed,t.runs.failed,t.runs.cancelled,t.executed_runs,t.unstarted_cancelled,t.executions,fmt(t.no_runner_runs),t.jobs_with_telemetry]]),
    element('p','Totals use execution finish time; completed-Job averages use the Job completion cohort with complete evidence for each metric. Unknown ≠ zero. Account-scoped Jobs are associated counts; full-run averages and no-runner counts are not attributed under a scope filter.'));
  if(data.gauges.length)d.append(table(['Account','Window','Last observation','Provider data as of','HTTP status'],data.gauges.map(g=>[accountLabel(g.account),g.window,formatDateTime(g.last_observed),formatDateTime(g.data_as_of),g.last_http_status])));
  return d;
}
let economicChartKey='',taskEconomicKey='',taskEconomicChosen=false;
const economicKey=m=>JSON.stringify([m.connection_id,m.kind,m.id,m.scenario]);
function economicHistory(data){
  const box=element('section',null,'chart-panel'),tools=element('div',null,'actions'),plot=element('div');
  box.append(element('h2','Historical economics'),tools,plot);
  const names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
  const key=m=>JSON.stringify([m.connection_id,m.kind,m.id,m.scenario]);
  const options=(data.total.economics??[]).filter(m=>m.scenario==='actual').map(m=>[key(m),(names.get(m.connection_id)??m.connection_id)+' · '+m.label]);
  if(!options.length){plot.append(element('p','Configure pricing to view historical economics.'));return box;}
  if(!options.some(o=>o[0]===economicChartKey))economicChartKey=options[0][0];
  function draw(){
    const m=data.total.economics.find(m=>key(m)===economicChartKey);
    tools.replaceChildren(select('Economic metric',options,economicChartKey,v=>{economicChartKey=v;draw();}));
    const samples=data.series.map(b=>({time:b.start,metric:b.economics.find(x=>key(x)===economicChartKey),models:b.economic_stacks?.find(x=>x.key===economicChartKey)?.models??[]}));
    const daily=data.range.bucket==='1d',capacity=daily?m.daily_capacity:null;
    const peak=Math.max(0,...samples.map(s=>s.metric?.total??0));
    const showCapacity=capacity!=null&&capacity<=Math.max(1,peak*1.25);
    const max=Math.max(1,peak*1.1,showCapacity?capacity:0);
    const svg=(tag,attrs={})=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
    const graph=svg('svg',{viewBox:'0 0 760 235',role:'img','aria-label':'Economic consumption by model',class:'usage-chart'});
    const colors=['#4477aa','#66aa99','#cc6677','#aa4499','#ddaa33','#228833','#88ccee','#999933','#882255','#777777','#44aa99','#ccbb44','#888888'];
    const models=[...new Set(samples.flatMap(s=>s.models.map(x=>x.model)))].sort(),color=name=>colors[models.indexOf(name)%colors.length];
    const y=v=>195-160*v/max,w=680/Math.max(1,samples.length);
    for(const fraction of [0,.5,1]){const v=max*fraction,yy=y(v);graph.append(svg('line',{x1:60,x2:740,y1:yy,y2:yy,stroke:'currentColor','stroke-opacity':'.15'}));const label=svg('text',{x:55,y:yy+4,'text-anchor':'end',fill:'currentColor','font-size':11});label.textContent=fmt(v);graph.append(label);}
    for(const [i,s] of samples.entries()){
      let sum=0;for(const part of s.models){const rect=svg('rect',{x:60+i*w+w*.12,y:y(sum+part.amount),width:w*.76,height:160*part.amount/max,fill:color(part.model),opacity:s.metric.samples<s.metric.eligible ? .65 : 1});const title=svg('title');title.textContent=timeLabel(s.time)+' · '+part.model+' · '+fmt(part.amount)+' '+m.unit;rect.append(title);graph.append(rect);sum+=part.amount;}
      if(samples.length<=14||i===0||i===samples.length-1){const label=svg('text',{x:60+(i+.5)*w,y:213,'text-anchor':'middle',fill:'currentColor','font-size':10});label.textContent=new Date(s.time).toLocaleDateString(undefined,{month:'short',day:'numeric'});graph.append(label);}
    }
    if(showCapacity){graph.append(svg('line',{x1:60,x2:740,y1:y(capacity),y2:y(capacity),stroke:'currentColor','stroke-dasharray':'5 3'}));const label=svg('text',{x:738,y:y(capacity)-5,'text-anchor':'end',fill:'currentColor','font-size':11});label.textContent='100% daily budget';graph.append(label);}
    const legend=element('div',null,'actions');for(const name of models){const item=element('span','● '+name);item.style.color=color(name);legend.append(item);}
    const details=element('details');details.append(element('summary','Values and coverage'),table(['Bucket','Total ('+m.unit+')','Known / eligible'],samples.map(s=>[timeLabel(s.time),fmt(s.metric?.total),(s.metric?.samples??0)+' / '+(s.metric?.eligible??0)])));
    plot.replaceChildren(graph,legend,element('p',capacity!=null&&!showCapacity?'Daily budget: '+fmt(capacity)+' '+m.unit+' (above chart scale).':'','muted'),element('p','Current tariffs · '+m.unit+' · faded columns indicate partial coverage; unknown values are not zero. Current day may be partial.','muted'),details);
  }
  draw();return box;
}
function economicOverview(data){
  const section=element('section'),daily=data.daily_economics;
  section.append(element('h2','Daily economics'),element('p','Current local day · within selected range · '+(daily?.date??'')+' · estimates at current configured tariffs.','muted'));
  const names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
  const metrics=daily?.metrics??[];
  if(!metrics.length)section.append(element('p','No pricing configured. Edit a Connection to add tariffs.'));
  else if(!daily.executions)section.append(element('p','No recorded executions today within the selected range.','muted'));
  if(daily?.unknown_connection_executions)section.append(element('p',daily.unknown_connection_executions+' executions without a known Connection; excluded from actual estimates.','muted'));
  const group=element('section',null,'economic-group');
    for(const m of metrics.filter(x=>x.scenario==='actual'&&x.primary)){
      const row=element('div',null,'economic-row'),label=element('div',null,'economic-label');
      label.append(element('span',(names.get(m.connection_id)??m.connection_id)+' · '+m.label),
        element('strong',m.total==null?'Unavailable':fmt(m.total)+' '+m.unit+(m.daily_percent==null?'':' · '+fmt(m.daily_percent)+'%')));
      row.append(label);
      if(m.kind==='budget'&&m.daily_percent!=null){
        const p=element('progress');p.max=100;p.value=Math.min(100,m.daily_percent);p.setAttribute('aria-label',fmt(m.daily_percent)+'% of daily budget');row.append(p);
      }
      row.append(element('p',(m.samples??0)+' / '+m.eligible+' applicable executions'+(m.daily_capacity==null?'':' · '+fmt(m.daily_capacity)+' '+m.unit+'/day'),'muted'));
      group.append(row);
    }
  section.append(group);
  const secondary=element('details');secondary.append(element('summary','Provider account telemetry'),gaugeCards(data));section.append(secondary);
  return section;
}
function quotaOverview(data){
  const section=element('section'),t=data.total;
  section.append(element('h2','Current account quota'),element('p','Independent of the selected period and Task.'),gaugeCards(data),
    element('h2','Consumption in selected period'),
    table(['Account','Window','Total (pp)','Avg / execution (pp)','Avg / completed Job (pp)'],t.quota.map(q=>[accountLabel(q.account),q.window,usageValue(q.total,q.samples,q.eligible),fmt(q.average),usageValue(q.average_per_completed_job,q.completed_samples,data.scope.account?null:t.runs.completed)])),
    element('p','Attributed session usage in percentage points, not a change in account utilization. Totals can exceed 100 pp across resets.'));
  return section;
}
function tokenOverview(data){
  const t=data.total,m=t.metrics,section=element('section');
  section.append(stats([['Input tokens',usageValue(m.input.total,m.input.samples,t.executions)],['Output tokens',usageValue(m.output.total,m.output.samples,t.executions)],['Uncached input',usageValue(m.uncached.total,m.uncached.samples,t.executions)],['Cache ratio',pct(t.cache_ratio)]]));
  // Keep coverage explanations separate from compact totals.
  const metrics=element('details');
  metrics.append(element('summary','Token and duration breakdown'),table(['Metric','Total','Avg / execution','Avg / completed Job'],usageMetrics.map(([key,label])=>{const v=m[key];return [label,usageValue(v.total,v.samples,t.executions),fmt(v.average),usageValue(v.average_per_completed_job,v.completed_samples,data.scope.account?null:t.runs.completed)];})),element('p','Cached input is included in input; reasoning may be included in output.'));
  return {section,metrics};
}
// Only annotate a number when evidence is partial. Unknown stays distinct from zero.
function usageValue(value,known,eligible){
  return fmt(value)+(value!=null&&eligible!=null&&known!=null&&known<eligible?' *':'');
}
function modelBreakdown(data){
  const d=element('details');
  d.append(element('summary','Model / reasoning effort'),table(['Requested model','Requested effort','Effective model','Effective effort','Input tokens','Output tokens','Cache ratio'],data.models.map(m=>[m.requested_model??'Default / unknown',m.requested_effort??'Default / unknown',m.effective_model??'Unknown',m.effective_effort??'Unknown',fmt(m.metrics.input.total),fmt(m.metrics.output.total),pct(m.cache_ratio)])));
  if(data.models_truncated)d.append(element('p','Model breakdown truncated.'));
  return d;
}
function usageChart(data,view){
  const box=element('section',null,'chart-panel'),toolbar=element('div',null,'actions'),plot=element('div');
  const quota=view==='quotas',metricOptions=quota?[['5h','5h consumption (pp)'],['weekly','Weekly consumption (pp)'],['util_5h','5h account utilization (%)'],['util_weekly','Weekly account utilization (%)']]:usageMetrics;
  let usageChartMetric=quota?quotaChartMetric:tokenChartMetric;
  const accounts=accountIds();if(!accounts.includes(usageChartAccount))usageChartAccount=accounts[0]??'';
  function draw(){
    const accountMetric=usageChartMetric==='5h'||usageChartMetric==='weekly'||usageChartMetric.startsWith('util_');
    toolbar.replaceChildren(select('Chart',metricOptions,usageChartMetric,v=>{usageChartMetric=v;if(quota)quotaChartMetric=v;else tokenChartMetric=v;draw();}));
    if(accountMetric&&accounts.length>1)toolbar.append(select('Account',accounts.map(id=>[id,accountLabel(id)]),usageChartAccount,v=>{usageChartAccount=v;draw();}));
    const samples=chartSamples(data,usageChartMetric,usageChartAccount),known=samples.filter(s=>s.value!==null),max=usageChartMetric.startsWith('util_')?100:Math.max(1,...known.map(s=>s.value));
    const details=element('details');details.append(element('summary','Chart data (including coverage)'),table(['Bucket (local time)','Value','Coverage'],samples.map(s=>[timeLabel(s.time),fmt(s.value),s.coverage])));
    if(!known.length){plot.replaceChildren(element('p','No known values for this metric.'),details);return;}
    const svg=(tag,attrs={})=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));return n;};
    const graph=svg('svg',{viewBox:'0 0 760 215',role:'img','aria-label':metricOptions.find(x=>x[0]===usageChartMetric)?.[1]??'Usage chart',class:'usage-chart'});
    const x=i=>48+i*692/Math.max(1,samples.length-1),y=v=>180-155*v/max;
    for(const fraction of [0,.5,1]){
      const yy=y(max*fraction);graph.append(svg('line',{x1:48,y1:yy,x2:740,y2:yy,stroke:'currentColor','stroke-opacity':'.16'}));
      const label=svg('text',{x:42,y:yy+4,'text-anchor':'end',fill:'currentColor','font-size':11});label.textContent=fmt(max*fraction);graph.append(label);
    }
    let previous=null;
    for(const [i,s] of samples.entries()){
      if(s.value===null){previous=null;continue;}
      if(previous&&(!usageChartMetric.startsWith('util_')||previous.s.reset===s.reset))graph.append(svg('line',{x1:x(previous.i),y1:y(previous.s.value),x2:x(i),y2:y(s.value),stroke:'var(--accent)','stroke-width':2,...(s.partial||previous.s.partial?{'stroke-dasharray':'4 3'}:{})}));
      const dot=svg('circle',{cx:x(i),cy:y(s.value),r:samples.length>100?2:3,fill:s.partial?'var(--sb-surface)':'var(--accent)',stroke:'var(--accent)','stroke-width':1.5});
      const title=svg('title');title.textContent=timeLabel(s.time)+': '+fmt(s.value)+' · '+s.coverage;dot.append(title);graph.append(dot);previous={i,s};
    }
    const first=svg('text',{x:48,y:204,fill:'currentColor','font-size':11}),last=svg('text',{x:740,y:204,fill:'currentColor','font-size':11,'text-anchor':'end'});
    first.textContent=timeLabel(samples[0].time);last.textContent=timeLabel(samples.at(-1).time);graph.append(first);if(samples.length>1)graph.append(last);
    plot.replaceChildren(graph,element('p','Gaps: unknown · hollow points/dashed lines: partial coverage'+(usageChartMetric.startsWith('util_')?' · lines break at resets.':'.')),details);
  }
  box.append(toolbar,plot);draw();return box;
}
function usagePager(next,count){const p=element('div',null,'actions'),prev=button('Previous',()=>{usageOffset=Math.max(0,usageOffset-30);load();}),more=button('Next',()=>{usageOffset=next;load();});prev.disabled=usageOffset===0;more.disabled=next===null;p.append(prev,element('span',count+' records · page '+(Math.floor(usageOffset/30)+1)),more);return p;}
function taskEconomicOptions(data){
  const names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
  return (data.total.economics??[]).filter(m=>m.scenario==='actual'&&m.primary&&m.daily_capacity>0).map(m=>[economicKey(m),m.label+(data.total.economics.filter(x=>x.scenario==='actual'&&x.label===m.label).length>1?' · '+(names.get(m.connection_id)??m.connection_id):'')]);
}
function taskEconomicSelector(data){
  return select('Economic metric',[['','Tokens / provider telemetry'],...taskEconomicOptions(data)],taskEconomicKey,v=>{taskEconomicChosen=true;taskEconomicKey=v;usageSort=v?'average_job':'total';usageOffset=0;load();});
}
function economicTaskMetric(t){return t.economics?.find(m=>economicKey(m)===taskEconomicKey);}
async function showTaskEconomics(task){
  const version=openDetails('Task Economics · '+(task.task_id??'Unlinked'));
  try{
    const data=await requestApi('usage?'+queryParams({...usageParams(),task:task.task_id??undefined,unlinked:task.task_id===null?'true':undefined,offset:0,limit:1}));
    if(version!==getDetailVersion())return;
    const body=$('detail-body'),names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
    const label=m=>(names.get(m.connection_id)??m.connection_id)+' · '+m.label;
    const amount=(m,total,jobs)=>stacked(fmt(100*total/jobs/m.daily_capacity)+'%',fmt(total/jobs)+' '+m.unit);
    const pairs=data.task_comparisons??[];
    body.replaceChildren(element('p','Average per completed Job · same observed executions and models in each comparison · current tariffs.','muted'));
    if(!pairs.length)body.append(element('p','No comparable completed Jobs with complete pricing and telemetry in this period.'));
    else body.append(table(['Actual budget','Actual / Job','Alternative budget','Alternative / Job','Matched Jobs'],pairs.map(p=>[label(p.source),amount(p.source,p.source_total,p.jobs),label(p.target),amount(p.target,p.target_total,p.jobs),p.jobs])));
  }catch(e){if(version===getDetailVersion())$('detail-body').replaceChildren(element('p',e.message));}
}
function usageTaskTable(data){
  const box=element('section'),tools=element('div',null,'actions'),metricOptions=[...usageMetrics,...(accountIds().length===1?[['5h','5h quota (pp)'],['weekly','Weekly quota (pp)']]:[])];
  if(usageSort==='default')usageMetric=accountIds().length===1?'weekly':'input';
  tools.append(taskEconomicSelector(data));
  if(!taskEconomicKey)tools.append(select('Metric',metricOptions,usageMetric,v=>{usageMetric=v;usageSort='total';usageOffset=0;load();}));
  if(!taskEconomicKey)tools.append(select('Sort',[['total','Total'],['average_job','Avg / completed Job'],['average','Avg / execution'],['cache_ratio','Cache ratio']],usageSort==='default'?'total':usageSort,v=>{usageSort=v;usageOffset=0;load();}));
  tools.append(select('Order',[['desc','Descending'],['asc','Ascending']],usageOrder,v=>{usageOrder=v;usageOffset=0;load();}));
  const budgets=(data.total.economics??[]).filter(m=>m.primary&&m.scenario==='actual'&&m.daily_capacity>0);
  const names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
  const label=m=>budgets.filter(b=>b.label===m.label).length>1?(names.get(m.connection_id)??m.connection_id)+' · '+m.label:m.label;
  const rows=data.tasks.map(t=>{
    const name=element('div');
    name.append(button(t.task_id??'Unlinked',()=>{usageTask={task_id:t.task_id};usageOffset=0;load();},'link'));
    if(t.executions>0){const compare=button('Economics',()=>showTaskEconomics(t),'link');compare.setAttribute('aria-label','Task economics · '+(t.task_id??'Unlinked'));name.append(compare);}
    if(t.no_runner_runs>0&&t.executions===0)name.append(element('p','Verified no-runner Jobs','muted'));
    if(taskEconomicKey)return [name,...budgets.map(b=>{
      const v=t.economics?.find(m=>economicKey(m)===economicKey(b)),a=v?.average_per_completed_job;
      const cell=element('span',a==null?'—':usageValue(100*a/b.daily_capacity,v.completed_samples,v.completed_eligible)+'%');
      if(a!=null)cell.title=fmt(a)+' '+b.unit+' / completed Job · '+v.completed_samples+' / '+v.completed_eligible+' applicable Jobs';
      return cell;
    })];
    const m=metricOf(t,usageMetric);
    return [name,usageValue(m?.total,m?.samples,m?.eligible??t.executions),usageValue(m?.average_per_completed_job,m?.completed_samples,data.scope.account?null:t.runs.completed),usageValue(m?.average,m?.samples,m?.eligible??t.executions),pct(t.cache_ratio)];
  });
  box.append(tools,table(taskEconomicKey?['Task',...budgets.map(label)]:['Task','Total · '+metricLabel(usageMetric),'Avg / completed Job','Avg / execution','Cache ratio'],rows),usagePager(data.next_offset,data.task_count));
  if(taskEconomicKey)box.append(element('p','Average share of daily budget per completed Job · actual consumption at current tariffs.','muted'));
  if(data.scope.account)box.append(element('p','Completed-Job averages are available for the unfiltered account scope.'));
  return box;
}
function usageTaskDetail(data){
  const box=element('section'),t=data.total;
  box.append(stats([['Input tokens',usageValue(t.metrics.input.total,t.metrics.input.samples,t.executions)],['Output tokens',usageValue(t.metrics.output.total,t.metrics.output.samples,t.executions)],['Cache ratio',pct(t.cache_ratio)]]));
  if(t.quota.length)box.append(table(['Account','Window','Total (pp)','Avg / completed Job (pp)'],t.quota.map(q=>[accountLabel(q.account),q.window,usageValue(q.total,q.samples,q.eligible),fmt(q.average_per_completed_job)])));
  box.append(taskEconomicSelector(data));
  if(taskEconomicKey){const m=economicTaskMetric(t);box.append(stats([['Total',usageValue(m?.total,m?.samples,m?.eligible)],['Avg / completed Job',usageValue(m?.average_per_completed_job,m?.completed_samples,m?.completed_eligible)],['Avg / execution',usageValue(m?.average,m?.samples,m?.eligible)]]));}
  box.append(element('h2','Jobs'),table(['Job','Completed','Usage · '+(taskEconomicKey?(economicTaskMetric(t)?.unit??''):metricLabel(usageMetric))],data.jobs.map(j=>{
    const name=element('div');
    name.append(j.live?button(j.job_id,()=>showJobDetails(j),'link'):element('span',j.job_id+' (expired)'));
    name.append(element('p',jobStateLabel(j.state)+(j.no_runner?' · No Tasks runner invocation':!j.complete?' · Incomplete coverage':''),'muted'));
    const m=taskEconomicKey?economicTaskMetric(j.metrics):metricOf(j.metrics,usageMetric);
    return [name,formatDateTime(j.completed_on),j.no_runner&&!taskEconomicKey?'0':usageValue(m?.total,m?.samples,m?.eligible??j.metrics.executions)];
  })),usagePager(data.job_next_offset,data.job_count),modelBreakdown(data));
  return box;
}
let usageProfile='';
function renderProfileUsage(data,profiles){
  const box=element('section'),rows=data.profiles??[],options=[['','All profiles'],...(data.profile_options??[]).map(p=>[p.id??'unknown',p.name??p.id??'Legacy / unknown'])];
  if(usageProfile&&!options.some(x=>x[0]===usageProfile))options.push([usageProfile,usageProfile]);
  box.append(element('h2','By LLM Profile'),element('p','Execution attribution only. Icons show current profile configuration, not historical privacy or billing guarantees. Account quota gauges and completed-job averages are not scoped by profile.','muted'),select('Profile',options,usageProfile,v=>{usageProfile=v;load();}),
    table(['Profile (recorded name)','Executions','Input tokens','Output tokens','Cache ratio'],rows.map(p=>[stacked(connectionIdentity(p.profile_name??'Legacy / unknown',profiles.find(x=>x.id===p.profile_id),null),(p.model??'Unknown model')+' · '+(p.reasoning_effort??'Unknown effort')),p.executions,usageValue(p.metrics.input.total,p.metrics.input.samples,p.executions),usageValue(p.metrics.output.total,p.metrics.output.samples,p.executions),pct(p.cache_ratio)])));
  const names=new Map((data.economic_connections??[]).map(c=>[c.id,c.name]));
  const economicRows=rows.flatMap(p=>(p.economics??[]).filter(m=>m.scenario==='actual'&&m.primary&&m.eligible>0).map(m=>[
    stacked(p.profile_name??'Legacy / unknown',(p.model??'Unknown model')+' · '+(p.reasoning_effort??'Unknown effort')),
    names.get(m.connection_id)??m.connection_id,m.label,
    usageValue(m.total,m.samples,m.eligible)+' '+m.unit,
    usageValue(m.average,m.samples,m.eligible)+' '+m.unit,
    m.daily_percent==null?'—':fmt(m.daily_percent)+'%',m.samples+' / '+m.eligible
  ]));
  if(economicRows.length)box.append(element('h3','Profile economics'),element('p','Current tariffs · selected-period totals expressed as a share of one daily budget, not daily utilization.','muted'),table(['Profile','Connection','Budget / currency','Total','Avg / execution','Daily budget equivalent','Known / eligible'],economicRows));
  if(data.profiles_truncated)box.append(element('p','Profile results truncated; select a profile.'));
  return box;
}
function renderUsage(data,content,profiles){
  usageAccounts=data.accounts;$('filters').replaceChildren();
  const views=element('nav',null,'usage-tabs'),panel=element('div',null,'usage-panel');
  views.setAttribute('aria-label','Usage sections');
  function draw(){
    views.replaceChildren();
    for(const [id,title] of [['economics','Economics'],['quotas','Provider quotas'],['tokens','Tokens'],['tasks','By Task'],['profiles','By Profile']]){
      const b=button(title,()=>{usageView=id;draw();});
      if(usageView===id)b.setAttribute('aria-current','page');
      views.append(b);
    }
    if(usageView==='tasks'&&!usageTask){
      const metrics=data.total.economics??[];
      const preferred=metrics.find(m=>m.primary&&m.scenario==='actual'&&m.daily_capacity>0&&m.samples>0)??metrics.find(m=>m.primary&&m.scenario==='actual'&&m.daily_capacity>0);
      if(!taskEconomicChosen&&preferred&&!taskEconomicKey){taskEconomicKey=economicKey(preferred);usageSort='average_job';usageOffset=0;load();return;}
      if(taskEconomicKey&&!taskEconomicOptions(data).some(([key])=>key===taskEconomicKey)){taskEconomicKey='';usageSort='total';usageOffset=0;load();return;}
    }
    const coverage=coverageDetails(data),note=element('p','— unknown · * partial coverage','muted');
    if(usageView==='economics')panel.replaceChildren(economicOverview(data),economicHistory(data),note,coverage);
    else if(usageView==='quotas')panel.replaceChildren(quotaOverview(data),usageChart(data,'quotas'),note,coverage);
    else if(usageView==='tokens'){
      const tokens=tokenOverview(data);panel.replaceChildren(tokens.section,usageChart(data,'tokens'),note,tokens.metrics,modelBreakdown(data),coverage);
    }else if(usageView==='profiles')panel.replaceChildren(renderProfileUsage(data,profiles),note,coverage);
    else panel.replaceChildren(usageTask?usageTaskDetail(data):usageTaskTable(data),note,coverage);
  }
  const toolbar=element('div',null,'usage-toolbar'),period=element('div',null,'usage-period');
  renderUsageFilters(period);toolbar.append(views,period);content.replaceChildren(toolbar,...(usageTask?[element('h2','Usage · '+(usageTask.task_id??'Unlinked'))]:[]),panel);
  draw();
}
function jobUsageDetail(rows,connections=[]){
  const box=element('section');
  box.append(element('h2','Attributed Codex usage'));
  if(rows===null||rows===undefined){box.append(element('p','Analytics unavailable'));return box;}
  box.append(table(['Attempt','Step','Account','5h (pp)','Weekly (pp)','Requested model / effort','Effective model / effort','Latest observation','Status'],rows.map(r=>[r.attempt,r.step_index,accountLabel(r.account),fmt(r.quota.find(q=>q.window==='5h')?.consumption_pp),fmt(r.quota.find(q=>q.window==='weekly')?.consumption_pp),(r.requested_model??'Unknown')+' / '+(r.requested_effort??'Unknown'),(r.effective.model??'Unknown')+' / '+(r.effective.effort??'Unknown'),formatDateTime(r.last_observed),r.observed_status??'unknown'])));
  const economics=element('section');economics.append(element('h2','Execution economics'),element('p','Current configured tariffs · alternatives reuse observed tokens.','muted'));
  const names=new Map(connections.map(c=>[c.id,c.name]));
  for(const r of rows){
    const e=r.economics;if(!e)continue;
    const d=element('details');d.append(element('summary','Attempt '+r.attempt+' / step '+r.step_index+' · '+(e.model??'Unknown model')+' · '+e.model_source));
    const values=[];
    if(!e.actual)values.push(['Actual',r.connection_name??r.connection_id??'Unknown', '—','Unavailable',e.actual_unavailable??'Unknown']);
    for(const [scenario,results] of [['Actual',e.actual?[e.actual]:[]],['Hypothetical',e.hypothetical??[]]])for(const v of results){
      const name=names.get(v.connection_id)??v.connection_id;
      if(v.reason)values.push([scenario,name,'—','Unavailable',v.reason]);
      for(const b of v.budgets??[])values.push([scenario,name,b.label,b.amount==null?'Unavailable':fmt(b.amount)+' '+b.unit+' · '+fmt(b.daily_percent)+'%',b.reason??'Estimated']);
      if(v.currency)values.push([scenario,name,v.currency.currency,v.currency.amount==null?'Unavailable':fmt(v.currency.amount)+' '+v.currency.currency,v.currency.reason??'Estimated']);
    }
    d.append(table(['Scenario','Connection','Metric','Amount','Status'],values));economics.append(d);
  }
  box.append(economics);
  for(const r of rows.filter(r=>r.groups?.length>1)){const d=element('details');d.append(element('summary','Effective groups · attempt '+r.attempt+' / step '+r.step_index),table(['Model','Effort','Speed','5h (pp)','Weekly (pp)'],r.groups.map(g=>[g.model,g.effort,g.speed,fmt(g.quota['5h']),fmt(g.quota.weekly)])));box.append(d);}
  return box;
}


return {usageParams,renderUsageFilters,renderUsage,jobUsageDetail,getProfile:()=>usageProfile,refreshRange:()=>{if(usagePreset!=='custom')usageRange=null;}};
}
export {createUsageView};
