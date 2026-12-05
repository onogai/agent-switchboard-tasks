import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PgBoss} from 'pg-boss';
import {databaseConfig} from '../db-config.js';
const secret=(name:string)=>readFileSync(process.env[name]!,'utf8').trim();
const admin=secret('ADMIN_TOKEN_FILE'),mcp=secret('MCP_TOKEN_FILE'),executor=secret('EXECUTOR_TOKEN_FILE');
const root='http://127.0.0.1:8776';
const raw=(path:string,token?:string,body?:object)=>fetch(root+path,{headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
async function api(path:string,body?:object){
  const r=await raw('/internal/ui/api/'+path,admin,body);
  const v=await r.json();assert.equal(r.status,200,JSON.stringify(v));return v;
}
const c=new Client({name:'operator-smoke',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL(root+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+mcp}}}));
async function call(name:string,args:Record<string,unknown>={}){
  const r=await c.callTool({name,arguments:args});assert(!r.isError,JSON.stringify(r.content));
  return JSON.parse((r.content as {type:string;text:string}[])[0].text);
}
const task_id='operator-smoke',identity={task_id},action=(action:string)=>api('task/action',{...identity,action});
const get=()=>api('task?'+new URLSearchParams(identity));
const jobs=()=>api('jobs?'+new URLSearchParams(identity));
const boss=new PgBoss({...databaseConfig(),schedule:false,supervise:false,migrate:false});
await boss.start();
try{
  if(process.argv[2]==='seed'){
    for(const token of [undefined,mcp,executor])assert.equal((await raw('/internal/ui/api/tasks',token)).status,401);
    assert.equal((await raw('/executor/claim',admin,{})).status,401);
    assert.equal((await raw('/mcp',admin,{})).status,401);
    for(const path of ['/internal/ui/','/internal/ui/app.js','/internal/ui/style.css']){
      const r=await raw(path,admin);assert.equal(r.status,200);assert(!(await r.text()).includes(admin));
    }
    assert.equal((await raw('/internal/ui/api/task/action',admin,{task_id,action:'other'})).status,400);
    assert.equal((await raw('/internal/ui/api/task/action',admin,{task_id,action:'pause'})).status,409);
    const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'operator-test',version:'1.0.0'},do:[{fixture:{set:{ok:true}}}]};
    const args={task_id,cron:'0 0 1 1 *',timezone:'UTC',definition,input:{fixture:true},priority:7,retry_limit:0,missed:'once'};
    await call('upsert_task',args);
    assert.equal((await action('pause')).task.paused,true);
    await call('set_task_paused',{task_id,paused:true});
    await call('upsert_task',{...args,input:{fixture:'edited'},priority:8});
    assert.equal((await call('get_task',identity)).task.paused,true);
    assert.equal(await boss.getSchedule('tasks3',task_id),null);
    const data=await api('tasks');assert.equal(data.claim_block_reason,'Operator pause');
    assert.equal(data.tasks.find((t:{task_id:string})=>t.task_id===task_id).next,null);
    const activeId=task_id+'-active';
    const active=(await call('upsert_task',{...args,task_id:activeId,input:{fixture:'active'}})).task;
    const schedule=await boss.getSchedule('tasks3',activeId);
    assert(schedule);assert.deepEqual(schedule.data,active.data);
    const preMigration=await call('run_task',identity);
    assert.equal((await boss.getJobById('tasks3',preMigration.job_id))?.state,'created');
    console.log('PASS operator auth, panel assets, pause and paused upsert');
  }else if(process.argv[2]==='verify'){
    const saved=(await get()).task;assert(saved.paused);assert.equal(saved.data.input.fixture,'edited');
    const activeId=task_id+'-active';
    const active=(await call('get_task',{task_id:activeId})).task;
    assert(!active.paused);assert.equal(active.data.input.fixture,'active');
    assert.equal(active.options.priority,7);
    const activeSchedule=await boss.getSchedule('tasks3',activeId);
    assert(activeSchedule);assert.deepEqual(active.data,activeSchedule.data);
    assert.deepEqual(active.options,activeSchedule.options);
    assert.equal(active.createdOn,activeSchedule.createdOn.toISOString());
    assert.equal(active.updatedOn,activeSchedule.updatedOn.toISOString());
    assert.equal(await boss.getSchedule('tasks3',task_id),null);
    const {rows:[state]}=await boss.getDb().executeSql(
      "SELECT to_regclass('tasks_admin.paused_tasks') IS NULL AS migrated, count(*)::int AS count FROM tasks_admin.tasks WHERE task_id IN ($1,$2)",[task_id,activeId]);
    assert(state.migrated);assert.equal(state.count,2);
    assert.equal(saved.createdOn,'2026-01-01T00:00:00.000Z');
    assert.equal(saved.updatedOn,'2026-01-02T00:00:00.000Z');
    assert.equal(saved.pausedAt,'2026-01-03T00:00:00.000Z');
    const before=(await jobs()).jobs;
    assert.equal(before.length,1);assert.equal(before[0].state,'created');
    assert.equal((await api('job?job_id='+before[0].job_id)).job.data.task_id,task_id);
    const resumed=(await action('resume')).task;assert(!resumed.paused);assert.equal(resumed.options.missed,'once');assert.deepEqual(resumed.data,saved.data);assert.equal(resumed.createdOn,saved.createdOn);
    await call('set_task_paused',{task_id,paused:true});
    const manual=await action('run'),second=await call('run_task',identity);
    try{
      const j=(await api('job?'+new URLSearchParams({job_id:manual.job_id}))).job;
      assert.equal(j.state,'created');assert.equal(j.priority,8);assert.equal(j.data.task_id,task_id);
      assert.equal(j.data.input.fixture,'edited');
      assert((await jobs()).jobs.some((x:{job_id:string})=>x.job_id===manual.job_id));
      const page=await api('jobs?task_id='+task_id+'&limit=1&state=created');
      assert.equal(page.jobs.length,1);assert.equal(page.next_offset,1);
      const next=await api('jobs?task_id='+task_id+'&limit=1&state=created&offset=1');
      assert.notEqual(page.jobs[0].job_id,next.jobs[0].job_id);
      assert.equal((await api('tasks')).tasks.find((t:{task_id:string})=>t.task_id===task_id).last.job_id,page.jobs[0].job_id);
      const usage=await api('usage?days=7&timezone=Europe%2FMadrid');
      const fixture=usage.groups.find((x:{dimension:string,task_id:string})=>x.dimension==='task'&&x.task_id==='fixture-task');
      assert(fixture);assert.equal(fixture.executions,2);assert.equal(fixture.jobs,1);assert.equal(Number(fixture.input_tokens),246);assert.equal(fixture.cached_input_tokens,null);assert.equal(fixture.cached_samples,0);
      assert.equal((await raw('/internal/ui/api/usage?timezone=not-a-zone',admin)).status,409);
      assert.equal((await get()).task.paused,true);
    }finally{
      await boss.cancel('tasks3',manual.job_id);await boss.cancel('tasks3',second.job_id);await boss.cancel('tasks3',before[0].job_id);await action('delete');await call('delete_task',{task_id:activeId});
    }
    assert.equal((await get()).task,null);
    console.log('PASS persistent pause, manual jobs, latest job, pagination and usage');
  }else throw Error('Expected seed or verify');
}finally{await c.close();await boss.stop();}
