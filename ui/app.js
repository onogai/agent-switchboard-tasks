'use strict';
const $=id=>document.getElementById(id);
const e=(tag,value,cls)=>{const n=document.createElement(tag);if(value!==undefined&&value!==null)n.textContent=String(value);if(cls)n.className=cls;return n;};
const btn=(label,fn,cls)=>{const n=e('button',label,cls);n.type='button';n.onclick=fn;return n;};
const fmt=v=>v===null||v===undefined?'—':new Intl.NumberFormat().format(Number(v));
const date=v=>v?new Date(v).toLocaleString():'—';
const duration=(start,end)=>start&&end?Math.max(0,Math.round((Date.parse(end)-Date.parse(start))/1000))+'s':'—';
const json=v=>e('pre',JSON.stringify(v,null,2));
const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
const query=p=>new URLSearchParams(Object.entries(p).filter(([,v])=>v!==''&&v!==undefined&&v!==null));
let tab='tasks',epoch=0,detailEpoch=0,offset=0,taskFilter='',stateFilter='',period='24',days='7',busy=false;
const notice=(s,error=false)=>{$('notice').textContent=s;$('notice').className=error?'error':'';};
async function request(path,body){
  const opts={credentials:'same-origin',cache:'no-store'};
  if(body!==undefined){
    const session=await fetch('/admin/api/session',opts);
    if(!session.ok)throw Error('Manager session unavailable');
    const auth=await session.json();
    if(!auth.authenticated||!auth.csrf_token)throw Error('Sign in to Manager again');
    Object.assign(opts,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':auth.csrf_token},body:JSON.stringify(body)});
  }
  const r=await fetch('api/'+path,opts);
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Error(data.error||'HTTP '+r.status);
  return data;
}
function table(headers,rows){
  const wrap=e('div',null,'scroll'),t=e('table'),head=e('thead'),hr=e('tr'),body=e('tbody');
  for(const h of headers)hr.append(e('th',h));head.append(hr);t.append(head,body);
  for(const row of rows){const tr=e('tr');for(const v of row){const td=e('td');if(v instanceof Node)td.append(v);else td.textContent=v??'—';tr.append(td);}body.append(tr);}
  if(!rows.length){const tr=e('tr'),td=e('td','No records','muted');td.colSpan=headers.length;tr.append(td);body.append(tr);}
  wrap.append(t);return wrap;
}
function stats(items){const box=e('div',null,'stats');for(const [label,value] of items){const card=e('div',null,'stat');card.append(e('strong',value),e('span',label));box.append(card);}return box;}
function select(label,values,value,fn){const box=e('label',label),s=e('select');for(const [v,t] of values){const o=e('option',t);o.value=v;s.append(o);}s.value=value;s.onchange=()=>fn(s.value);box.append(s);return box;}
function filterInput(){const box=e('label','Task ID'),n=e('input');n.value=taskFilter;n.placeholder='Exact task ID';n.onchange=()=>{taskFilter=n.value;offset=0;load();};box.append(n);return box;}
function setTab(next){tab=next;offset=0;for(const b of document.querySelectorAll('nav button')){if(b.dataset.tab===tab)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');}load();}
for(const b of document.querySelectorAll('nav button'))b.onclick=()=>setTab(b.dataset.tab);
$('refresh').onclick=()=>load();
$('close').onclick=()=>$('detail').close();
$('detail').addEventListener('close',()=>detailEpoch++);
function detail(title){const stamp=++detailEpoch;$('detail-title').textContent=title;$('detail-body').replaceChildren(e('p','Loading…'));if(!$('detail').open)$('detail').showModal();return stamp;}
async function taskDetail(t){
  const stamp=detail(t.task_id);
  try{const r=await request('task?'+query({task_id:t.task_id}));if(stamp!==detailEpoch)return;
    $('detail-body').replaceChildren(e('h2','Stored definition'),json(r.task),btn('View jobs',()=>{$('detail').close();taskFilter=String(t.task_id);stateFilter='';period='';setTab('jobs');}));
  }catch(err){if(stamp===detailEpoch)$('detail-body').replaceChildren(e('p',err.message,'error'));}
}
async function action(t,action){
  if(busy)return;
  if(action==='delete'&&!confirm('Delete schedule '+t.task_id+'? Existing Jobs are unaffected.'))return;
  if(action==='run'&&!confirm('Enqueue a new Job for '+t.task_id+'?'))return;
  busy=true;notice('Updating…');
  for(const b of $('content').querySelectorAll('button'))b.disabled=true;
  try{const r=await request('task/action',{task_id:t.task_id,action});notice(r.job_id?'Job queued: '+r.job_id:'Schedule updated');}
  catch(err){notice(err.message,true);}
  finally{busy=false;await load(true);}
}
async function jobDetail(j){
  const stamp=detail(j.task_id||j.job_id);
  try{const r=await request('job?'+query({job_id:j.job_id}));if(stamp!==detailEpoch)return;
    const body=$('detail-body'),job=r.job,executions=r.executions;
    body.replaceChildren(e('p',j.job_id+' · '+job.state),e('h2','Result'),json(job.output??null),e('h2','Execution telemetry'));
    if(executions===null)body.append(e('p','Telemetry unavailable'));else if(!executions.length)body.append(e('p','No recorded agent executions'));else body.append(table(['Attempt','Step','Status','Duration','Input','Cached input','Output','Requested model'],executions.map(x=>[x.attempt,x.step_name??'—',x.status,duration(x.started_at,x.finished_at),fmt(x.usage?.input_tokens),fmt(x.usage?.cached_input_tokens),fmt(x.usage?.output_tokens),x.model??'Unknown'])));
    if(r.executions_truncated)body.append(e('p','Execution list truncated.'));
    const controls=e('div',null,'actions'),a=e('input'),s=e('input'),type=e('select'),log=e('pre','Select an artifact.');a.type='number';a.min='0';a.value=String(job.retryCount??j.retry_count??0);
    s.type='number';s.min='0';s.value=String(executions?.find(x=>x.step_index!=null)?.step_index??0);
    for(const n of ['final','metadata','events','stderr','session']){const o=e('option',n);o.value=n;type.append(o);}
    const label=(title,node)=>{const l=e('label',title);l.append(node);return l;};
    controls.append(label('Attempt index (0-based)',a));controls.append(label('Step index (0-based)',s));controls.append(label('Artifact',type));
    let cursor=null,lastParams=null,reading=false;const more=btn('Next page',()=>read(true));more.disabled=true;
    async function read(next){
      if(reading||stamp!==detailEpoch)return;
      reading=true;more.disabled=true;
      try{const params=next?lastParams:{job_id:j.job_id,attempt_index:a.value,step_index:s.value,artifact:type.value};
        const data=await request('artifact?'+query({...params,...(next?cursor:{})}));if(stamp!==detailEpoch)return;
        log.textContent=data.text||'(empty artifact)';lastParams=params;cursor=data.next_offset===null?null:{offset:data.next_offset,line_byte_offset:data.next_line_byte_offset};
      }catch(err){log.textContent=err.message;cursor=null;}
      finally{reading=false;more.disabled=!cursor;}
    }
    controls.append(btn('Read',()=>read(false)),more);
    const raw=e('details');raw.append(e('summary','Raw metadata'),json(job));
    body.append(e('h2','Artifacts'),controls,log,raw);
  }catch(err){if(stamp===detailEpoch)$('detail-body').replaceChildren(e('p',err.message,'error'));}
}
function metricRows(rows,dimension){return rows.filter(r=>r.dimension===dimension);}
async function load(keepNotice=false,quiet=false){
  if(busy)return;
  const stamp=++epoch,current=tab,content=$('content'),filters=$('filters');
  if(!keepNotice)notice('');
  if(!quiet){filters.replaceChildren();
  if(current==='jobs'){
    filters.append(filterInput(),select('State',[['','All'],...['created','retry','active','completed','cancelled','failed'].map(x=>[x,x])],stateFilter,v=>{stateFilter=v;offset=0;load();}),select('Window',[['24','24 hours'],['168','7 days'],['720','30 days'],['','All retained']],period,v=>{period=v;offset=0;load();}));
  }else if(current==='usage')filters.append(select('Window',[['1','24 hours'],['7','7 days'],['30','30 days'],['90','90 days']],days,v=>{days=v;load();}));
  content.replaceChildren(e('p','Loading…'));}
  try{
    if(current==='tasks'){
      const data=await request('tasks');if(stamp!==epoch)return;
      content.replaceChildren(e('p','Executor claims: '+(data.claim_block_reason??'enabled')+' · Schedule pause does not stop existing Jobs.'),table(['Task','Cron / timezone','Schedule status','Next expected','Last job','Actions'],data.tasks.map(t=>{
        const actions=e('div',null,'actions');actions.append(btn(t.paused?'Resume':'Pause',()=>action(t,t.paused?'resume':'pause')),btn('Run now',()=>action(t,'run'),'primary'),btn('Delete',()=>action(t,'delete'),'danger'));
        const last=t.last?btn(t.last.state+' · '+date(t.last.created_on),()=>jobDetail({...t.last,task_id:t.task_id}),'link'):'—';
        return [btn(t.task_id,()=>taskDetail(t),'link'),t.cron+' · '+t.timezone,e('span',t.paused?'Paused':'Enabled',t.paused?'muted':'ok'),date(t.next),last,actions];
      })));
    }else if(current==='jobs'){
      const from=period?new Date(Date.now()-Number(period)*3600000).toISOString():undefined;
      const data=await request('jobs?'+query({task_id:taskFilter,state:stateFilter,created_from:from,offset,limit:50}));if(stamp!==epoch)return;
      const counts=Object.fromEntries(data.counts.map(x=>[x.state,x.count])),now=Object.fromEntries(data.current.map(x=>[x.state,x.count]));
      content.replaceChildren(e('p','Executor claims: '+(data.claim_block_reason??'enabled')),e('h2','Current queue · all tasks'),stats([['Queued',(now.created??0)+(now.retry??0)],['Active',now.active??0]]),e('h2','Matching retained jobs'),stats([['Completed',counts.completed??0],['Failed',counts.failed??0],['Cancelled',counts.cancelled??0]]),table(['Task / Job','State','Created','Duration','Retries'],data.jobs.map(j=>[btn(j.task_id??j.job_id,()=>jobDetail(j),'link'),e('span',j.state,j.state==='failed'?'error':j.state==='completed'?'ok':''),date(j.created_on),duration(j.started_on,j.completed_on),j.retry_count])));
      const pager=e('div',null,'actions'),prev=btn('Previous',()=>{offset=Math.max(0,offset-50);load();}),next=btn('Next',()=>{offset=data.next_offset;load();});prev.disabled=offset===0;next.disabled=data.next_offset===null;pager.append(prev,e('span','Offset '+offset),next);content.append(pager);
    }else{
      const data=await request('usage?'+query({days,timezone}));if(stamp!==epoch)return;
      const total=metricRows(data.groups,'total')[0]??{};
      const tokenCell=(r,key,samples)=>fmt(r[key])+(r[samples]!==r.executions?' ('+fmt(r[samples])+'/'+fmt(r.executions)+')':'');
      const values=r=>[fmt(r.jobs),fmt(r.executions),tokenCell(r,'input_tokens','input_samples'),tokenCell(r,'cached_input_tokens','cached_samples'),tokenCell(r,'output_tokens','output_samples'),fmt(r.avg_seconds)];
      content.replaceChildren(e('p','Recorded agent executions since '+date(data.from)+' · '+data.timezone+'. Best-effort telemetry; not account quota or billing. Cached input is included in input. Partial coverage is shown as samples / executions.'),stats([['Jobs with telemetry',fmt(total.jobs)],['Agent executions',fmt(total.executions)],['Input tokens',fmt(total.input_tokens)],['Cached input',fmt(total.cached_input_tokens)],['Output tokens',fmt(total.output_tokens)],['Input coverage',fmt(total.input_samples)+' / '+fmt(total.executions)],['Cached coverage',fmt(total.cached_samples)+' / '+fmt(total.executions)],['Output coverage',fmt(total.output_samples)+' / '+fmt(total.executions)]]));
      for(const [d,title,label] of [['day','By day',r=>r.day],['task','By task',r=>r.task_id??'Unlinked'],['model','By requested model',r=>r.requested_model??'Default / unknown']]){
        content.append(e('h2',title),table([title.slice(3),'Jobs','Executions','Input','Cached input','Output','Avg execution (s)'],metricRows(data.groups,d).map(r=>[label(r),...values(r)])));
      }
      if(data.truncated)content.append(e('p','Usage groups truncated; narrow the window.','error'));
    }
  }catch(err){if(stamp===epoch){content.replaceChildren(e('p',err.message,'error'),btn('Retry',()=>load()));}}
}
load();
setInterval(()=>{if(tab==='jobs'&&!busy&&!$('detail').open&&!document.hidden)void load(true,true);},15000);
