import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cachedReadiness} from '../codex-runner.js';

test('readiness caches positive and negative outcomes and rechecks on expiry',async()=>{
  let now=1000,calls=0;
  let result:{ready:boolean,reason?:string}={ready:false,reason:'codex_login_unavailable'};
  const ready=cachedReadiness(async()=>{calls++;return result;},()=>now);
  assert.deepEqual(await ready(),result);
  result={ready:false,reason:'switchboard_mcp_oauth_unavailable'};
  now+=59999;
  assert.equal((await ready()).reason,'codex_login_unavailable');
  assert.equal(calls,1);
  now++;
  assert.equal((await ready()).reason,'switchboard_mcp_oauth_unavailable');
  assert.equal(calls,2);
  result={ready:true};
  now+=60000;
  assert.equal((await ready()).ready,true);
  assert.equal(calls,3);
  result={ready:false,reason:'codex_login_unavailable'};
  now+=299999;
  assert.equal((await ready()).ready,true);
  assert.equal(calls,3);
  now++;
  assert.equal((await ready()).ready,false);
  assert.equal(calls,4);
});
