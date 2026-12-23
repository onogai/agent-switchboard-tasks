import {requestApi} from './api.js';
import {$,element,button,formatNumber,jobStateLabel,claimStatus,formatDateTime,formatDuration,jsonBlock,queryParams,table,summaryRow,stacked,stateClass} from './components.js';
function createJobsView({openDetails,getDetailVersion,allMetadata,connectionIdentity,jobUsageDetail,load,setOffset}){
function jobLink(j){const id=String(j.job_id),n=button(id.length>12?id.slice(0,8)+'…':id,()=>showJobDetails(j),'link job-link');n.title=id;n.setAttribute('aria-label','Job '+id);return n;}

async function showJobDetails(j){
  const requestVersion=openDetails(j.task_id||j.job_id);
  try{const [r,connections]=await Promise.all([requestApi('job?'+queryParams({job_id:j.job_id})),allMetadata('connections/list').catch(()=>[])]);if(requestVersion!==getDetailVersion())return;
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
    body.append(element('h2','Agent executions'),element('p','Connection icons show current configuration, not historical privacy or billing guarantees.','muted'));
    if(executions===null)body.append(element('p','Telemetry unavailable'));else if(!executions.length)body.append(element('p','No recorded agent executions'));else body.append(table(['Attempt index','Step index','Step','Status','Duration','Input tokens','Cached input tokens','Output tokens','Profile','Connection','Source','Requested model / effort'],executions.map(x=>[x.attempt,x.step_index??'—',x.step_name??'—',x.status==='succeeded'?'Succeeded':x.status==='failed'?'Failed':x.status,formatDuration(x.started_at,x.finished_at),formatNumber(x.usage?.input_tokens),formatNumber(x.usage?.cached_input_tokens),formatNumber(x.usage?.output_tokens),x.profile_name??x.profile_id??'Legacy / unknown',connectionIdentity(x.connection_name??x.connection_id??'—',connections.find(c=>c.id===x.connection_id),null),x.selection_source??'—',(x.model??'Unknown')+' / '+(x.reasoning_effort??'Unknown')])));
    if(r.executions_truncated)body.append(element('p','Execution list truncated.'));
    body.append(jobUsageDetail(r.analytics,connections));
    const controls=element('div',null,'actions'),a=element('input'),s=element('input'),type=element('select'),log=element('pre','Select an artifact.');a.type='number';a.min='0';a.value=String(job.retryCount??j.retry_count??0);
    s.type='number';s.min='0';s.value=String(executions?.find(x=>x.step_index!=null)?.step_index??0);
    for(const n of ['final','metadata','events','stderr','session']){const o=element('option',n);o.value=n;type.append(o);}
    const label=(title,node)=>{const l=element('label',title);l.append(node);return l;};
    controls.append(label('Attempt index (0-based)',a));controls.append(label('Step index (0-based)',s));controls.append(label('Artifact',type));
    let cursor=null,lastParams=null,reading=false;const more=button('Next artifact page',()=>read(true));more.disabled=true;
    async function read(next){
      if(reading||requestVersion!==getDetailVersion())return;
      reading=true;more.disabled=true;
      try{const params=next?lastParams:{job_id:j.job_id,attempt_index:a.value,step_index:s.value,artifact:type.value};
        const data=await requestApi('artifact?'+queryParams({...params,...(next?cursor:{})}));if(requestVersion!==getDetailVersion())return;
        log.textContent=data.text||'(empty artifact)';lastParams=params;cursor=data.next_offset===null?null:{offset:data.next_offset,line_byte_offset:data.next_line_byte_offset};
      }catch(err){log.textContent=err.message;cursor=null;}
      finally{reading=false;more.disabled=!cursor;}
    }
    controls.append(button('Read artifact',()=>read(false)),more);
    const raw=element('details');raw.append(element('summary','Raw metadata'),jsonBlock(job));
    body.append(element('h2','Artifacts'),controls,log,raw);
  }catch(err){if(requestVersion===getDetailVersion())$('detail-body').replaceChildren(element('p',err.message,'error'));}
}

function renderJobs(data,content,offset){
      const counts=Object.fromEntries(data.counts.map(x=>[x.state,x.count])),now=Object.fromEntries(data.current.map(x=>[x.state,x.count]));
      const summaries=element('div',null,'job-summaries');
      summaries.append(summaryRow('Current queue · all tasks',[['Queued',now.created??0],['Retrying',now.retry??0,now.retry?'warning':'muted'],['Running',now.active??0,now.active?'ok':'muted']]),summaryRow('Matching retained Jobs',[['Completed',counts.completed??0,counts.completed?'ok':'muted'],['Failed',counts.failed??0,counts.failed?'error':'muted'],['Cancelled',counts.cancelled??0]]));
      content.replaceChildren(element('p','Executor claims: '+claimStatus(data.claim_block_reason),'executor-note'),summaries,table(['Task / Job','State','Created','Duration','Retries'],data.jobs.map(j=>{const name=stacked(element('span',j.task_id??'Unlinked','row-title'),null);name.append(jobLink(j));return [name,element('span',jobStateLabel(j.state),stateClass(j.state)),formatDateTime(j.created_on),formatDuration(j.started_on,j.completed_on),j.retry_count];})));
      const pager=element('div',null,'actions'),prev=button('Previous',()=>{setOffset(Math.max(0,offset-50));load();}),next=button('Next',()=>{setOffset(data.next_offset);load();});prev.disabled=offset===0;next.disabled=data.next_offset===null;pager.append(prev,element('span','Page '+(Math.floor(offset/50)+1)),next);content.append(pager);
}
return {showJobDetails,renderJobs};
}
export {createJobsView};
