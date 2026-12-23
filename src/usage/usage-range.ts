import {z} from 'zod';
import type {Db} from './usage-facts.js';
export class UsageInputError extends Error {}
export const usageQueryShape={
  days:z.coerce.number().int().min(1).max(90).optional(),
  timezone:z.string().min(1).max(100).optional(),
  from:z.string().datetime({offset:true}).optional(),to:z.string().datetime({offset:true}).optional(),
  bucket:z.enum(['auto','5m','15m','1h','3h','6h','1d']).optional(),
  runner:z.literal('codex').optional(),provider:z.enum(['openai','external']).optional(),
  account:z.string().regex(/^[a-f0-9]{32}$/).optional(),
  profile:z.union([z.literal('unknown'),z.string().uuid()]).optional(),
  task:z.string().min(1).max(256).optional(),unlinked:z.literal('true').optional(),
  economic_metric:z.string().min(1).max(512).optional(),
  metric:z.enum(['input','cached','uncached','output','reasoning','duration_seconds','5h','weekly']).optional(),
  sort:z.enum(['default','runs','executions','no_runner','total','average','average_job','cache_ratio']).optional(),
  order:z.enum(['asc','desc']).optional(),
  limit:z.coerce.number().int().min(1).max(100).optional(),
  offset:z.coerce.number().int().min(0).max(100000).optional()
};
export type UsageQuery=z.infer<z.ZodObject<typeof usageQueryShape>>;
const intervals={'5m':300,'15m':900,'1h':3600,'3h':10800,'6h':21600,'1d':86400};
type Bucket=keyof typeof intervals;
export function isExplicit(a:UsageQuery){
  return Object.keys(a).some(k=>!['days','timezone'].includes(k));
}
export function rangeSpec(a:UsageQuery){
  if(a.days!==undefined||!a.from||!a.to||!a.timezone||a.task&&a.unlinked)throw new UsageInputError('Use from, to and timezone; do not combine with days or conflicting Task filters');
  const from=Date.parse(a.from),to=Date.parse(a.to),duration=(to-from)/1000;
  if(!Number.isFinite(duration)||duration<=0||duration>90*86400)throw new UsageInputError('Range must be positive and at most 90 days');
  try{new Intl.DateTimeFormat('en',{timeZone:a.timezone});}catch{throw new UsageInputError('Unknown timezone');}
  const bucket:Bucket=a.bucket&&a.bucket!=='auto'?a.bucket:duration<=3600?'5m':duration<=21600?'15m':duration<=86400?'1h':duration<=259200?'3h':duration<=604800?'6h':'1d';
  if(bucket!=='1d'&&Math.ceil(to/(intervals[bucket]*1000))-Math.floor(from/(intervals[bucket]*1000))>500)throw new UsageInputError('Select a larger bucket (maximum 500)');
  return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),timezone:a.timezone,bucket};
}
export type Range=ReturnType<typeof rangeSpec>;
export type TimeBucket={start:string;from:string;to:string};
export async function timeBuckets(db:Db,r:Range):Promise<TimeBucket[]>{
  const {rows:zones}=await db.executeSql('SELECT 1 FROM pg_timezone_names WHERE name=$1',[r.timezone]);
  if(!zones.length)throw new UsageInputError('Unknown timezone');
  const from=Date.parse(r.from),to=Date.parse(r.to);
  let starts:number[];
  if(r.bucket==='1d'){
    const {rows}=await db.executeSql(`SELECT DISTINCT (local_day AT TIME ZONE $3) AS start
      FROM generate_series(date_trunc('day',$1::timestamptz AT TIME ZONE $3),
      date_trunc('day',$2::timestamptz AT TIME ZONE $3),interval '1 day') local_day ORDER BY start`,[r.from,r.to,r.timezone]);
    starts=rows.map(x=>+new Date(x.start)).filter(x=>x<to);
  }else{
    const width=intervals[r.bucket]*1000;starts=[];
    for(let start=Math.floor(from/width)*width;start<to;start+=width)starts.push(start);
  }
  if(!starts.length||starts.length>500)throw new UsageInputError('Invalid bucket boundaries');
  return starts.map((start,i)=>({start:new Date(start).toISOString(),from:new Date(i===0?from:Math.max(from,start)).toISOString(),to:new Date(Math.min(to,starts[i+1]??to)).toISOString()}));
}
export function bucketIndex(buckets:TimeBucket[],value:string|Date){
  const t=+new Date(value);let low=0,high=buckets.length-1;
  while(low<=high){const mid=(low+high)>>1,b=buckets[mid];if(t<Date.parse(b.from))high=mid-1;else if(t>=Date.parse(b.to))low=mid+1;else return mid;}
  return -1;
}
