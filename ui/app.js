'use strict';
const $=id=>document.getElementById(id);
const element=(tag,value,cls)=>{const n=document.createElement(tag);if(value!==undefined&&value!==null)n.textContent=String(value);if(cls)n.className=cls;return n;};
const button=(label,fn,cls)=>{const n=element('button',label,cls);n.type='button';n.onclick=fn;return n;};
const formatNumber=v=>v===null||v===undefined?'—':new Intl.NumberFormat().format(Number(v));
const jobStateLabel=state=>({created:'Queued',retry:'Retrying',active:'Running',completed:'Completed',failed:'Failed',cancelled:'Cancelled'}[state]??state);
const claimStatus=reason=>reason===null?'Enabled':reason==='Operator pause'?'Paused':reason===undefined?'Unknown':'Unavailable';
const formatDateTime=v=>v?new Date(v).toLocaleString():'—';
const formatDuration=(start,end)=>start&&end?Math.max(0,Math.round((Date.parse(end)-Date.parse(start))/1000))+'s':'—';
const jsonBlock=v=>element('pre',JSON.stringify(v,null,2));
const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
const queryParams=p=>new URLSearchParams(Object.entries(p).filter(([,v])=>v!==''&&v!==undefined&&v!==null));
let tab='tasks',loadVersion=0,detailVersion=0,offset=0,taskFilter='',stateFilter='',jobWindowHours='24',usageWindowDays='7',mutationPending=false;
const showNotice=(s,error=false)=>{$('notice').textContent=s;$('notice').className=error?'error':'';};
async function requestApi(path,body){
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
  const wrap=element('div',null,'scroll'),t=element('table'),head=element('thead'),hr=element('tr'),body=element('tbody');
  for(const h of headers)hr.append(element('th',h));head.append(hr);t.append(head,body);
  for(const row of rows){const tr=element('tr');for(const v of row){const td=element('td');if(v instanceof Node)td.append(v);else td.textContent=v??'—';tr.append(td);}body.append(tr);}
  if(!rows.length){const tr=element('tr'),td=element('td','No records','muted');td.colSpan=headers.length;tr.append(td);body.append(tr);}
  wrap.append(t);return wrap;
}
function stats(items){const box=element('div',null,'stats');for(const [label,value] of items){const card=element('div',null,'stat');card.append(element('strong',value),element('span',label));box.append(card);}return box;}
function select(label,values,value,fn){const box=element('label',label),s=element('select');for(const [v,t] of values){const o=element('option',t);o.value=v;s.append(o);}s.value=value;s.onchange=()=>fn(s.value);box.append(s);return box;}
function taskFilterInput(){const box=element('label','Task ID'),n=element('input');n.value=taskFilter;n.placeholder='Exact task ID';n.onchange=()=>{taskFilter=n.value;offset=0;load();};box.append(n);return box;}
function setTab(next){tab=next;offset=0;for(const b of document.querySelectorAll('nav button')){if(b.dataset.tab===tab)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');}load();}
for(const b of document.querySelectorAll('nav button'))b.onclick=()=>setTab(b.dataset.tab);
$('refresh').onclick=()=>load();
$('close').onclick=()=>$('detail').close();
$('detail').addEventListener('close',()=>detailVersion++);
function openDetails(title){const requestVersion=++detailVersion;$('detail-title').textContent=title;$('detail-body').replaceChildren(element('p','Loading…'));if(!$('detail').open)$('detail').showModal();return requestVersion;}
async function showTaskDetails(t){
  const requestVersion=openDetails(t.task_id);
  try{const r=await requestApi('task?'+queryParams({task_id:t.task_id}));if(requestVersion!==detailVersion)return;
    $('detail-body').replaceChildren(element('h2','Task details'),jsonBlock(r.task),button('View jobs',()=>{$('detail').close();taskFilter=String(t.task_id);stateFilter='';jobWindowHours='';setTab('jobs');}));
  }catch(err){if(requestVersion===detailVersion)$('detail-body').replaceChildren(element('p',err.message,'error'));}
}
async function performTaskAction(t,action){
  if(mutationPending)return;
  if(action==='delete'&&!confirm('Delete Task '+t.task_id+'? Existing Jobs are unaffected.'))return;
  if(action==='run'&&!confirm('Enqueue a new Job for '+t.task_id+'?'))return;
  mutationPending=true;showNotice('Updating…');
  for(const b of $('content').querySelectorAll('button'))b.disabled=true;
  try{const r=await requestApi('task/action',{task_id:t.task_id,action});showNotice(r.job_id?'Job queued: '+r.job_id:action==='delete'?'Task deleted':action==='pause'?'Schedule paused':'Schedule resumed');}
  catch(err){showNotice(err.message,true);}
  finally{mutationPending=false;await load(true);}
}
async function showJobDetails(j){
  const requestVersion=openDetails(j.task_id||j.job_id);
  try{const r=await requestApi('job?'+queryParams({job_id:j.job_id}));if(requestVersion!==detailVersion)return;
    const body=$('detail-body'),job=r.job,executions=r.executions;
    const output=job.output;
    body.replaceChildren(element('p',j.job_id+' · '+jobStateLabel(job.state)),element('h2','Result'));
    if(output&&Object.hasOwn(output,'result'))body.append(jsonBlock(output.result));
    else if(output&&Object.hasOwn(output,'output'))body.append(jsonBlock(output.output));
    else if(output&&Object.hasOwn(output,'error'))body.append(jsonBlock(output.error));
    else body.append(element('p','No recorded result'));
    body.append(element('h2','Steps'));
    if(Array.isArray(output?.steps)&&output.steps.length){
      body.append(table(['Step index','Step','Status'],output.steps.map((step,index)=>[index,step.name,step.status==='completed'?'Completed':step.status==='skipped'?'Skipped':step.status])));
    }else body.append(element('p','No recorded step results'));
    body.append(element('h2','Agent executions'));
    if(executions===null)body.append(element('p','Telemetry unavailable'));else if(!executions.length)body.append(element('p','No recorded agent executions'));else body.append(table(['Attempt index','Step index','Step','Status','Duration','Input tokens','Cached input tokens','Output tokens','Requested model'],executions.map(x=>[x.attempt,x.step_index??'—',x.step_name??'—',x.status==='succeeded'?'Succeeded':x.status==='failed'?'Failed':x.status,formatDuration(x.started_at,x.finished_at),formatNumber(x.usage?.input_tokens),formatNumber(x.usage?.cached_input_tokens),formatNumber(x.usage?.output_tokens),x.model??'Default / unknown'])));
    if(r.executions_truncated)body.append(element('p','Execution list truncated.'));
    const controls=element('div',null,'actions'),a=element('input'),s=element('input'),type=element('select'),log=element('pre','Select an artifact.');a.type='number';a.min='0';a.value=String(job.retryCount??j.retry_count??0);
    s.type='number';s.min='0';s.value=String(executions?.find(x=>x.step_index!=null)?.step_index??0);
    for(const n of ['final','metadata','events','stderr','session']){const o=element('option',n);o.value=n;type.append(o);}
    const label=(title,node)=>{const l=element('label',title);l.append(node);return l;};
    controls.append(label('Attempt index (0-based)',a));controls.append(label('Step index (0-based)',s));controls.append(label('Artifact',type));
    let cursor=null,lastParams=null,reading=false;const more=button('Next artifact page',()=>read(true));more.disabled=true;
    async function read(next){
      if(reading||requestVersion!==detailVersion)return;
      reading=true;more.disabled=true;
      try{const params=next?lastParams:{job_id:j.job_id,attempt_index:a.value,step_index:s.value,artifact:type.value};
        const data=await requestApi('artifact?'+queryParams({...params,...(next?cursor:{})}));if(requestVersion!==detailVersion)return;
        log.textContent=data.text||'(empty artifact)';lastParams=params;cursor=data.next_offset===null?null:{offset:data.next_offset,line_byte_offset:data.next_line_byte_offset};
      }catch(err){log.textContent=err.message;cursor=null;}
      finally{reading=false;more.disabled=!cursor;}
    }
    controls.append(button('Read artifact',()=>read(false)),more);
    const raw=element('details');raw.append(element('summary','Raw metadata'),jsonBlock(job));
    body.append(element('h2','Artifacts'),controls,log,raw);
  }catch(err){if(requestVersion===detailVersion)$('detail-body').replaceChildren(element('p',err.message,'error'));}
}
function metricRows(rows,dimension){return rows.filter(r=>r.dimension===dimension);}
async function load(keepNotice=false,quiet=false){
  if(mutationPending)return;
  const requestVersion=++loadVersion,current=tab,content=$('content'),filters=$('filters');
  if(!keepNotice)showNotice('');
  if(!quiet){filters.replaceChildren();
  if(current==='jobs'){
    filters.append(taskFilterInput(),select('State',[['','All'],...['created','retry','active','completed','cancelled','failed'].map(x=>[x,jobStateLabel(x)])],stateFilter,v=>{stateFilter=v;offset=0;load();}),select('Window',[['24','24 hours'],['168','7 days'],['720','30 days'],['','All retained']],jobWindowHours,v=>{jobWindowHours=v;offset=0;load();}));
  }else if(current==='usage')filters.append(select('Window',[['1','24 hours'],['7','7 days'],['30','30 days'],['90','90 days']],usageWindowDays,v=>{usageWindowDays=v;load();}));
  content.replaceChildren(element('p','Loading…'));}
  try{
    if(current==='tasks'){
      const data=await requestApi('tasks');if(requestVersion!==loadVersion)return;
      content.replaceChildren(element('p','Executor claims: '+claimStatus(data.claim_block_reason)+(data.claim_block_reason&&data.claim_block_reason!=='Operator pause'?' ('+data.claim_block_reason+')':'')+' · Schedule pause does not stop existing Jobs.'),table(['Task ID','Cron / timezone','Schedule status','Next scheduled run','Latest Job','Actions'],data.tasks.map(t=>{
        const actions=element('div',null,'actions');actions.append(button(t.paused?'Resume':'Pause',()=>performTaskAction(t,t.paused?'resume':'pause')),button('Run now',()=>performTaskAction(t,'run'),'primary'),button('Delete',()=>performTaskAction(t,'delete'),'danger'));
        const last=t.last?button(jobStateLabel(t.last.state)+' · '+formatDateTime(t.last.created_on),()=>showJobDetails({...t.last,task_id:t.task_id}),'link'):'—';
        return [button(t.task_id,()=>showTaskDetails(t),'link'),t.cron+' · '+t.timezone,element('span',t.paused?'Paused':'Enabled',t.paused?'muted':'ok'),formatDateTime(t.next),last,actions];
      })));
    }else if(current==='jobs'){
      const from=jobWindowHours?new Date(Date.now()-Number(jobWindowHours)*3600000).toISOString():undefined;
      const data=await requestApi('jobs?'+queryParams({task_id:taskFilter,state:stateFilter,created_from:from,offset,limit:50}));if(requestVersion!==loadVersion)return;
      const counts=Object.fromEntries(data.counts.map(x=>[x.state,x.count])),now=Object.fromEntries(data.current.map(x=>[x.state,x.count]));
      content.replaceChildren(element('p','Executor claims: '+claimStatus(data.claim_block_reason)),element('h2','Current queue · all tasks'),stats([['Queued',now.created??0],['Retrying',now.retry??0],['Running',now.active??0]]),element('h2','Matching retained Jobs'),stats([['Completed',counts.completed??0],['Failed',counts.failed??0],['Cancelled',counts.cancelled??0]]),table(['Task ID','Job ID','State','Created','Duration','Retries'],data.jobs.map(j=>[j.task_id??'Unlinked',button(j.job_id,()=>showJobDetails(j),'link'),element('span',jobStateLabel(j.state),j.state==='failed'?'error':j.state==='completed'?'ok':''),formatDateTime(j.created_on),formatDuration(j.started_on,j.completed_on),j.retry_count])));
      const pager=element('div',null,'actions'),prev=button('Previous',()=>{offset=Math.max(0,offset-50);load();}),next=button('Next',()=>{offset=data.next_offset;load();});prev.disabled=offset===0;next.disabled=data.next_offset===null;pager.append(prev,element('span','Page '+(Math.floor(offset/50)+1)),next);content.append(pager);
    }else{
      const data=await requestApi('usage?'+queryParams({days:usageWindowDays,timezone}));if(requestVersion!==loadVersion)return;
      const total=metricRows(data.groups,'total')[0]??{};
      const tokenCell=(r,key,samples)=>formatNumber(r[key])+(r[samples]!==r.executions?' ('+formatNumber(r[samples])+'/'+formatNumber(r.executions)+')':'');
      const values=r=>[formatNumber(r.jobs),formatNumber(r.executions),tokenCell(r,'input_tokens','input_samples'),tokenCell(r,'cached_input_tokens','cached_samples'),tokenCell(r,'output_tokens','output_samples'),formatNumber(r.avg_seconds)];
      content.replaceChildren(element('p','Recorded agent executions since '+formatDateTime(data.from)+' · '+data.timezone+'. Best-effort telemetry; not account quota or billing. Cached input is included in input. Token data coverage is the number of recorded agent executions with that token field / all recorded agent executions. It does not measure missing execution records.'),stats([['Jobs with telemetry',formatNumber(total.jobs)],['Agent executions',formatNumber(total.executions)],['Input tokens',formatNumber(total.input_tokens)],['Cached input tokens',formatNumber(total.cached_input_tokens)],['Output tokens',formatNumber(total.output_tokens)],['Input token data coverage',formatNumber(total.input_samples)+' / '+formatNumber(total.executions)],['Cached input token data coverage',formatNumber(total.cached_samples)+' / '+formatNumber(total.executions)],['Output token data coverage',formatNumber(total.output_samples)+' / '+formatNumber(total.executions)]]));
      for(const [d,title,label] of [['day','By day',r=>r.day],['task','By task',r=>r.task_id??'Unlinked'],['model','By requested model',r=>r.requested_model??'Default / unknown']]){
        content.append(element('h2',title),table([d==='day'?'Day':d==='task'?'Task ID':'Requested model','Jobs with telemetry','Agent executions','Input tokens','Cached input tokens','Output tokens','Avg agent execution (s)'],metricRows(data.groups,d).map(r=>[label(r),...values(r)])));
      }
      if(data.truncated)content.append(element('p','Usage groups truncated; narrow the window.','error'));
    }
  }catch(err){if(requestVersion===loadVersion){content.replaceChildren(element('p',err.message,'error'),button('Retry',()=>load()));}}
}
load();
setInterval(()=>{if(tab==='jobs'&&!mutationPending&&!$('detail').open&&!document.hidden)void load(true,true);},15000);
