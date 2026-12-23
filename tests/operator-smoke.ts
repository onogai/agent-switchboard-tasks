import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PgBoss} from 'pg-boss';
import {databaseConfig} from '../src/common/db-config.js';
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
  if(process.argv[2]==='fence'){
    // Worker is stopped by the suite; only this fixture claims jobs.
    const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'fence-test',version:'1.0.0'},do:[{fixture:{set:{ok:true}}}]};
    const {job_id:id}=await call('create_job',{definition,retry_limit:1});
    const claim=async()=>{
      for(let i=0;i<60;i++){
        const r=await raw('/executor/claim',executor,{});assert.equal(r.status,200);
        const {job}=await r.json();if(job){assert.equal(job.id,id);return {id,retry_count:job.retry_count};}
        await sleep(500);
      }
      throw Error('Fixture retry was not claimable');
    };
    const first=await claim();assert.equal(first.retry_count,0);
    assert.equal((await raw('/executor/fail',executor,{...first,error:'fixture retry'})).status,200);
    const second=await claim();assert.equal(second.retry_count,1);
    for(const [route,body] of [['heartbeat',first],['complete',{...first,result:{stale:true}}],['fail',{...first,error:'stale'}]] as const)
      assert.equal((await raw('/executor/'+route,executor,body)).status,409);
    assert.equal((await raw('/executor/complete',executor,{...second,result:{fixture:true}})).status,200);
    const {job}=await call('get_job',{job_id:id});assert.equal(job.state,'completed');assert.deepEqual(job.output,{fixture:true});
    console.log('PASS real queue rejects stale attempt heartbeat and settlement');
  }else if(process.argv[2]==='seed'){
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
    const connectionFields={name:'Smoke Codex',runtime:'codex-cli',auth_type:'chatgpt-oauth'};
    for(const credential of [mcp,executor])assert.equal((await raw('/internal/ui/api/connections/create',credential,connectionFields)).status,401);
    const connection=(await api('connections/create',connectionFields)).connection;
    assert.equal(connection.status,'unconfigured');
    assert.equal((await raw('/internal/ui/api/connections/create',admin,{...connectionFields,runtime:'ollama'})).status,400);
    assert.equal((await raw('/internal/ui/api/connections/create',admin,{...connectionFields,name:'smoke codex'})).status,409);
    assert.equal((await call('list_connections')).connections.some((c:{id:string})=>c.id===connection.id),true);
    const profileArgs={name:'Smoke analysis',description:'Analysis tasks',connection_id:connection.id,model:'fixture-analysis',reasoning_effort:'low'};
    const p=(await call('create_llm_profile',profileArgs)).profile;
    const p2=(await api('llm-profiles/create',{...profileArgs,name:'Smoke review',reasoning_effort:'high'})).profile;
    assert.equal((await call('list_llm_profiles',{query:'analysis',limit:1})).profiles[0].id,p.id);
    assert.equal((await call('update_llm_profile',{id:p.id,name:'Smoke renamed'})).profile.id,p.id);
    assert.equal((await call('set_default_llm_profile',{id:p.id})).profile.is_default,true);
    assert.equal((await raw('/internal/ui/api/llm-profiles/archive',admin,{id:p.id})).status,409);
    await api('llm-profiles/default',{id:p2.id});
    assert.equal((await call('archive_llm_profile',{id:p.id})).profile.lifecycle,'archived');
    assert.equal((await call('list_llm_profiles',{query:'Smoke renamed'})).profiles.length,0);
    assert.equal((await call('get_llm_profile',{id:p.id})).profile.lifecycle,'archived');
    assert.equal((await raw('/internal/ui/api/llm-profiles/update',admin,{id:p.id,model:'other'})).status,409);
    assert.equal((await raw('/internal/ui/api/llm-profiles/default',admin,{id:p.id})).status,409);
    assert.equal((await raw('/executor/llm/resolve',mcp,{})).status,401);
    const resolve=async(body:object)=>{const r=await raw('/executor/llm/resolve',executor,body);assert.equal(r.status,200);return r.json();};
    assert.equal((await resolve({})).profile_id,p2.id);
    assert.equal((await resolve({job_profile_id:p.id})).selection_source,'job');
    const chosen=await resolve({step_profile_id:p.id,job_profile_id:p2.id});
    assert.equal(chosen.profile_id,p.id);assert.equal(chosen.model,'fixture-analysis');assert.equal(chosen.selection_source,'step');
    assert.equal((await raw('/executor/llm/resolve',executor,{extra:true})).status,400);
    const focused=await api('task/llm-profile',{task_id,llm_profile_id:p2.id});
    assert.equal(focused.task.paused,true);
    assert.deepEqual(focused.task.data.definition,definition);
    assert.equal((await call('get_task',identity)).task.config.llm_profile_id,p2.id);
    assert.equal((await raw('/internal/ui/api/task/llm-profile',admin,{task_id})).status,400);
    assert.equal((await raw('/internal/ui/api/task/llm-profile',admin,{task_id,llm_profile_id:p.id})).status,409);
    await api('task/llm-profile',{task_id,llm_profile_id:null});
    assert.equal((await call('get_task',identity)).task.config.llm_profile_id,undefined);
    const inventory=await api('llm-inventory?limit=100');assert(inventory.items.some((x:any)=>x.kind==='schedule'&&x.id===task_id));
    assert.equal((await call('validate_definition',{definition,llm_profile_id:p.id})).reference_validation.valid,false);
    assert.equal((await call('validate_definition',{definition,llm_profile_id:p2.id})).reference_validation.valid,true);
    console.log('PASS operator auth, LLM metadata lifecycle and resolution, panel assets, pause and paused upsert');
  }else if(process.argv[2]==='verify'){
    const saved=(await get()).task;assert(saved.paused);assert.equal(saved.data.input.fixture,'edited');
    const resumed=(await action('resume')).task;assert(!resumed.paused);assert.equal(resumed.options.missed,'once');assert.deepEqual(resumed.data,saved.data);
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
      await boss.cancel('tasks3',manual.job_id);await boss.cancel('tasks3',second.job_id);await action('delete');
    }
    assert.equal((await get()).task,null);
    console.log('PASS persistent pause, manual jobs, latest job, pagination and usage');
  }else throw Error('Expected seed, verify or fence');
}finally{await c.close();await boss.stop();}
