import {z} from 'zod';

// These schemas describe existing wire data, not a new storage format.
export const payload = z.record(z.unknown());
export type Payload = z.infer<typeof payload>;
export const attemptShape = {id:z.string().uuid(),retry_count:z.number().int().nonnegative()};
export const attemptSchema = z.object(attemptShape);
export type Attempt = z.infer<typeof attemptSchema>;
export const runnerJobSchema = z.object({...attemptShape,data:payload});
export const claimJobSchema = runnerJobSchema.extend({priority:z.number(),heartbeat_seconds:z.number().nullable(),started_on:z.string(),expire_in_seconds:z.number()});
export type ClaimedJob = z.infer<typeof claimJobSchema>;
export const runnerRequestSchema = z.object({job:runnerJobSchema,deadline:z.number().int()});
export type RunnerRequest = z.infer<typeof runnerRequestSchema>;
export const finalResultSchema = z.object({status:z.enum(['succeeded','failed']),summary:z.string()});
export const usageSchema = z.record(z.unknown());
export type Usage = z.infer<typeof usageSchema>;
export const runnerResultSchema = finalResultSchema.extend({session_id:z.string().nullable(),usage:usageSchema.nullable(),duration_ms:z.number(),exit_code:z.number().nullable(),artifact_ref:z.string()}).passthrough();
export type RunnerResult = z.infer<typeof runnerResultSchema>;
export const savedSessionSchema = z.object({session_id:z.string().uuid()});
export const readinessSchema = z.object({ready:z.boolean(),reason:z.string().optional()});
export const eventSchema = z.object({type:z.string(),thread_id:z.string().optional(),usage:usageSchema.nullable().optional()}).passthrough();
const storedJob = z.object({id:z.string().uuid(),state:z.string(),retryCount:z.number(),data:payload.nullable().optional(),output:z.record(z.unknown()).nullable().optional()}).passthrough();
const schedule = z.object({key:z.string()}).passthrough();
export const responses = {
  create_job:z.object({id:z.string().uuid()}),
  upsert_task:z.object({task:schedule}),
  get_task:z.object({task:schedule.nullable()}),
  delete_task:z.object({removed:z.boolean()}),
  list_tasks:z.object({tasks:z.array(schedule)}),
  preview_task:z.object({occurrences:z.array(z.unknown())}),
  claim_job:z.object({job:claimJobSchema.nullable()}),
  heartbeat_job:z.object({affected:z.number()}).passthrough(),
  complete_job:z.object({affected:z.number()}).passthrough(),
  fail_job:z.object({affected:z.number()}).passthrough(),
  get_job:z.object({job:storedJob.nullable()}),
  list_jobs:z.object({jobs:z.array(z.object({id:z.string().uuid(),task_id:z.string().nullable(),state:z.string(),retry_count:z.number().int().nonnegative(),created_on:z.string(),started_on:z.string().nullable(),completed_on:z.string().nullable()})),next_offset:z.number().int().nonnegative().nullable()}),
  get_job_artifact:z.object({job_id:z.string().uuid(),attempt:z.number().int().nonnegative(),artifact:z.enum(['events','stderr','final','metadata','session']),text:z.string(),total_lines:z.number().int().nonnegative(),next_offset:z.number().int().nonnegative().nullable(),next_line_byte_offset:z.number().int().nonnegative().nullable()})
};
export type ToolName = keyof typeof responses;
export type ToolResponse<N extends ToolName> = z.infer<(typeof responses)[N]>;
export function parseResponse<N extends ToolName>(name:N,text:string):ToolResponse<N>{
  // Indexed generic schema selection is correlated with N at runtime; TS
  // cannot carry that correlation across the union of Zod parse methods.
  return responses[name].parse(JSON.parse(text)) as ToolResponse<N>;
}
export function mcpText(raw:unknown):{isError:boolean,text:string}{
  const result=z.object({isError:z.boolean().optional(),content:z.array(z.object({type:z.string(),text:z.string().optional()}))}).parse(raw);
  const first=result.content[0];
  if(first?.type!=='text'||typeof first.text!=='string')throw Error('Invalid MCP text response');
  return {isError:result.isError===true,text:first.text};
}
export function requiredEnv(name:string):string{
  const value=process.env[name];
  if(value===undefined)throw Error('Missing environment setting: '+name);
  return value;
}
export function errorCode(error:unknown):string|undefined{
  if(typeof error==='object'&&error!==null&&'code' in error&&typeof error.code==='string')return error.code;
}
