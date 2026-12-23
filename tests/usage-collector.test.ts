import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sessionCreatedAt,credentials} from '../src/usage/usage-client.js';
import {usageStorage,executionShape,observationShape} from '../src/usage/usage-storage.js';
import {z} from 'zod';
test('read original session timestamp and local account',async()=>{
  const home=await mkdtemp(join(tmpdir(),'usage-test-'));
  try{
    const id='12345678-1234-1234-1234-123456789abc';
    const dir=join(home,'sessions','2026','12','04');
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'rollout-'+id+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id,timestamp:'2026-12-04T00:00:00Z'}})+'\ninvalid later event');
    await writeFile(join(home,'auth.json'),JSON.stringify({tokens:{account_id:'account',access_token:'test'}}));
    assert.equal(await sessionCreatedAt(home,id),'2026-12-04T00:00:00.000Z');
    assert.equal(await sessionCreatedAt(home,'missing'),null);
    assert.equal((await credentials(home))?.account_id,'account');
  }finally{await rm(home,{recursive:true,force:true});}
});
test('storage uses worker scope and idempotent inserts',async()=>{
  const calls:{sql:string;values:unknown[]}[]=[];
  const storage=usageStorage({async executeSql(sql,values=[]){calls.push({sql,values});return {rows:[]};}});
  const scope={worker_id:'worker',provider:'openai' as const,account_id:'account'};
  const now='2026-12-04T00:00:00Z';
  const execution=z.object(executionShape).parse({...scope,execution_id:'job/0',job_id:'12345678-1234-1234-1234-123456789abc',task_id:null,attempt:0,step_index:null,step_name:null,session_id:null,session_created_at:null,started_at:now,finished_at:now,model:null,reasoning_effort:null,usage:{},status:'failed'});
  await storage.recordAgentExecution(execution);
  assert.match(calls[0].sql,/ON CONFLICT DO NOTHING/);
  const observation=z.object(observationShape).parse({...scope,observation_id:'12345678-1234-1234-1234-123456789abc',endpoint:'threads',request:{},fetched_at:now,http_status:200,response:{data_status:'unavailable'}});
  await storage.recordProviderObservation(observation);
  assert.match(calls[1].sql,/ON CONFLICT DO NOTHING/);
  await storage.listSessionsForUsagePolling({...scope,delay_seconds:21600,horizon_seconds:604800});
  assert.deepEqual(calls[2].values,['multistep','worker','openai','account',21600,604800]);
});
