import {z} from 'zod';
const id=z.string().min(1).max(256);
const timestamp=z.string().datetime({offset:true});
const scope={worker_id:id,provider:z.literal('openai'),account_id:id};
export const executionShape={...scope,execution_id:id,job_id:z.string().uuid(),task_id:id.nullable(),attempt:z.number().int().nonnegative(),step_index:z.number().int().nonnegative().nullable(),step_name:id.nullable(),session_id:id.nullable(),session_created_at:timestamp.nullable(),started_at:timestamp,finished_at:timestamp,model:id.nullable(),reasoning_effort:id.nullable(),usage:z.record(z.number().finite().nonnegative()),status:z.enum(['succeeded','failed'])};
export const observationShape={...scope,observation_id:z.string().uuid(),endpoint:z.enum(['account','threads','history']),request:z.record(z.unknown()),fetched_at:timestamp,http_status:z.number().int().min(100).max(599),response:z.unknown().refine(v=>v!==undefined)};
export const sessionQueryShape={...scope,delay_seconds:z.number().int().min(0).max(604800).default(21600),horizon_seconds:z.number().int().min(1).max(2592000).default(604800)};
type Db={executeSql:(sql:string,values?:any[])=>Promise<{rows:any[]}>};
export function usageStorage(db:Db){
  return {
    async init(){
      await db.executeSql('CREATE SCHEMA IF NOT EXISTS usage_analytics');
      await db.executeSql(`CREATE TABLE IF NOT EXISTS usage_analytics.executions (
        worker_kind text NOT NULL, execution_id text NOT NULL, worker_id text NOT NULL,
        provider text NOT NULL, account_id text NOT NULL, job_id uuid NOT NULL,
        task_id text, session_id text, session_created_at timestamptz, finished_at timestamptz NOT NULL,
        payload jsonb NOT NULL, PRIMARY KEY(worker_kind,worker_id,execution_id))`);
      await db.executeSql(`CREATE INDEX IF NOT EXISTS usage_execution_scope ON usage_analytics.executions(worker_kind,worker_id,provider,account_id,finished_at)`);
      await db.executeSql(`CREATE TABLE IF NOT EXISTS usage_analytics.observations (
        worker_kind text NOT NULL, observation_id uuid NOT NULL, worker_id text NOT NULL,
        provider text NOT NULL, account_id text NOT NULL, endpoint text NOT NULL,
        fetched_at timestamptz NOT NULL, payload jsonb NOT NULL,
        PRIMARY KEY(worker_kind,worker_id,observation_id))`);
    },
    async execution(kind:string,a:z.infer<z.ZodObject<typeof executionShape>>){
      await db.executeSql(`INSERT INTO usage_analytics.executions
        (worker_kind,execution_id,worker_id,provider,account_id,job_id,task_id,session_id,session_created_at,finished_at,payload)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) ON CONFLICT DO NOTHING`,
        [kind,a.execution_id,a.worker_id,a.provider,a.account_id,a.job_id,a.task_id,a.session_id,a.session_created_at,a.finished_at,JSON.stringify(a)]);
      return {accepted:true};
    },
    async observation(kind:string,a:z.infer<z.ZodObject<typeof observationShape>>){
      await db.executeSql(`INSERT INTO usage_analytics.observations
        (worker_kind,observation_id,worker_id,provider,account_id,endpoint,fetched_at,payload)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) ON CONFLICT DO NOTHING`,
        [kind,a.observation_id,a.worker_id,a.provider,a.account_id,a.endpoint,a.fetched_at,JSON.stringify(a)]);
      return {accepted:true};
    },
    async sessions(kind:string,a:z.infer<z.ZodObject<typeof sessionQueryShape>>){
      const {rows}=await db.executeSql(`SELECT session_id AS thread_id,min(session_created_at) AS created_at
        FROM usage_analytics.executions WHERE worker_kind=$1 AND worker_id=$2 AND provider=$3 AND account_id=$4
        AND session_id IS NOT NULL AND session_created_at IS NOT NULL
        GROUP BY session_id HAVING max(finished_at)<=now()-($5::int*interval '1 second')
        AND max(finished_at)>=now()-($6::int*interval '1 second')
        ORDER BY min(session_created_at),session_id`,
        [kind,a.worker_id,a.provider,a.account_id,a.delay_seconds,a.horizon_seconds]);
      return {threads:rows};
    }
  };
}
