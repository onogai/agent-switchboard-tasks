import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PgBoss} from 'pg-boss';
import {databaseConfig} from '../db-config.js';
const secret=(name:string)=>readFileSync(process.env[name]!,'utf8').trim();
const admin=secret('ADMIN_TOKEN_FILE'),mcp=secret('MCP_TOKEN_FILE'),worker=secret('WORKER_TOKEN_FILE'),multi=secret('MULTI_STEP_WORKER_TOKEN_FILE');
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
const key='operator-smoke',multiKey='operator-multi-smoke';
const identity={queue:'tasks2',key},multiIdentity={queue:'tasks3',key:multiKey};
const action=(who:object,action:string)=>api('task/action',{...who,action});
const get=(who:{queue:string,key:string})=>api('task?'+new URLSearchParams(who));
const jobs=(who:{queue:string,key:string})=>api('jobs?'+new URLSearchParams({queue:who.queue,task_id:who.key}));
const boss=new PgBoss({...databaseConfig(),schedule:false,supervise:false,migrate:false});
await boss.start();
try{
  if(process.argv[2]==='seed'){
    for(const token of [undefined,mcp,worker,multi])assert.equal((await raw('/internal/ui/api/tasks',token)).status,401);
    assert.equal((await raw('/worker/claim',admin,{})).status,401);
    assert.equal((await raw('/multi-step-worker/claim',admin,{})).status,401);
    assert.equal((await raw('/mcp',admin,{})).status,401);
    for(const path of ['/internal/ui/','/internal/ui/app.js','/internal/ui/style.css']){
      const r=await raw(path,admin);assert.equal(r.status,200);assert(!(await r.text()).includes(admin));
    }
    assert.equal((await raw('/internal/ui/api/task/action',admin,{queue:'other',key,action:'pause'})).status,400);
    assert.equal((await raw('/internal/ui/api/task/action',admin,{...identity,action:'pause'})).status,409);
    // Daily schedule, first occurrence at least 30s away and at most 90s away.
    const due=new Date(Math.ceil((Date.now()+30000)/60000)*60000);
    const cron=due.getUTCMinutes()+' '+due.getUTCHours()+' * * *';
    await call('upsert_task',{key,cron,timezone:'UTC',data:{fixture:true,due:due.toISOString()},priority:7,retry_limit:0,missed:'once'});
    assert.equal((await action(identity,'pause')).task.paused,true);
    await Promise.all([action(identity,'pause'),call('pause_task',{key})]);
    assert.equal((await call('get_task',{key})).task.paused,true);
    await call('upsert_task',{key,cron,timezone:'UTC',data:{fixture:'edited',due:due.toISOString()},priority:8,retry_limit:0,missed:'once'});
    assert.equal((await get(identity)).task.paused,true);
    assert.equal(await boss.getSchedule('tasks2',key),null);
    const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'operator-test',version:'1.0.0'},do:[{fixture:{set:{ok:true}}}]};
    await call('upsert_multi_step_task',{key:multiKey,cron:'0 0 1 1 *',definition,input:{fixture:true}});
    await call('pause_multi_step_task',{key:multiKey});
    const listed=(await api('tasks')).tasks;
    for(const k of [key,multiKey]){const task=listed.find((t:{key:string})=>t.key===k);assert(task?.paused);assert.equal(task.next,null);}
    console.log('PASS operator auth, panel assets, pause, idempotency, paused upsert and both task types');
  }else if(process.argv[2]==='verify'){
    const saved=(await get(identity)).task;
    assert(saved.paused);assert.equal(saved.data.fixture,'edited');assert.equal(saved.options.priority,8);
    assert.equal((await get(multiIdentity)).task.paused,true);
    // A real scheduler pass during the pause and another after resume.
    await sleep(Math.max(0,Date.parse(saved.data.due)+3000-Date.now()));
    assert.equal((await jobs(identity)).jobs.length,0);
    const resumed=(await action(identity,'resume')).task;
    assert.equal(resumed.paused,false);assert.equal(resumed.options.missed,'once');assert.deepEqual(resumed.data,saved.data);
    await call('resume_task',{key});
    await sleep(35000);
    assert.equal((await jobs(identity)).jobs.length,0,'resume must not catch up an occurrence during pause');
    await action(identity,'pause');
    const manual=await action(identity,'run'),manualMulti=await call('run_multi_step_task',{key:multiKey});
    try{
      const j=(await api('job?'+new URLSearchParams({queue:'tasks2',id:manual.id}))).job;
      assert.equal(j.state,'created');assert.equal(j.priority,8);assert.equal(j.data.task_id,key);assert.equal(j.data.fixture,'edited');
      assert.equal((await api('job?'+new URLSearchParams({queue:'tasks3',id:manualMulti.id}))).job.data.task_id,multiKey);
      assert((await jobs(identity)).jobs.some((x:{id:string})=>x.id===manual.id));
      assert((await jobs(multiIdentity)).jobs.some((x:{id:string})=>x.id===manualMulti.id));
      const page=await api('jobs?limit=1&state=created');
      assert.equal(page.jobs.length,1);assert.equal(page.next_offset,1);
      const next=await api('jobs?limit=1&state=created&offset=1');
      assert.notEqual(page.jobs[0].id,next.jobs[0].id);
      assert.equal((await get(identity)).task.paused,true);
      assert.equal((await get(multiIdentity)).task.paused,true);
      const usage=await api('usage?days=7&timezone=Europe%2FMadrid');
      const fixture=usage.groups.find((x:{dimension:string,task_id:string})=>x.dimension==='task'&&x.task_id==='fixture-task');
      assert(fixture);assert.equal(fixture.executions,2);assert.equal(fixture.jobs,1);assert.equal(Number(fixture.input_tokens),246);assert.equal(fixture.cached_input_tokens,null);assert.equal(fixture.cached_samples,0);
      assert.equal((await raw('/internal/ui/api/usage?timezone=not-a-zone',admin)).status,409);
      console.log('PASS persistent schedule pause, no catch-up, manual jobs, pagination and usage coverage');
    }finally{
      await boss.cancel('tasks2',manual.id);
      await boss.cancel('tasks3',manualMulti.id);
      await action(identity,'delete');await action(multiIdentity,'delete');
    }
    assert.equal((await get(identity)).task,null);
    assert.equal((await get(multiIdentity)).task,null);
  }else throw Error('Expected seed or verify');
}finally{await c.close();await boss.stop();}
