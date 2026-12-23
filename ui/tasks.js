import {requestApi} from './api.js';
import {$,element,button,jobStateLabel,claimStatus,compactTaskDate,jsonBlock,timezone,queryParams,table,stacked,stateClass} from './components.js';
function createTasksView({openDetails,getDetailVersion,allMetadata,select,field,mutateMetadata,viewJobs,isMutationPending,setMutationPending,showNotice,load,showJobDetails}){
function taskSchedule(t){
  const primary=element('span',null);
  const lines=t.schedule_description?t.schedule_description.split(/,\s+/):[t.cron];
  lines.forEach((line,i)=>{if(i){primary.append(document.createTextNode(','),document.createElement('br'));}primary.append(document.createTextNode(line));});
  primary.title=t.cron+' · '+t.timezone;
  return stacked(primary,t.timezone!==timezone?t.timezone:null);
}
function taskActions(t){
  const actions=element('div',null,'actions task-actions');
  const run=button('Run now',()=>performTaskAction(t,'run'),'primary compact-action');
  const pause=button(t.paused?'Resume':'Pause',()=>performTaskAction(t,t.paused?'resume':'pause'),'compact-action');
  const menu=element('details',null,'row-menu'),trigger=element('summary','⋯');
  trigger.setAttribute('aria-label','More actions: '+t.task_id);
  menu.append(trigger,button('Delete',()=>{menu.open=false;performTaskAction(t,'delete');},'danger compact-action'));
  menu.addEventListener('keydown',e=>{if(e.key==='Escape'){menu.open=false;trigger.focus();}});
  menu.addEventListener('focusout',e=>{if(!menu.contains(e.relatedTarget))menu.open=false;});
  actions.append(run,pause,menu);return actions;
}
async function showTaskDetails(t){
  const requestVersion=openDetails(t.task_id);
  try{const r=await requestApi('task?'+queryParams({task_id:t.task_id}));if(requestVersion!==getDetailVersion())return;
    const body=$('detail-body'),current=r.task.data?.llm_profile_id??'';
    const title=field('Title',r.task.data?.title,160),description=field('Description',r.task.data?.description,1000,true);
    title.input.placeholder=t.task_id;
    description.input.placeholder='What does this Task do?';
    const metadata=element('section',null,'connection-section');
    metadata.append(element('h2','Task metadata'),title.box,description.box,button('Save metadata',()=>mutateMetadata('task/metadata',{task_id:t.task_id,title:title.input.value.trim()||null,description:description.input.value.trim()||null},'Task metadata saved'),'primary'));
    body.replaceChildren(metadata,element('h2','LLM Profile'),element('p',current?'Saved profile: '+current:'Inherits current global default when an agent step needs it.'));
    if(r.repair)body.append(element('p','Definition repair required: '+r.repair,'error'));
    for(const d of r.reference_validation?.diagnostics??[])body.append(element('p',d.message,d.severity==='error'?'error':'muted'));
    if(r.references?.length)body.append(table(['Reference','Profile ID'],r.references.map(x=>[x.field,x.id])));
    if(!r.repair){
      const profiles=await allMetadata('llm-profiles/list',{include_archived:true});if(requestVersion!==getDetailVersion())return;
      const active=profiles.filter(x=>x.lifecycle==='active'||x.id===current);let selected=current;
      const defaultProfile=profiles.find(x=>x.is_default);
      const opts=[['','Inherit default'+(defaultProfile?' · '+defaultProfile.name:' (not set)')],...active.map(x=>[x.id,x.name+(x.lifecycle==='archived'?' (archived)':'')])];
      if(current&&!active.some(x=>x.id===current))opts.push([current,'Unknown · '+current]);
      body.append(select('Task assignment',opts,current,x=>selected=x),button('Save assignment',()=>mutateMetadata('task/llm-profile',{task_id:t.task_id,llm_profile_id:selected||null},'Task assignment saved'),'primary'));
    }
    body.append(element('h2','Task details'),jsonBlock(r.task),button('View jobs',()=>{$('detail').close();viewJobs(t.task_id);}));
  }catch(err){if(requestVersion===getDetailVersion())$('detail-body').replaceChildren(element('p',err.message,'error'));}
}
async function performTaskAction(t,action){
  if(isMutationPending())return;
  if(action==='delete'&&!confirm('Delete Task '+t.task_id+'? Existing Jobs are unaffected.'))return;
  if(action==='run'&&!confirm('Enqueue a new Job for '+t.task_id+'?'))return;
  setMutationPending(true);showNotice('Updating…');
  for(const b of $('content').querySelectorAll('button'))b.disabled=true;
  try{const r=await requestApi('task/action',{task_id:t.task_id,action});showNotice(r.job_id?'Job queued: '+r.job_id:action==='delete'?'Task deleted':action==='pause'?'Schedule paused':'Schedule resumed');}
  catch(err){showNotice(err.message,true);}
  finally{setMutationPending(false);await load(true);}
}

let taskSort='',taskSortDirection=1;
function renderTasks(data,content){
  const values=t=>({name:t.title||t.task_id,schedule:t.schedule_description||t.cron,next:t.next||'',last:t.last?.created_on||''});
  const rows=[...data.tasks];
  rows.sort((a,b)=>taskSort?taskSortDirection*String(values(a)[taskSort]).localeCompare(String(values(b)[taskSort]))||a.task_id.localeCompare(b.task_id):Number(a.paused)-Number(b.paused)||(a.title||a.task_id).localeCompare(b.title||b.task_id));
  const headers=[['Task','name'],['Schedule','schedule'],['Next scheduled run','next'],['Latest Job','last']];
  const result=table([...headers.map(([label])=>label),'Actions'],rows.map(t=>{
    const heading=element('div',null,'task-heading');
    const dot=element('span',null,'task-status '+(t.paused?'muted':'ok'));dot.title=t.paused?'Paused':'Enabled';dot.setAttribute('role','img');dot.setAttribute('aria-label',dot.title);
    const link=button(t.title||t.task_id,()=>showTaskDetails(t),'link row-title');link.title=t.task_id;
    heading.append(dot,link);
    const name=stacked(heading,t.description||null);name.classList.add('task-identity');if(t.paused)name.classList.add('task-paused');
    const last=t.last?stacked(button(jobStateLabel(t.last.state),()=>showJobDetails({...t.last,task_id:t.task_id}),'link '+stateClass(t.last.state)),null):'—';
    if(t.last){const stamp=compactTaskDate(t.last.created_on);stamp.className='secondary';last.append(stamp);}
    return [name,taskSchedule(t),t.paused?element('span','Paused','muted'):compactTaskDate(t.next),last,taskActions(t)];
  }));
  result.classList.add('tasks-table');
  result.querySelectorAll('tbody tr').forEach((tr,i)=>{if(rows[i]?.paused)tr.classList.add('task-row-paused');});
  headers.forEach(([label,key],i)=>{
    const th=result.querySelectorAll('th')[i];
    th.setAttribute('aria-sort',taskSort===key?(taskSortDirection===1?'ascending':'descending'):'none');
    th.replaceChildren(button(label+(taskSort===key?(taskSortDirection===1?' ↑':' ↓'):''),()=>{if(taskSort===key)taskSortDirection*=-1;else{taskSort=key;taskSortDirection=1;}renderTasks(data,content);},'link'));
  });
  content.replaceChildren(element('p','Executor claims: '+claimStatus(data.claim_block_reason)+(data.claim_block_reason&&data.claim_block_reason!=='Operator pause'?' ('+data.claim_block_reason+')':'')+' · Schedule pause does not stop existing Jobs.','executor-note'),result);
}
return {showTaskDetails,renderTasks};
}
export {createTasksView};
