const localInput=d=>{const p=v=>String(v).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes());};
function localInstant(value){
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value))throw Error('Choose a local date and time');
  const d=new Date(value);
  // Date chooses the earlier instant in a fold. A round trip rejects a nonexistent time.
  if(!Number.isFinite(+d)||localInput(d)!==value)throw Error('This local time does not exist (DST transition)');
  const offset=-d.getTimezoneOffset(),sign=offset<0?'-':'+',p=v=>String(v).padStart(2,'0');
  return value+':00'+sign+p(Math.floor(Math.abs(offset)/60))+':'+p(Math.abs(offset)%60);
}
const timeLabel=v=>new Date(v).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'shortOffset'});
function chartSamples(data,metric,account){
  return data.series.map(b=>{
    if(metric.startsWith('util_')){
      const window=metric.slice(5),v=b.utilization.find(x=>x.account===account&&x.window===window);
      return {time:b.start,value:v?.used_percent??null,reset:v?.reset_at??null,partial:false,coverage:v?.fetched_at?'Observed '+timeLabel(v.fetched_at):'No snapshot'};
    }
    if(metric==='5h'||metric==='weekly'){
      const q=b.quota.find(x=>x.account===account&&x.window===metric);
      return {time:b.start,value:q?.total??null,reset:null,partial:!!q&&q.samples<q.eligible,coverage:q?q.samples+' / '+q.eligible:'No recorded usage'};
    }
    const m=b.metrics[metric];return {time:b.start,value:m.total,reset:null,partial:m.samples<b.executions,coverage:m.samples+' / '+b.executions};
  });
}

export {localInput,localInstant,timeLabel,chartSamples};
