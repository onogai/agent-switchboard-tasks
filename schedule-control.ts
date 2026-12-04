import type {PgBoss,ScheduleOptions} from 'pg-boss';
import {QueueError} from './db-config.js';

export const taskQueue='tasks3'; // persisted pg-boss identity
type Db=ReturnType<PgBoss['getDb']>;
type Schedule=NonNullable<Awaited<ReturnType<PgBoss['getSchedule']>>>;
type StoredSchedule=Schedule & {paused:boolean,pausedAt:string|null};
const columns=(alias:string)=>`${alias}.name,${alias}.key,${alias}.kind,${alias}.cron,${alias}.timezone,${alias}.data,${alias}.options,${alias}.created_on AS "createdOn",${alias}.updated_on AS "updatedOn",${alias}.last_job_id AS "lastJobId"`;
// Pinned pg-boss 12.40 schema. Only schedule definition metadata is read here.
// Active scheduling/validation and sending stay owned by pg-boss.
export function scheduleControl(boss:PgBoss){
  const queue=taskQueue;
  const db=boss.getDb();
  async function init(){
    await db.executeSql('CREATE SCHEMA IF NOT EXISTS tasks_admin');
    await db.executeSql(`CREATE TABLE IF NOT EXISTS tasks_admin.paused_schedule (
      name text NOT NULL CHECK(name = 'tasks3'), key text NOT NULL,
      kind text NOT NULL, cron text NOT NULL, timezone text, data jsonb, options jsonb,
      created_on timestamptz NOT NULL, updated_on timestamptz NOT NULL,
      last_job_id uuid, paused_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(name,key))`);
  }
  async function list(key?:string,conn=db):Promise<StoredSchedule[]>{
    const {rows}=await conn.executeSql(`SELECT ${columns('s')},false AS paused,NULL::timestamptz AS "pausedAt"
      FROM pgboss.schedule s WHERE s.name=$1 AND ($2::text IS NULL OR s.key=$2)
      UNION ALL SELECT ${columns('p')},true AS paused,p.paused_at AS "pausedAt"
      FROM tasks_admin.paused_schedule p WHERE p.name=$1 AND ($2::text IS NULL OR p.key=$2)
      ORDER BY name,key`,[queue,key??null]);
    return rows;
  }
  async function get(key:string,conn=db){
    const rows=await list(key,conn);
    if(rows.length>1)throw new QueueError('Conflicting schedule state');
    return rows[0]??null;
  }
  async function mutate<T>(key:string,fn:(conn:Db,current:StoredSchedule|null)=>Promise<T>){
    if(!db.beginTransaction)throw new QueueError('Transactional schedule control unavailable');
    const tx=await db.beginTransaction();
    try{
      // One lock per schedule identity for all UI and MCP mutations.
      await tx.db.executeSql('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[queue,key]);
      const current=await get(key,tx.db);
      const result=await fn(tx.db,current);
      await tx.commit();
      return result;
    }catch(error){await tx.rollback();throw error;}
  }
  async function upsert(key:string,cron:string,data:object,options:ScheduleOptions){
    return mutate(key,async(conn,current)=>{
      // For a paused task, validate through pg-boss inside the transaction, then
      // retain the definition in the paused store without exposing a live row.
      await boss.schedule(queue,cron,data,{...options,key,db:conn});
      if(current?.paused){
        await conn.executeSql(`UPDATE tasks_admin.paused_schedule p SET
          kind=s.kind,cron=s.cron,timezone=s.timezone,data=s.data,options=s.options,updated_on=s.updated_on
          FROM pgboss.schedule s WHERE p.name=$1 AND p.key=$2 AND s.name=p.name AND s.key=p.key`,[queue,key]);
        await boss.unschedule(queue,key,{db:conn});
      }
      return get(key,conn);
    });
  }
  async function pause(key:string){
    return mutate(key,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown schedule');
      if(!current.paused){
        // Delete and preserve in one statement. The row lock also orders this
        // operation against pg-boss's atomic cursor/occurrence insert.
        await conn.executeSql(`WITH moved AS (
          DELETE FROM pgboss.schedule WHERE name=$1 AND key=$2
          RETURNING name,key,kind,cron,timezone,data,options,created_on,updated_on,last_job_id
        ) INSERT INTO tasks_admin.paused_schedule
          (name,key,kind,cron,timezone,data,options,created_on,updated_on,last_job_id)
          SELECT * FROM moved`,[queue,key]);
      }
      return get(key,conn);
    });
  }
  async function resume(key:string){
    return mutate(key,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown schedule');
      if(current.paused){
        // New pg-boss schedule cursor starts at database time, not the pause
        // timestamp. The original missed policy still applies to future downtime.
        await boss.schedule(queue,current.cron,current.data,{...current.options,key,tz:current.timezone,db:conn});
        await conn.executeSql(`UPDATE pgboss.schedule s SET created_on=p.created_on,last_job_id=p.last_job_id
          FROM tasks_admin.paused_schedule p WHERE s.name=$1 AND s.key=$2 AND p.name=s.name AND p.key=s.key`,[queue,key]);
        await conn.executeSql('DELETE FROM tasks_admin.paused_schedule WHERE name=$1 AND key=$2',[queue,key]);
      }
      return get(key,conn);
    });
  }
  async function remove(key:string){
    return mutate(key,async(conn)=>{
      await boss.unschedule(queue,key,{db:conn});
      await conn.executeSql('DELETE FROM tasks_admin.paused_schedule WHERE name=$1 AND key=$2',[queue,key]);
      return {removed:true};
    });
  }
  async function runTask(key:string){
    return mutate(key,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown schedule');
      const {key:_key,tz:_tz,missed:_missed,precision:_precision,...options}=current.options??{};
      const id=await boss.send(queue,{...current.data,task_id:key},{...options,db:conn});
      if(!id)throw new QueueError('Job not enqueued');
      return {job_id:id};
    });
  }
  async function setTaskPaused(key:string,paused:boolean){return paused?pause(key):resume(key);}
  return {init,list,get,upsert,setTaskPaused,remove,runTask};
}
