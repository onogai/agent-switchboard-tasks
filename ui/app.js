import {createTasksView} from './tasks.js';
import {createJobsView} from './jobs.js';
import {createLlmConfig} from './llm-config.js';
import {createUsageView} from './usage.js';
import {requestApi} from './api.js';
import {$,element,button,jobStateLabel,queryParams} from './components.js';
'use strict';
let tab='tasks',loadVersion=0,detailVersion=0,offset=0,taskFilter='',stateFilter='',jobWindowHours='24',mutationPending=false;
const showNotice=(s,error=false)=>{$('notice').textContent=s;$('notice').className=error?'error':'';};
function select(label,values,value,fn){const box=element('label',label),s=element('select');s.setAttribute('aria-label',label);for(const [v,t] of values){const o=element('option',t);o.value=v;s.append(o);}s.value=value;s.onchange=()=>fn(s.value);box.append(s);return box;}
function taskFilterInput(){const box=element('label','Task ID'),n=element('input');n.value=taskFilter;n.placeholder='Exact task ID';n.onchange=()=>{taskFilter=n.value;offset=0;load();};box.append(n);return box;}
function setTab(next){tab=next;offset=0;for(const b of document.querySelectorAll('nav button')){if(b.dataset.tab===tab)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');}load();}
for(const b of document.querySelectorAll('nav button'))b.onclick=()=>setTab(b.dataset.tab);
$('refresh').onclick=()=>{if(tab==='usage')refreshRange();load();};
$('close').onclick=()=>$('detail').close();
$('detail').addEventListener('close',()=>detailVersion++);
function openDetails(title){const requestVersion=++detailVersion;$('detail-title').textContent=title;$('detail-body').replaceChildren(element('p','Loading…'));if(!$('detail').open)$('detail').showModal();return requestVersion;}
async function allMetadata(path,extra={}){
  const key=path.startsWith('connections')?'connections':'profiles',rows=[];let offset=0;
  do{const page=await requestApi(path,{...extra,offset,limit:100});rows.push(...page[key]);offset=page.next_offset;}while(offset!==null&&rows.length<10000);
  return rows;
}
function field(label,value,maxLength,multiline=false){
  const box=element('label',label),input=element(multiline?'textarea':'input');input.value=value??'';input.maxLength=maxLength;box.append(input);return {box,input};
}
async function mutateMetadata(path,data,notice){
  if(mutationPending)return;
  mutationPending=true;
  try{await requestApi(path,data);showNotice(notice);$('detail').close();}
  catch(e){showNotice(e.message,true);return;}
  finally{mutationPending=false;}
  await load(true);
}
const {renderLlmConfig,connectionIdentity}=createLlmConfig({openDetails,getDetailVersion:()=>detailVersion,showNotice,load,allMetadata,field,mutateMetadata,select,showTaskDetails:(...args)=>showTaskDetails(...args)});

// Usage view uses the same range for detail/pagination; an explicit Refresh rolls a preset.
const {usageParams,renderUsageFilters,renderUsage,jobUsageDetail,getProfile,refreshRange}=createUsageView({load,select,showNotice,openDetails,getDetailVersion:()=>detailVersion,showJobDetails:(...args)=>showJobDetails(...args),connectionIdentity});
const {showJobDetails,renderJobs}=createJobsView({openDetails,getDetailVersion:()=>detailVersion,allMetadata,connectionIdentity,jobUsageDetail,load,setOffset:v=>offset=v});
const {showTaskDetails,renderTasks}=createTasksView({openDetails,getDetailVersion:()=>detailVersion,allMetadata,select,field,mutateMetadata,viewJobs:id=>{taskFilter=String(id);stateFilter='';jobWindowHours='';setTab('jobs');},isMutationPending:()=>mutationPending,setMutationPending:v=>mutationPending=v,showNotice,load,showJobDetails});
async function load(keepNotice=false,quiet=false){
  if(mutationPending)return;
  const requestVersion=++loadVersion,current=tab,content=$('content'),filters=$('filters');
  if(!keepNotice)showNotice('');
  if(!quiet){filters.replaceChildren();
  if(current==='jobs'){
    filters.append(taskFilterInput(),select('State',[['','All'],...['created','retry','active','completed','cancelled','failed'].map(x=>[x,jobStateLabel(x)])],stateFilter,v=>{stateFilter=v;offset=0;load();}),select('Window',[['24','24 hours'],['168','7 days'],['720','30 days'],['','All retained']],jobWindowHours,v=>{jobWindowHours=v;offset=0;load();}));
  }else if(current==='usage')renderUsageFilters();
  content.replaceChildren(element('p','Loading…'));}
  try{
    if(current==='tasks'){
      const data=await requestApi('tasks');if(requestVersion!==loadVersion)return;
      renderTasks(data,content);
    }else if(current==='jobs'){
      const from=jobWindowHours?new Date(Date.now()-Number(jobWindowHours)*3600000).toISOString():undefined;
      const data=await requestApi('jobs?'+queryParams({task_id:taskFilter,state:stateFilter,created_from:from,offset,limit:50}));if(requestVersion!==loadVersion)return;
      renderJobs(data,content,offset);
    }else if(current==='llm-config'){
      const [profiles,connections,usageData]=await Promise.all([allMetadata('llm-profiles/list',{include_archived:true}),allMetadata('connections/list'),requestApi('llm-profiles/usage')]);if(requestVersion!==loadVersion)return;
      renderLlmConfig(profiles,connections,usageData,content);
    }else{
      const [data,profiles]=await Promise.all([requestApi('usage?'+queryParams({...usageParams(),profile:getProfile()||undefined})),allMetadata('llm-profiles/list',{include_archived:true}).catch(()=>[])]);if(requestVersion!==loadVersion)return;
      renderUsage(data,content,profiles);
    }
  }catch(err){if(requestVersion===loadVersion){content.replaceChildren(element('p',err.message,'error'),button('Retry',()=>load()));}}
}
load();
setInterval(()=>{if(tab==='jobs'&&!mutationPending&&!$('detail').open&&!document.hidden)void load(true,true);},15000);
