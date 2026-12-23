// Read-side normalization only. Callers must supply all retained owners of candidate sessions
// and all physical rows of their logical launches before applying report filters.
export type ExecutionOwner={job_id:string;attempt:number;step_index:number|null;worker_id:string;provider:string;account_id:string|null;session_id:string|null};
export type Observation={worker_id:string;observation_id:string;provider:string;account_id:string;endpoint:string;request:unknown;response:unknown;http_status:number;fetched_at:string};
export type Window='5h'|'weekly';
type Json=Record<string,unknown>;
const obj=(x:unknown):Json=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Json:{};
const array=(x:unknown):unknown[]=>Array.isArray(x)?x:[];
export const nonnegative=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
function timestamp(x:unknown){
  if(typeof x!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(x))return null;
  const date=new Date(x.slice(0,10)+'T00:00:00Z'),time=Date.parse(x);
  return Number.isFinite(time)&&Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===x.slice(0,10)&&Number(x.slice(11,13))<24?time:null;
}
const key=(...x:unknown[])=>JSON.stringify(x);
const sessionKey=(x:{provider:string;account_id:string|null},id:string)=>key(x.provider,x.account_id,id);
export const logicalKey=(x:ExecutionOwner)=>key(x.job_id,x.attempt,x.step_index);
export function nativeMetrics(usage:unknown,startedAt:unknown,finishedAt:unknown){
  const u=obj(usage),input=nonnegative(u.input_tokens),cached=nonnegative(u.cached_input_tokens);
  const pair=input!==null&&cached!==null&&cached<=input;
  const start=timestamp(startedAt),finish=timestamp(finishedAt);
  return {input,cached,output:nonnegative(u.output_tokens),reasoning:nonnegative(u.reasoning_output_tokens),
    uncached:pair?input!-cached!:null,cache_input:pair?input:null,cache_cached:pair?cached:null,
    duration_seconds:start!==null&&finish!==null?nonnegative((finish-start)/1000):null};
}
export function uniqueLogicalOwners(rows:ExecutionOwner[]){
  const counts=new Map<string,number>();
  for(const row of rows){const k=logicalKey(row);counts.set(k,(counts.get(k)??0)+1);}
  return rows.filter(r=>counts.get(logicalKey(r))===1);
}
type Stamp={data_as_of:string|null;fetched_at:string;key:string};
type Sample<T>=Stamp&{value:T};
function stamp(o:Observation):Stamp{
  const asOf=obj(o.response).data_as_of;
  return {data_as_of:timestamp(asOf)!==null?asOf as string:null,fetched_at:o.fetched_at,key:key('multistep',o.worker_id,o.observation_id)};
}
// Preserve sub-millisecond watermark ordering when both values use UTC (the provider format).
function instant(s:string){
  const ms=Date.parse(s),fraction=s.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/)?.[1]??'';
  return [ms,(fraction+'000').slice(3).replace(/0+$/,'')] as const;
}
function compareTime(a:string,b:string){const x=instant(a),y=instant(b);return x[0]-y[0]||(x[1]>y[1]?1:x[1]<y[1]?-1:0);}
function compare(a:Stamp,b:Stamp){return compareTime(a.data_as_of??a.fetched_at,b.data_as_of??b.fetched_at)||compareTime(a.fetched_at,b.fetched_at)||(a.key>b.key?1:a.key<b.key?-1:0);}
function latest<T>(old:Sample<T>|null,s:Stamp,value:T):Sample<T>{return !old||compare(s,old)>0?{...s,value}:old;}
const validObservation=(o:Observation)=>o.provider==='openai'&&!!o.account_id&&timestamp(o.fetched_at)!==null;
function identityMatches(value:Json,o:Observation){return (!('account_id' in value)||value.account_id===o.account_id)&&(!('provider' in value)||value.provider===o.provider);}
const success=(o:Observation)=>o.http_status>=200&&o.http_status<300;
const fields={'5h':'five_hour_limit_percent',weekly:'weekly_limit_percent'} as const;
const windows=Object.keys(fields) as Window[];
const label=(v:unknown)=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(v)?v:null;
type Group={model:string|null;effort:string|null;speed:string|null;quota:Record<Window,number|null>};
type ThreadUsage={quota:Record<Window,Sample<number>|null>;attempt:Sample<'available'|'unavailable'|'missing'|'invalid'|'http_error'>|null;groups:Sample<{groups:Group[];quota:Record<Window,number|null>}>|null};
// Compare JSON structure without depending on object property order.
function canonical(v:unknown):unknown{
  if(Array.isArray(v))return v.map(canonical);
  if(v!==null&&typeof v==='object')return Object.fromEntries(Object.keys(obj(v)).sort().map(k=>[k,canonical(obj(v)[k])]));
  return v;
}
export function normalizeThreads(owners:ExecutionOwner[],observations:Observation[]){
  const sessionOwners=new Map<string,ExecutionOwner[]>(),unique=new Set(uniqueLogicalOwners(owners));
  for(const row of owners){if(!row.account_id||!row.session_id)continue;const k=sessionKey(row,row.session_id);const list=sessionOwners.get(k)??[];list.push(row);sessionOwners.set(k,list);}
  const result=new Map<string,ThreadUsage>();
  for(const o of observations){
    if(o.endpoint!=='threads'||!validObservation(o))continue;
    const response=obj(o.response),s=stamp(o),requested=new Set(array(obj(o.request).threads).map(t=>obj(t).thread_id).filter((v):v is string=>typeof v==='string'&&!!v));
    const returned=new Map<string,Json[]>();
    for(const raw of array(response.threads)){const t=obj(raw);if(typeof t.thread_id!=='string'||!requested.has(t.thread_id))continue;const list=returned.get(t.thread_id)??[];list.push(t);returned.set(t.thread_id,list);}
    for(const id of requested){
      const rows=sessionOwners.get(sessionKey(o,id));
      if(rows?.length!==1||!unique.has(rows[0]))continue;
      const k=logicalKey(rows[0]),state=result.get(k)??{quota:{'5h':null,weekly:null},attempt:null,groups:null};
      const entries=returned.get(id)??[],entry=entries[0];
      const conflict=entries.slice(1).some(t=>JSON.stringify(canonical(t))!==JSON.stringify(canonical(entry)));
      const status=!success(o)?'http_error':!identityMatches(obj(o.request),o)||!identityMatches(response,o)||conflict?'invalid':!entry?'missing':!identityMatches(entry,o)?'invalid':entry.data_status==='available'?'available':entry.data_status==='unavailable'?'unavailable':'invalid';
      if(!state.attempt||compareTime(s.fetched_at,state.attempt.fetched_at)>0||(compareTime(s.fetched_at,state.attempt.fetched_at)===0&&s.key>state.attempt.key))state.attempt={...s,value:status};
      if(status==='available'){
        const quota={'5h':nonnegative(entry[fields['5h']]),weekly:nonnegative(entry[fields.weekly])};
        for(const window of windows){const value=quota[window];if(value!==null)state.quota[window]=latest(state.quota[window],s,value);}
        if(Array.isArray(entry.groups)&&entry.groups.length){
          const groups=entry.groups.map(raw=>{const g=obj(raw);return {model:label(g.model),effort:label(g.reasoning_effort),speed:label(g.speed),quota:{'5h':nonnegative(g[fields['5h']]),weekly:nonnegative(g[fields.weekly])}};});
          if(groups.every(g=>g.model!==null))state.groups=latest(state.groups,s,{groups,quota});
        }
      }
      result.set(k,state);
    }
  }
  return result;
}
export type Gauge={window:Window;duration_seconds:number;used_percent:number;remaining_percent:number;reset_at:string|null;plan:string|null};
export function accountSamples(observations:Observation[]){
  const samples:{provider:string;account_id:string;sample:Sample<Gauge>}[]=[];
  for(const o of observations){
    if(o.endpoint!=='account'||!validObservation(o)||!success(o))continue;
    const response=obj(o.response);if(!identityMatches(response,o))continue;
    const rate=obj(response.rate_limit),s=stamp(o),found=new Map<Window,Gauge[]>();
    for(const raw of [rate.primary_window,rate.secondary_window]){
      const w=obj(raw),duration=w.limit_window_seconds,window=duration===18000?'5h':duration===604800?'weekly':null;
      const used=nonnegative(w.used_percent);if(!window||used===null||used>100)continue;
      const reset=nonnegative(w.reset_at),date=reset===null?null:new Date(reset*1000);
      const gauge:Gauge={window,duration_seconds:duration as number,used_percent:used,remaining_percent:100-used,reset_at:date&&Number.isFinite(date.getTime())?date.toISOString():null,plan:label(response.plan_type)};
      const list=found.get(window)??[];list.push(gauge);found.set(window,list);
    }
    for(const list of found.values())if(list.every(x=>JSON.stringify(x)===JSON.stringify(list[0])))samples.push({provider:o.provider,account_id:o.account_id,sample:{...s,value:list[0]}});
  }
  return samples;
}
export function latestGaugeSamples(samples:ReturnType<typeof accountSamples>){
  const result=new Map<string,ReturnType<typeof accountSamples>[number]>();
  for(const item of samples){
    const k=key(item.provider,item.account_id,item.sample.value.window),old=result.get(k);
    if(!old||compare(item.sample,old.sample)>0)result.set(k,item);
  }
  return [...result.values()];
}

export const latestGauges=(observations:Observation[])=>latestGaugeSamples(accountSamples(observations));
