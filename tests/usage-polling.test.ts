import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectUsage} from '../usage-collector.js';

test('collector preserves raw snapshots, batches, retries and stops on provider error',async t=>{
  const home=await mkdtemp(join(tmpdir(),'collector-'));
  const keys=['MULTI_STEP_WORKER_URL','MULTI_STEP_WORKER_TOKEN_FILE','USAGE_WORKER_ID'] as const;
  const previous=keys.map(k=>process.env[k]);
  t.after(async()=>{keys.forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i];});await rm(home,{recursive:true,force:true});});
  await writeFile(join(home,'auth.json'),JSON.stringify({tokens:{account_id:'account',access_token:'provider-secret'}}));
  await writeFile(join(home,'worker-token'),'backend-secret');
  process.env.MULTI_STEP_WORKER_URL='http://backend/multi-step-worker';
  process.env.MULTI_STEP_WORKER_TOKEN_FILE=join(home,'worker-token');
  process.env.USAGE_WORKER_ID='worker-a';
  const threads=Array.from({length:41},(_,i)=>({thread_id:'thread-'+i,created_at:'2026-12-01T00:00:00Z'}));
  const observations:any[]=[],batches:number[]=[];
  let status=200,rejectOnce=false,version=0;
  t.mock.method(globalThis,'fetch',async(input:unknown,init:RequestInit)=>{
    const url=String(input),headers=new Headers(init.headers);
    if(url.startsWith('http://backend/')){
      assert.equal(headers.get('Authorization'),'Bearer backend-secret');
      const body=JSON.parse(String(init.body));
      assert.equal(body.worker_id,'worker-a');assert.equal(body.account_id,'account');
      assert(!String(init.body).includes('provider-secret'));
      if(url.endsWith('/sessions'))return Response.json({threads});
      observations.push(body);
      if(rejectOnce){rejectOnce=false;return Response.json({}, {status:503});}
      return Response.json({accepted:true});
    }
    assert(url.startsWith('https://chatgpt.com/backend-api/wham/'));
    assert.equal(headers.get('Authorization'),'Bearer provider-secret');
    assert.equal(headers.get('ChatGPT-Account-Id'),'account');
    assert.equal(init.redirect,'error');
    if(url.endsWith('query_v2')){
      const body=JSON.parse(String(init.body));batches.push(body.threads.length);
      assert.deepEqual(body.threads[0].descendant_thread_ids,[]);
    }
    return Response.json({data_status:version?'available':'unavailable',version},{status});
  });
  const signal=new AbortController().signal;
  await collectUsage('multistep',home,'threads',signal);
  assert.deepEqual(batches,[20,20,1]);
  assert.equal(observations[0].response.data_status,'unavailable');
  version=1;rejectOnce=true;
  await collectUsage('multistep',home,'account',signal);
  assert.equal(observations[3].observation_id,observations[4].observation_id);
  assert.equal(observations[4].response.version,1);
  await collectUsage('multistep',home,'history',signal);
  assert.deepEqual(observations[5].request,{days:7});
  status=429;batches.length=0;
  await collectUsage('multistep',home,'threads',signal);
  assert.deepEqual(batches,[20]);assert.equal(observations.at(-1).http_status,429);
  const abort=new AbortController();abort.abort();
  await assert.rejects(()=>collectUsage('multistep',home,'account',abort.signal));
});
