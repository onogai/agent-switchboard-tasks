import type {PgBoss,ScheduleOptions} from 'pg-boss';
import {QueueError} from './db-config.js';

export const taskQueue='tasks3'; // persisted pg-boss identity
type Db=ReturnType<PgBoss['getDb']>;
type Task={
  task_id:string;cron:string;timezone:string;data:object|null;options:ScheduleOptions|null;
  createdOn:Date;updatedOn:Date;paused:boolean;pausedAt:Date|null;
};
export function taskControl(boss:PgBoss){
  const db=boss.getDb();
  async function transaction<T>(fn:(conn:Db)=>Promise<T>){
    if(!db.beginTransaction)throw new QueueError('Transactional Task control unavailable');
    const tx=await db.beginTransaction();
    try{
      const result=await fn(tx.db);
      await tx.commit();
      return result;
    }catch(error){await tx.rollback();throw error;}
  }
  async function init(){
    await transaction(async conn=>{
      // Single transactional migration. Active schedules keep their existing
      // pg-boss cursors and Jobs; only the authoritative Task records move.
      await conn.executeSql("SELECT pg_advisory_xact_lock(hashtext('tasks_admin'),hashtext('tasks'))");
      await conn.executeSql('CREATE SCHEMA IF NOT EXISTS tasks_admin');
      const {rows:[state]}=await conn.executeSql(
        "SELECT to_regclass('tasks_admin.tasks') IS NOT NULL AS current, to_regclass('tasks_admin.paused_tasks') IS NOT NULL AS legacy");
      if(state.current){
        if(state.legacy)throw new QueueError('Conflicting Task storage');
        return;
      }
      await conn.executeSql(`CREATE TABLE tasks_admin.tasks (
        task_id text PRIMARY KEY, cron text NOT NULL, timezone text, data jsonb, options jsonb,
        created_on timestamptz NOT NULL DEFAULT now(), updated_on timestamptz NOT NULL DEFAULT now(),
        paused_at timestamptz)`);
      await conn.executeSql(`INSERT INTO tasks_admin.tasks
        (task_id,cron,timezone,data,options,created_on,updated_on)
        SELECT key,cron,timezone,data,options,created_on,updated_on
        FROM pgboss.schedule WHERE name=$1`,[taskQueue]);
      if(state.legacy){
        // A duplicate Task identity aborts the transaction rather than losing either definition.
        await conn.executeSql(`INSERT INTO tasks_admin.tasks
          (task_id,cron,timezone,data,options,created_on,updated_on,paused_at)
          SELECT task_id,cron,timezone,data,options,created_on,updated_on,paused_at
          FROM tasks_admin.paused_tasks`);
        await conn.executeSql('DROP TABLE tasks_admin.paused_tasks');
      }
    });
  }
  async function listTasks(taskId?:string,conn=db):Promise<Task[]>{
    const {rows}=await conn.executeSql(`SELECT task_id,cron,timezone,data,options,
      created_on AS "createdOn",updated_on AS "updatedOn",paused_at IS NOT NULL AS paused,
      paused_at AS "pausedAt"
      FROM tasks_admin.tasks WHERE ($1::text IS NULL OR task_id=$1) ORDER BY task_id`,[taskId??null]);
    return rows;
  }
  async function getTask(taskId:string,conn=db){
    return (await listTasks(taskId,conn))[0]??null;
  }
  async function mutate<T>(taskId:string,fn:(conn:Db,current:Task|null)=>Promise<T>){
    return transaction(async conn=>{
      // Serialize all mutations for the same Task, whether called from UI or MCP.
      await conn.executeSql('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[taskQueue,taskId]);
      return fn(conn,await getTask(taskId,conn));
    });
  }
  async function upsertTask(taskId:string,cron:string,data:object,options:ScheduleOptions){
    return mutate(taskId,async(conn,current)=>{
      const {db:_db,...stored}=options;
      const timezone=stored.tz||'UTC';
      // Use the native schedule validator for all existing send options,
      // including paused edits. A paused projection never becomes visible
      // outside this transaction.
      await boss.schedule(taskQueue,cron,data,{...stored,key:taskId,db:conn});
      if(current?.paused)await boss.unschedule(taskQueue,taskId,{db:conn});
      await conn.executeSql(`INSERT INTO tasks_admin.tasks (task_id,cron,timezone,data,options)
        VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
        ON CONFLICT (task_id) DO UPDATE SET cron=EXCLUDED.cron,timezone=EXCLUDED.timezone,
        data=EXCLUDED.data,options=EXCLUDED.options,updated_on=now()`,
        [taskId,cron,timezone,JSON.stringify(data),JSON.stringify({...stored,key:taskId})]);
      return getTask(taskId,conn);
    });
  }
  async function setTaskPaused(taskId:string,paused:boolean){
    return mutate(taskId,async(conn,current)=>{
      if(!current)throw new QueueError('Unknown Task');
      if(current.paused===paused)return current;
      if(paused){
        await boss.unschedule(taskQueue,taskId,{db:conn});
        await conn.executeSql('UPDATE tasks_admin.tasks SET paused_at=now() WHERE task_id=$1',[taskId]);
      }else{
        // Recreate only the scheduling projection; Task creation time is independent.
        await boss.schedule(taskQueue,current.cron,current.data??undefined,
          {...current.options,key:taskId,tz:current.timezone,db:conn});
        await conn.executeSql('UPDATE tasks_admin.tasks SET paused_at=NULL,updated_on=now() WHERE task_id=$1',[taskId]);
      }
      return getTask(taskId,conn);
    });
  }
  async function deleteTask(taskId:string){
    return mutate(taskId,async(conn)=>{
      await boss.unschedule(taskQueue,taskId,{db:conn});
      await conn.executeSql('DELETE FROM tasks_admin.tasks WHERE task_id=$1',[taskId]);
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
  return {init,listTasks,getTask,upsertTask,setTaskPaused,deleteTask,runTask};
}
