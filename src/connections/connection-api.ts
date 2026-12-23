import {readFileSync} from 'node:fs';
import {z} from 'zod';
import {requiredEnv,resolvedProfileSchema,type ResolvedProfile} from '../common/contracts.js';
import {StepError} from '../tasks/definition.js';

const connectionSchema=z.object({id:z.string().uuid(),runtime:z.literal('codex-cli'),auth_type:z.enum(['chatgpt-oauth','external-api']),base_url:z.string().nullable().optional()});
export type ConnectionStatus='connected'|'unconfigured'|'unavailable'|'unknown';
async function request(path:string,body:object,signal?:AbortSignal,deadline=Infinity){
  const remaining=Math.min(5000,deadline-Date.now());
  if(remaining<=0||signal?.aborted)throw new StepError('LLM Connection request cancelled');
  const timeout=AbortSignal.timeout(remaining);
  const token=readFileSync(requiredEnv('EXECUTOR_TOKEN_FILE'),'utf8').trim();
  const r=await fetch(requiredEnv('QUEUE_API_URL')+'/llm/'+path,{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),
    signal:signal?AbortSignal.any([signal,timeout]):timeout});
  const data=await r.json();
  if(!r.ok){
    if(r.status===409&&['Selected LLM Profile does not exist','No default LLM Profile configured','Unsupported LLM runtime','Unknown LLM Connection'].includes(data?.error))
      throw new StepError(data.error);
    throw new StepError('LLM Connection API unavailable');
  }
  return data;
}
export async function resolveProfile(stepId:unknown,jobId:unknown,signal:AbortSignal,deadline:number,stepName?:unknown,jobName?:unknown):Promise<ResolvedProfile>{
  const id=z.string().uuid().optional();
  const step=id.safeParse(stepId),job=id.safeParse(jobId);
  if(!step.success||!job.success)throw new StepError('Invalid captured LLM Profile ID');
  try{return resolvedProfileSchema.parse(await request('resolve',{step_profile_id:step.data,job_profile_id:job.data,step_profile:stepName,job_profile:jobName},signal,deadline));}
  catch(e){if(e instanceof StepError)throw e;throw new StepError('LLM Profile resolution unavailable');}
}
export async function getConnection(id:string){
  return connectionSchema.parse(await request('connection',{id}));
}
export async function listConnections(signal:AbortSignal){
  const ids:string[]=[];
  let offset=0;
  while(true){
    const page=z.object({connections:z.array(connectionSchema).max(100),next_offset:z.number().int().nullable()})
      .parse(await request('connections',{limit:100,offset},signal));
    ids.push(...page.connections.filter(c=>c.auth_type==='chatgpt-oauth').map(c=>c.id));
    if(page.next_offset===null)return ids;
    if(page.next_offset<=offset||ids.length>=10000)throw Error('Connection inventory exceeds supported size');
    offset=page.next_offset;
  }
}
export async function reportConnectionStatus(id:string,status:ConnectionStatus){
  await request('status',{id,status});
}

export type AuthCommand = {
  id: string;
  connection_id: string;
  action: 'login' | 'cancel' | 'logout' | 'set-key' | 'remove-key' | 'delete';
  api_key?: string;
};

export async function pollAuthCommands(signal: AbortSignal): Promise<AuthCommand[]> {
  const data = await request('auth/poll', {}, signal);
  return z.object({
    commands: z.array(z.object({
      id: z.string().uuid(),
      connection_id: z.string().uuid(),
      action: z.enum(['login', 'cancel', 'logout','set-key','remove-key','delete']),
      api_key:z.string().max(8192).optional(),
    })),
  }).parse(data).commands;
}

export async function reportAuthState(
  connectionId: string,
  commandId: string,
  status: import('./connection-auth.js').LoginStatus,
) {
  await request('auth/state', { connection_id: connectionId, command_id: commandId, status });
}

export async function acknowledgeAuthCommand(id: string) {
  await request('auth/ack', { id });
}

export async function isAuthCommandCurrent(id: string, signal: AbortSignal): Promise<boolean> {
  return z.object({ current: z.boolean() }).parse(await request('auth/current', { id }, signal)).current;
}

export async function deleteConnectionMetadata(id:string,commandId:string){await request('auth/delete',{id,command_id:commandId});}
