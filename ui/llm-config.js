import {requestApi} from './api.js';
import {$,element,button,formatNumber,formatDateTime,queryParams,table,stacked} from './components.js';
function createLlmConfig({openDetails,getDetailVersion,showNotice,load,allMetadata,field,mutateMetadata,select,showTaskDetails}){
async function connectionAuth(existing,action,apiKey){
  if(action==='remove-key'&&!window.confirm('Remove API key for '+existing.name+'?'))return;
  if(action==='logout'&&!window.confirm('Log out of '+existing.name+'?'))return;
  const v=openDetails(({'delete':'Delete Connection','logout':'Log out','set-key':'Set API key','remove-key':'Remove API key'}[action]??'Authorize')+': '+existing.name);
  const body=$('detail-body');
  const current=()=>v===getDetailVersion()&&$('detail').open;
  let cancelled=false,cancelPending=false,commandId;
  const cancel=button('Cancel authorization',async()=>{
    cancel.disabled=true;cancelPending=true;
    try{const {command}=await requestApi('connections/auth/action',{id:existing.id,action:'cancel',command_id:commandId});if(!command)throw new Error('Authorization has been superseded');commandId=command.id;cancelled=true;}
    catch(e){if(current())showNotice(e.message,true);cancel.disabled=false;}
    finally{cancelPending=false;}
  });
  try{
    const pending=action==='delete'?requestApi('connections/delete',{id:existing.id}):requestApi('connections/auth/action',{id:existing.id,action,...(apiKey===undefined?{}:{api_key:apiKey})});
    apiKey=undefined;
    const {command}=await pending;
    commandId=command.id;
    const deadline=Date.now()+16*60*1000;
    while(current()&&Date.now()<deadline){
      const requestedId=commandId;
      let response;
      try{
        response=await requestApi('connections/auth/status',{id:existing.id,command_id:requestedId});
      }catch(e){
        if(!current())return;
        if(requestedId===commandId){
          body.replaceChildren(element('p','Unable to retrieve authorization status. Retrying…','muted'));
          if(action==='login'&&!cancelled)body.append(cancel);
        }
        await new Promise(resolve=>setTimeout(resolve,2000));
        continue;
      }
      const {status,superseded}=response;
      if(!current())return;
      if(requestedId!==commandId||cancelPending){await new Promise(resolve=>setTimeout(resolve,2000));continue;}
      if(superseded){
        body.replaceChildren(element('p','Authorization operation was replaced or expired.'),button('Close',()=>$('detail').close()));
        await load(true);return;
      }
      body.replaceChildren(element('p',status?.state==='connected'&&action==='delete'?'Connection deleted.':status?.state==='connected'&&['set-key','remove-key'].includes(action)?'Credential updated. Endpoint not yet tested.':status?.state??'Waiting for worker…'));
      if(status?.state==='waiting'&&action==='login'&&!cancelled){
        const link=element('a','Open OpenAI authorization');
        link.href='https://auth.openai.com/codex/device';
        link.target='_blank';link.rel='noopener noreferrer';
        body.append(element('p','Sign in and enter this one-time code:'),element('pre',status.user_code),link,
          button('Copy code',async()=>{try{await navigator.clipboard.writeText(status.user_code);showNotice('Code copied');}catch{showNotice('Unable to copy code',true);}}));
      }
      if(['connected','failed','cancelled'].includes(status?.state)){
        if(status.error)body.append(element('p',status.error,'error'));
        body.append(button('Close',()=>$('detail').close()));
        await load(true);return;
      }
      if(action==='login'&&!cancelled&&(!status||['starting','waiting'].includes(status.state)))body.append(cancel);
      await new Promise(resolve=>setTimeout(resolve,2000));
    }
    if(current())body.replaceChildren(element('p','Authorization status timed out. Check the Connection again.','error'));
  }catch(e){if(current())body.replaceChildren(element('p',e.message,'error'));}
}
const costModels=[['','Unknown'],['pay-per-use','Pay per use'],['quota','Quota'],['self-hosted','Self-hosted']];
const privacyLevels=[['','Unknown'],['local','Local'],['private-cloud','Private cloud'],['data-sharing','Data sharing']];
function privacyIcon(connection){
  const icons={'pay-per-use':'M3 6h17v14H3z M3 6l13-3v3 M20 11h-6v5h6',quota:'M3 17a9 9 0 1 1 18 0 M12 14l4-5 M3 17h18','self-hosted':'M3 3h18v8H3z M3 13h18v8H3z M7 7h1 M7 17h1',local:'M12 2l8 4v7c0 4-4 7-8 9-4-2-8-5-8-9V6z M8 12l3 3 5-6','private-cloud':'M12 2l8 4v7c0 4-4 7-8 9-4-2-8-5-8-9V6z','data-sharing':'M12 2l8 4v7c0 4-4 7-8 9-4-2-8-5-8-9V6z M12 8v5 M12 16h.01'};
  const value=connection?.privacy;if(!['local','private-cloud','data-sharing'].includes(value))return '';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('role','img');svg.setAttribute('width','16');svg.setAttribute('height','16');svg.setAttribute('fill','none');svg.setAttribute('stroke',{'local':'#16a34a','private-cloud':'#2563eb','data-sharing':'#d97706'}[value]);svg.setAttribute('stroke-width','1.8');svg.style.color={'local':'#16a34a','private-cloud':'#2563eb','data-sharing':'#d97706'}[value];
  const label=privacyLevels.find(([id])=>id===value)[1];svg.setAttribute('aria-label',label);const title=document.createElementNS(svg.namespaceURI,'title');title.textContent=label;svg.append(title);const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',icons[value]);svg.append(path);return svg;
}
function costIcon(connection){
  const value=connection?.cost_model;
  if(value==='quota'){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('role','img');svg.setAttribute('aria-label','Quota');svg.setAttribute('class','llm-cost-icon');
    const title=document.createElementNS(svg.namespaceURI,'title');title.textContent='Quota';svg.append(title);const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d','M3 17a9 9 0 1 1 18 0 M12 14l4-5 M3 17h18');svg.append(path);return svg;
  }
  if(!['pay-per-use','self-hosted'].includes(value))return '';
  const label=value==='pay-per-use'?'Pay per use':'Self-hosted';const n=element('span',value==='pay-per-use'?'$':'Free','llm-cost-label');n.title=label;n.setAttribute('aria-label',label);return n;
}
function connectionIdentity(name,connection,fn,cls='link',showIcons=true){
  const wrap=element('span',null,'llm-connection-identity');
  if(showIcons)wrap.append(privacyIcon(connection),costIcon(connection));
  wrap.append(fn?button(name,fn,cls):element('span',name));return wrap;
}
function connectionEditor(existing){
  openDetails(existing?'Edit Connection':'New Connection');
  const body=$('detail-body'),form=element('div',null,'connection-editor');
  const name=field('Name',existing?.name,120),url=field('Base URL',existing?.base_url??'',2048);
  let auth=existing?.auth_type??'chatgpt-oauth',cost=existing?.cost_model??'',privacy=existing?.privacy??'';
  const settings=element('section',null,'connection-section');
  settings.append(element('h3','Connection settings'),name.box);
  if(existing)settings.append(element('p',auth==='external-api'?'Codex External API':'Codex Subscription','connection-type'));
  else settings.append(select('Connection type',[['chatgpt-oauth','Codex Subscription'],['external-api','Codex External API']],auth,x=>{auth=x;refresh();}));
  const warning=element('p','Changing the endpoint sends the existing API key to the new URL.','warning connection-help');
  const refresh=()=>{url.box.hidden=auth!=='external-api';warning.hidden=!existing||auth!=='external-api'||url.input.value.trim()===existing.base_url;};
  url.input.addEventListener('input',refresh);
  url.input.spellcheck=false;
  settings.append(url.box,warning,select('Cost model',costModels,cost,x=>cost=x),select('Privacy',privacyLevels,privacy,x=>privacy=x),element('p','Informational only; does not change authentication, routing or billing.','connection-help'));
  const pricingSection=element('section',null,'connection-section');
  const pricing=field('Pricing JSON',existing?.pricing?JSON.stringify(existing.pricing,null,2):'',65536,true);
  pricing.input.rows=12;pricing.input.spellcheck=false;pricing.input.placeholder='Leave empty to disable pricing';
  const viewer=element('div'),preview=element('div',null,'connection-help');
  const initialPricing=pricing.input.value;
  function renderPricing(target,value){
    target.replaceChildren();
    if(!value){target.append(element('p','Pricing not configured.','muted'));return;}
    const budgets=Object.entries(value.budgets??{}),models=Object.entries(value.models??{});
    target.append(element('p',models.length+' model tariff(s) · '+budgets.length+' budget(s)','muted'));
    if(budgets.length)target.append(table(['Budget','Daily capacity','Configured capacity','Role'],budgets.map(([id,b])=>[b.label+' · '+id,formatNumber(b.capacity/b.period_hours*24)+' '+b.unit,formatNumber(b.capacity)+' '+b.unit+' / '+formatNumber(b.period_hours)+' h',b.primary?'Primary':'Secondary'])));
    const rows=[];
    for(const [model,t] of models){
      for(const [id,r] of Object.entries(t.budgets??{}))rows.push([model,value.budgets[id]?.label??id,formatNumber(r.uncached_input),formatNumber(r.cached_input),formatNumber(r.output)]);
      if(t.currency){const r=t.currency.rates;rows.push([model,t.currency.code,formatNumber(r.uncached_input),formatNumber(r.cached_input),formatNumber(r.output)]);}
    }
    if(rows.length)target.append(element('p','Rates per million tokens · uncached input, cached input and output','muted'),table(['Model','Budget / currency','Uncached','Cached','Output'],rows));
    else target.append(element('p','No model rates configured.','muted'));
  }
  renderPricing(viewer,existing?.pricing);
  async function validatePricing(){
    const raw=pricing.input.value;
    let value=null;
    try{if(raw.trim())value=JSON.parse(raw);}
    catch(e){throw Error('Invalid pricing JSON: '+e.message);}
    const result=await requestApi('connections/pricing/validate',{pricing:value});
    if(raw!==pricing.input.value)throw Error('Pricing changed; validate again');
    if(!result.valid)throw Error(result.issues.map(i=>i.path.join('.')+': '+i.message).join('; '));
    renderPricing(preview,result.pricing);
    return result.pricing;
  }
  pricing.input.addEventListener('input',()=>preview.replaceChildren(element('p','Validate to refresh draft preview.')));
  const editor=element('details');editor.append(element('summary','Edit pricing JSON'),element('p','Empty field clears pricing. Saving changes recalculates historical estimates at current tariffs.','connection-help'),pricing.box,
    button('Validate pricing',async()=>{try{await validatePricing();}catch(e){preview.replaceChildren(element('p',e.message,'error'));}}),
    button('Insert empty template',()=>{if(pricing.input.value.trim()&&!confirm('Replace pricing draft?'))return;pricing.input.value=JSON.stringify({budgets:{},models:{}},null,2);preview.replaceChildren();}),preview);
  pricingSection.append(element('h3','Usage economics'),element('p','Optional non-secret tariffs. Daily capacity is an analytical reference, not a provider limit.','connection-help'),viewer,editor);
  const saveRow=element('div',null,'actions connection-actions');
  saveRow.append(button('Save settings',async()=>{
    if(auth==='chatgpt-oauth'&&(cost==='self-hosted'||privacy==='local')){showNotice('ChatGPT OAuth cannot be self-hosted or local',true);return;}
    let pricingPatch={};
    try{if(pricing.input.value!==initialPricing)pricingPatch={pricing:await validatePricing()};}
    catch(e){showNotice(e.message,true);return;}
    return mutateMetadata(existing?'connections/update':'connections/create',{...(existing?{id:existing.id}:{runtime:'codex-cli',auth_type:auth}),name:name.input.value,cost_model:cost||null,privacy:privacy||null,...(auth==='external-api'?{base_url:url.input.value.trim()}:{}),...pricingPatch},'Connection saved');
  },'primary'));
  form.append(settings,pricingSection,saveRow);
  refresh();
  if(existing){
    const credentials=element('section',null,'connection-section');
    credentials.append(element('h3',auth==='external-api'?'API credentials':'Authorization'));
    const status=element('div',null,'connection-status');
    status.append(element('strong',existing.status,existing.status==='connected'?'ok':'muted'),element('span','Last checked: '+formatDateTime(existing.last_checked_at),'muted'));
    credentials.append(status);
    const actions=element('div',null,'actions connection-actions');
    if(auth==='external-api'){
      const key=field('New API key','',8192);
      key.input.type='password';key.input.autocomplete='new-password';key.input.placeholder='Enter key to set or replace';
      credentials.append(element('p','Optional for unauthenticated endpoints. Existing keys are never displayed.','connection-help'),key.box);
      actions.append(button('Set / replace API key',()=>{
        const value=key.input.value;key.input.value='';
        if(!value){showNotice('Enter an API key',true);return;}
        void connectionAuth(existing,'set-key',value);
      },'primary'),button('Remove API key',()=>connectionAuth(existing,'remove-key'),'danger'));
    }else actions.append(button(existing.status==='connected'?'Reauthorize':'Authorize',()=>connectionAuth(existing,'login'),'primary'),button('Logout',()=>connectionAuth(existing,'logout'),'danger'));
    credentials.append(actions);
    form.append(credentials,element('p','Connection ID: '+existing.id,'connection-id'));
  }
  body.replaceChildren(form);
}
async function profileEditor(existing){
  const v=openDetails(existing?'Edit LLM Profile':'New LLM Profile');
  try{
    const connections=await allMetadata('connections/list');if(v!==getDetailVersion())return;
    const name=field('Name',existing?.name,120),description=field('Description / intended use',existing?.description,500,true),model=field('Model ID',existing?.model,128);
    let connection=existing?.connection_id??connections[0]?.id??'',effort=existing?.reasoning_effort??'medium',output=existing?.structured_output??'native';
    const body=$('detail-body');
    const form=element('div',null,'connection-editor');
    const identity=element('section',null,'connection-section');
    identity.append(element('h3','Profile settings'),name.box,description.box);
    const runtime=element('section',null,'connection-section');
    runtime.append(element('h3','Model and execution'),select('Connection',connections.map(c=>[c.id,c.name+' · '+c.status]),connection,x=>connection=x),model.box,select('Reasoning effort',['default','none','minimal','low','medium','high','xhigh'].map(x=>[x,x==='default'?'Provider default':x]),effort,x=>effort=x),select('Structured output',[['native','Native JSON Schema'],['prompt','Prompt-based JSON']],output,x=>output=x));
    form.append(identity,runtime);
    if(!connections.length)runtime.append(element('p','Create a Connection first.','error'));
    const save=button('Save',()=>mutateMetadata(existing?'llm-profiles/update':'llm-profiles/create',{...(existing?{id:existing.id}:{}),name:name.input.value,description:description.input.value,connection_id:connection,model:model.input.value,reasoning_effort:effort,structured_output:output},'Profile saved'),'primary');save.disabled=!connections.length;const actions=element('div',null,'actions connection-actions');actions.append(save);form.append(actions);body.replaceChildren(form);
  }catch(e){if(v===getDetailVersion())$('detail-body').replaceChildren(element('p',e.message,'error'));}
}
async function showInventory(offset){
  const v=openDetails('Cutover inventory');
  try{const r=await requestApi('llm-inventory?'+queryParams({offset,limit:50}));if(v!==getDetailVersion())return;
    const body=$('detail-body');body.replaceChildren(element('p','Read-only · Enabled/paused schedules and nonterminal Jobs. Archived references are valid for existing assignments.'),table(['Kind','ID','State','Diagnostics'],r.items.map(x=>[x.kind,x.id,x.state,[x.repair,...x.diagnostics.map(d=>d.message)].filter(Boolean).join(' · ')||'No detected issue'])));
    const prev=button('Previous',()=>showInventory(Math.max(0,offset-50))),next=button('Next',()=>showInventory(r.next_offset));prev.disabled=offset===0;next.disabled=r.next_offset===null;body.append(prev,next);
  }catch(e){if(v===getDetailVersion())$('detail-body').replaceChildren(element('p',e.message,'error'));}
}

function renderLlmConfig(profiles,connections,usageData,content){
      const section=(title,label,fn)=>{const box=element('section',null,'llm-config-section'),head=element('header');head.append(element('h2',title),button(label,fn,'primary'));box.append(head);return box;};
      const ps=section('LLM Profiles','New profile',()=>profileEditor(null)),cs=section('Connections','New connection',()=>connectionEditor(null));
      const edit=(fn)=>{const b=button('✎',fn,'llm-icon-action');b.title='Edit';b.setAttribute('aria-label','Edit');return b;};
      const checked=v=>{const n=element('span',formatDateTime(v),'muted');if(!v)return n;const d=new Date(v),now=new Date(),yesterday=new Date(now);yesterday.setDate(now.getDate()-1);const day=d.toDateString();if(day===now.toDateString()||day===yesterday.toDateString())n.textContent=(day===now.toDateString()?'Today':'Yesterday')+', '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});n.title=formatDateTime(v);return n;};
      const dependencies=(title,items,empty)=>{openDetails(title);const body=$('detail-body'),list=element('div',null,'llm-dependencies');for(const [label,fn] of items)list.append(button(label,fn,'link'));body.replaceChildren(items.length?list:element('p',empty));};
      const dependencyCount=(label,items,empty)=>{const b=button(String(items.length),()=>dependencies(label,items,empty),'link llm-count');b.setAttribute('aria-label',label+' ('+items.length+')');b.title=items.map(([name])=>name).join('\n')||empty;return b;};
      const profileLink=p=>p.lifecycle==='active'?button(p.name,()=>profileEditor(p),'link row-title'):element('span',p.name,'row-title');
      const menu=(items)=>{
        const details=element('details',null,'llm-action-menu'),summary=element('summary','⋯');
        summary.setAttribute('aria-label','More actions');
        const panel=element('div',null,'llm-action-panel');
        for(const [label,fn,disabled,danger] of items){const item=button(label,()=>{details.open=false;fn();},danger?'danger':'');item.disabled=!!disabled;panel.append(item);}
        details.append(summary,panel);return details;
      };
      ps.append(table(['Profile','Connection','Model / effort','Privacy','Cost','Output','Usage','Tasks','Actions'],profiles.map(p=>{
        const actions=element('div',null,'actions'),items=[],tasks=usageData.usage[p.id]??[];
        if(p.lifecycle==='active'){
          actions.append(edit(()=>profileEditor(p)));
          if(!p.is_default)items.push(['Set default',()=>mutateMetadata('llm-profiles/default',{id:p.id},'Default updated')]);
        }
        if(!p.is_default)items.push(['Delete',()=>{if(confirm('Delete '+p.name+'?'+(tasks.length?'\nUsed by: '+tasks.join(', ')+'\nAffected agent steps will fail until reassigned.':'')+'\nExecution history is preserved.'))mutateMetadata('llm-profiles/delete',{id:p.id,confirmed_tasks:tasks},'Profile deleted');},false,true]);
        if(items.length)actions.append(menu(items));
        const count=dependencyCount('Tasks using '+p.name,tasks.map(id=>[id,()=>showTaskDetails({task_id:id})]),'No tasks use this profile.');
        const identity=element('span',null,'llm-identity');identity.append(profileLink(p));if(p.is_default||p.lifecycle==='archived')identity.append(element('span',p.is_default?'Default':'Archived','llm-tag'));
        const output=element('span',p.structured_output==='prompt'?'Prompt':'Native');output.title=p.structured_output==='prompt'?'Prompt JSON':'Native JSON Schema';
        const connection=connections.find(c=>c.id===p.connection_id);
        return [stacked(identity,p.description),stacked(connectionIdentity(p.connection_name,connection,connection?()=>connectionEditor(connection):null,'link',false),p.connection_status==='connected'?null:p.connection_status),stacked(element('span',p.model),p.reasoning_effort),privacyIcon(connection),costIcon(connection),output,'',count,actions];
      })));
      cs.append(table(['Connection','Provider / endpoint','Status','Last checked','Profiles','Actions'],connections.map(c=>{
        const linked=profiles.filter(p=>p.connection_id===c.id),actions=element('div',null,'actions');
        actions.append(edit(()=>connectionEditor(c)),menu([['Delete',()=>{if(confirm('Delete '+c.name+' and its local credentials?'))void connectionAuth(c,'delete');},linked.length>0,true]]));
        const count=dependencyCount('Profiles using '+c.name,linked.map(p=>[p.name,()=>{if(p.lifecycle==='active')return profileEditor(p);openDetails(p.name);$('detail-body').replaceChildren(element('p','Archived profile'),element('p',p.description),element('p',p.model+' · '+p.reasoning_effort));}]),'No profiles use this connection.');
        const endpoint=stacked(element('span',c.auth_type==='external-api'?'External API':'ChatGPT Subscription'),c.base_url?.replace(/^https?:\/\//,''));if(c.base_url)endpoint.title=c.base_url;
        return [stacked(connectionIdentity(c.name,c,()=>connectionEditor(c),'link row-title'),c.pricing?Object.keys(c.pricing.models??{}).length+' model tariff(s)':'Pricing not configured'),endpoint,element('span',c.status,c.status==='connected'?'llm-status ok':'llm-status warning'),checked(c.last_checked_at),count,actions];
      })));
      content.replaceChildren(ps,cs);
}
return {renderLlmConfig,connectionAuth,privacyIcon,costIcon,connectionIdentity,connectionEditor,profileEditor,showInventory};
}
export {createLlmConfig};
