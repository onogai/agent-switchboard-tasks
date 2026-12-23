const $=id=>document.getElementById(id);
const element=(tag,value,cls)=>{const n=document.createElement(tag);if(value!==undefined&&value!==null)n.textContent=String(value);if(cls)n.className=cls;return n;};
const button=(label,fn,cls)=>{const n=element('button',label,cls);n.type='button';n.onclick=fn;return n;};
const formatNumber=v=>v===null||v===undefined?'—':new Intl.NumberFormat().format(Number(v));
const jobStateLabel=state=>({created:'Queued',retry:'Retrying',active:'Running',completed:'Completed',failed:'Failed',cancelled:'Cancelled'}[state]??state);
const claimStatus=reason=>reason===null?'Enabled':reason==='Operator pause'?'Paused':reason===undefined?'Unknown':'Unavailable';
const dateTimeFormat=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const formatDateTime=v=>v?dateTimeFormat.format(new Date(v)):'—';
function compactTaskDate(v){
  const n=element('span',null);if(!v){n.textContent='—';return n;}
  const d=new Date(v),now=new Date(),yesterday=new Date(now),tomorrow=new Date(now);
  yesterday.setDate(now.getDate()-1);tomorrow.setDate(now.getDate()+1);
  const day=d.toDateString(),time=d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const label=day===now.toDateString()?'Today':day===tomorrow.toDateString()?'Tomorrow':day===yesterday.toDateString()?'Yesterday':d.toLocaleDateString(undefined,{month:'short',day:'numeric',...(d.getFullYear()!==now.getFullYear()?{year:'numeric'}:{})});
  n.textContent=label+', '+time;n.title=formatDateTime(v);return n;
}
const formatDuration=(start,end)=>start&&end?Math.max(0,Math.round((Date.parse(end)-Date.parse(start))/1000))+' s':'—';
const jsonBlock=v=>element('pre',JSON.stringify(v,null,2));
const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
const queryParams=p=>new URLSearchParams(Object.entries(p).filter(([,v])=>v!==''&&v!==undefined&&v!==null));
function table(headers,rows){
  const wrap=element('div',null,'scroll'),t=element('table'),head=element('thead'),hr=element('tr'),body=element('tbody');
  for(const h of headers)hr.append(element('th',h));head.append(hr);t.append(head,body);
  for(const row of rows){const tr=element('tr');for(const v of row){const td=element('td');if(v instanceof Node)td.append(v);else td.textContent=v??'—';tr.append(td);}body.append(tr);}
  if(!rows.length){const tr=element('tr'),td=element('td','No records','muted');td.colSpan=headers.length;tr.append(td);body.append(tr);}
  wrap.append(t);return wrap;
}
function stats(items){const box=element('div',null,'stats');for(const [label,value,cls] of items){const item=element('span',null,'stat-inline'+(cls?' '+cls:''));item.append(element('strong',value),element('span',label));box.append(item);}return box;}
function summaryRow(label,items){const row=element('div',null,'summary-row');row.append(element('span',label,'summary-label'),stats(items));return row;}
function stacked(primary,secondary){const box=element('div',null,'cell-stack');box.append(primary);if(secondary!==undefined&&secondary!==null)box.append(element('span',secondary,'secondary'));return box;}
function stateClass(state){return state==='failed'?'error':state==='completed'?'ok':state==='active'||state==='retry'?'warning':'muted';}

export {$,element,button,formatNumber,jobStateLabel,claimStatus,formatDateTime,compactTaskDate,formatDuration,jsonBlock,timezone,queryParams,table,stats,summaryRow,stacked,stateClass};
