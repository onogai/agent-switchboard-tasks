import {z} from 'zod';

// These schemas describe existing wire data, not a new storage format.
export const payload = z.record(z.unknown());
export type Payload = z.infer<typeof payload>;
export const attemptShape = {id:z.string().uuid(),retry_count:z.number().int().nonnegative()};
export type Attempt = z.infer<z.ZodObject<typeof attemptShape>>;
const claimJobSchema = z.object({...attemptShape,data:payload,priority:z.number(),heartbeat_seconds:z.number().nullable(),started_on:z.string(),expire_in_seconds:z.number()});
export type ClaimedJob = z.infer<typeof claimJobSchema>;
export const resolvedProfileSchema=z.object({
  profile_id:z.string().uuid(),profile_name:z.string().min(1).max(120),
  connection_id:z.string().uuid(),connection_name:z.string().min(1).max(120),
  runtime:z.literal('codex-cli'),auth_type:z.enum(['chatgpt-oauth','external-api']),
  model:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/),reasoning_effort:z.enum(['none','minimal','low','medium','high','xhigh','default']),
  structured_output:z.enum(['native','prompt']).optional(),
  selection_source:z.enum(['step','job','default'])
}).strict();
export type ResolvedProfile=z.infer<typeof resolvedProfileSchema>;
export const usageSchema = z.record(z.unknown());
export const eventSchema = z.object({type:z.string(),thread_id:z.string().optional(),usage:usageSchema.nullable().optional()}).passthrough();
const responses = {
  claim_job:z.object({job:claimJobSchema.nullable()}),
  heartbeat_job:z.object({affected:z.number()}).passthrough(),
  complete_job:z.object({affected:z.number()}).passthrough(),
  fail_job:z.object({affected:z.number()}).passthrough()
};
type QueueOperation = keyof typeof responses;
type QueueResponse<N extends QueueOperation> = z.infer<(typeof responses)[N]>;
export function parseQueueResponse<N extends QueueOperation>(name:N,text:string):QueueResponse<N>{
  // Indexed generic schema selection is correlated with N at runtime; TS
  // cannot carry that correlation across the union of Zod parse methods.
  return responses[name].parse(JSON.parse(text)) as QueueResponse<N>;
}
export function requiredEnv(name:string):string{
  const value=process.env[name];
  if(value===undefined)throw Error('Missing environment setting: '+name);
  return value;
}
export function errorCode(error:unknown):string|undefined{
  if(typeof error==='object'&&error!==null&&'code' in error&&typeof error.code==='string')return error.code;
}
