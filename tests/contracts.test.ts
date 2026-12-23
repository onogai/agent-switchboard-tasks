import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseQueueResponse} from '../src/common/contracts.js';
const id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
test('Worker REST boundary contracts reject malformed untrusted data',()=>{
  assert.throws(()=>parseQueueResponse('claim_job','{"job":{"id":"invalid"}}'));
  assert.deepEqual(parseQueueResponse('claim_job','{"job":null}'),{job:null});
});
test('valid payloads and attempt/result metadata retain wire fields',()=>{
  const job={id,retry_count:1,data:{definition:{document:{},do:[]},input:{nested:true}},priority:0,heartbeat_seconds:null,started_on:'2026-11-29T00:00:00Z',expire_in_seconds:90};
  assert.deepEqual(parseQueueResponse('claim_job',JSON.stringify({job})),{job});
});
