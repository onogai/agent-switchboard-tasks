import {z} from 'zod';
import type {PgBoss} from 'pg-boss';
import {taskQueue} from './schedule-control.js';
export const jobListShape={
    task_id:z.string().optional(),
    state:z.enum(['created','retry','active','completed','cancelled','failed']).optional(),
    created_from:z.string().datetime({offset:true}).optional(),
    created_to:z.string().datetime({offset:true}).optional(),
    limit:z.number().int().min(1).max(100).default(20),
    offset:z.number().int().min(0).max(2147483647).default(0)
  };
export async function listJobs(boss:PgBoss,a:z.infer<z.ZodObject<typeof jobListShape>>){
  const queue=taskQueue;
    // pg-boss 12.40 findJobs is oldest-first and has no state/time-range filters.
    // Reuse its pool and pinned schema; filter/order/limit in PostgreSQL.
    const {rows}=await boss.getDb().executeSql(`
      SELECT id AS job_id, CASE WHEN jsonb_typeof(data->'task_id')='string' THEN data->>'task_id' END AS task_id,
        state, retry_count, created_on, started_on, completed_on
      FROM pgboss.job
      WHERE name=$1
        AND ($2::text IS NULL OR data->'task_id'=to_jsonb($2::text))
        AND ($3::pgboss.job_state IS NULL OR state=$3::pgboss.job_state)
        AND ($4::timestamptz IS NULL OR created_on >= $4::timestamptz)
        AND ($5::timestamptz IS NULL OR created_on < $5::timestamptz)
      ORDER BY created_on DESC,id DESC
      LIMIT $6 OFFSET $7
    `,[queue,a.task_id??null,a.state??null,a.created_from??null,a.created_to??null,a.limit+1,a.offset]);
    return {jobs:rows.slice(0,a.limit),next_offset:rows.length>a.limit?a.offset+a.limit:null};
}
