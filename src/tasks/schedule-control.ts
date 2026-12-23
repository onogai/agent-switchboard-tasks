import type {PgBoss,ScheduleOptions} from 'pg-boss';
import {QueueError} from '../common/db-config.js';
import {lockLlmMetadata} from '../connections/llm-profiles.js';

export const taskQueue='tasks3'; // persisted pg-boss identity
type Db=ReturnType<PgBoss['getDb']>;
type Schedule=NonNullable<Awaited<ReturnType<PgBoss['getSchedule']>>>;
type Task=Pick<Schedule,'cron'|'timezone'|'data'|'options'|'createdOn'|'updatedOn'> & {
  task_id:string;paused:boolean;pausedAt:string|null;
};
export function scheduleControl(boss:PgBoss){
  const db=boss.getDb();
  async function init(){
    await db.executeSql('CREATE SCHEMA IF NOT EXISTS tasks_admin');
    await db.executeSql(`CREATE TABLE IF NOT EXISTS tasks_admin.paused_tasks (
      task_id text PRIMARY KEY, cron text NOT NULL, timezone text, data jsonb, options jsonb,
      created_on timestamptz NOT NULL, updated_on timestamptz NOT NULL,
      paused_at timestamptz NOT NULL DEFAULT now())`);
  }
  async function listTasks(taskId?:string,conn=db):Promise<Task[]>{
    const {rows}=await conn.executeSql(`SELECT key AS task_id,cron,timezone,data,options,
      created_on AS "createdOn",updated_on AS "updatedOn",false AS paused,NULL::timestamptz AS "pausedAt"
      FROM pgboss.schedule WHERE name=$1 AND ($2::text IS NULL OR key=$2)
      UNION ALL SELECT task_id,cron,timezone,data,options,created_on,updated_on,true,paused_at
      FROM tasks_admin.paused_tasks WHERE ($2::text IS NULL OR task_id=$2)
      ORDER BY task_id`,[taskQueue,taskId??null]);
    return rows;
  }
  async function getTask(taskId:string,conn=db){
    const rows=await listTasks(taskId,conn);
    if(rows.length>1)throw new QueueError('Conflicting Task state');
    return rows[0]??null;
  }
  async function mutate<T>(taskId:string,fn:(conn:Db,current:Task|null)=>Promise<T>){
    if(!db.beginTransaction)throw new QueueError('Transactional schedule control unavailable');
    const tx=await db.beginTransaction();
    try{
      // Lock metadata first, then serialize all mutations for the same Task.
      await lockLlmMetadata(tx.db);
      await tx.db.executeSql('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[taskQueue,taskId]);
      const result=await fn(tx.db,await getTask(taskId,tx.db));
      await tx.commit();
      return result;
    }catch(error){await tx.rollback();throw error;}
  }
  async function upsertTask(taskId:string,cron:string,data:object,options:ScheduleOptions,validate?:(conn:Db,current:Task|null)=>Promise<void>){
    return mutate(taskId,async(conn,current)=>{
      if(validate)await validate(conn,current);
      // Let pg-boss validate the cron and options, including while paused.
      const candidate={...data} as Record<string,unknown>;
      const prior=current?.data as Record<string,unknown>|undefined;
      for(const key of ['title','description']){
        if(candidate[key]===null)delete candidate[key];
        else if(candidate[key]===undefined&&typeof prior?.[key]==='string')candidate[key]=prior[key];
      }
      await boss.schedule(taskQueue,cron,candidate,{...options,key:taskId,db:conn});
      if(current?.paused){
        await conn.executeSql(`UPDATE tasks_admin.paused_tasks p SET
          cron=s.cron,timezone=s.timezone,data=s.data,options=s.options,updated_on=s.updated_on
          FROM pgboss.schedule s WHERE s.name=$1 AND s.key=$2 AND p.task_id=s.key`,[taskQueue,taskId]);
        await boss.unschedule(taskQueue,taskId,{db:conn});
      }
      return getTask(taskId,conn);
    });
  }
  async function assignProfile(taskId:string,id:string|null,validate:(conn:Db,candidate:object,prior:unknown)=>Promise<void>){
    return mutate(taskId,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown Task');
      const data={...current.data} as Record<string,unknown>;
      delete data.llm_profile;
      if(id===null)delete data.llm_profile_id;else data.llm_profile_id=id;
      await validate(conn,data,current.data);
      if(current.paused)await conn.executeSql('UPDATE tasks_admin.paused_tasks SET data=$2::jsonb,updated_on=now() WHERE task_id=$1',[taskId,JSON.stringify(data)]);
      else await conn.executeSql('UPDATE pgboss.schedule SET data=$3::jsonb WHERE name=$1 AND key=$2',[taskQueue,taskId,JSON.stringify(data)]);
      return getTask(taskId,conn);
    });
  }
  async function updateTaskText(taskId:string,text:{title:string|null;description:string|null}){
    return mutate(taskId,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown Task');
      const data={...current.data} as Record<string,unknown>;
      for(const key of ['title','description'] as const){
        if(text[key]===null)delete data[key];else data[key]=text[key];
      }
      if(current.paused)await conn.executeSql('UPDATE tasks_admin.paused_tasks SET data=$2::jsonb,updated_on=now() WHERE task_id=$1',[taskId,JSON.stringify(data)]);
      else await conn.executeSql('UPDATE pgboss.schedule SET data=$3::jsonb,updated_on=now() WHERE name=$1 AND key=$2',[taskQueue,taskId,JSON.stringify(data)]);
      return getTask(taskId,conn);
    });
  }
  async function setTaskPaused(taskId:string,paused:boolean){
    return mutate(taskId,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown Task');
      if(current.paused===paused)return current;
      if(paused){
        // Atomically remove the live schedule and preserve its definition.
        await conn.executeSql(`WITH moved AS (
          DELETE FROM pgboss.schedule WHERE name=$1 AND key=$2
          RETURNING key,cron,timezone,data,options,created_on,updated_on
        ) INSERT INTO tasks_admin.paused_tasks (task_id,cron,timezone,data,options,created_on,updated_on)
          SELECT * FROM moved`,[taskQueue,taskId]);
      }else{
        // A new scheduler cursor starts now. Preserve the Task creation date,
        // not an old cursor or last scheduled Job pointer.
        await boss.schedule(taskQueue,current.cron,current.data,{...current.options,key:taskId,tz:current.timezone,db:conn});
        await conn.executeSql(`UPDATE pgboss.schedule s SET created_on=p.created_on
          FROM tasks_admin.paused_tasks p WHERE s.name=$1 AND s.key=$2 AND p.task_id=s.key`,[taskQueue,taskId]);
        await conn.executeSql('DELETE FROM tasks_admin.paused_tasks WHERE task_id=$1',[taskId]);
      }
      return getTask(taskId,conn);
    });
  }
  async function deleteTask(taskId:string){
    return mutate(taskId,async(conn)=>{
      await boss.unschedule(taskQueue,taskId,{db:conn});
      await conn.executeSql('DELETE FROM tasks_admin.paused_tasks WHERE task_id=$1',[taskId]);
      return {removed:true};
    });
  }
  async function runTask(taskId:string){
    return mutate(taskId,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown Task');
      const {key:_key,tz:_tz,missed:_missed,precision:_precision,...options}=current.options??{};
      const id=await boss.send(taskQueue,{...current.data,task_id:taskId},{...options,db:conn});
      if(!id)throw new QueueError('Job not enqueued');
      return {job_id:id};
    });
  }
  return {init,listTasks,getTask,upsertTask,assignProfile,updateTaskText,setTaskPaused,deleteTask,runTask};
}
