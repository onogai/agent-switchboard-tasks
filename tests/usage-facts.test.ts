import {test} from 'node:test';
import assert from 'node:assert/strict';
import {expectedSteps,completeExecutionSet} from '../src/usage/usage-facts.js';
import type {ExecutionOwner} from '../src/usage/usage-normalize.js';
const agent={call:'switchboard.agent',has_set:false,object:true};
const set={call:null,has_set:true,object:true};
const d=[{first:agent},{middle:set},{last:agent}];
const result=[{name:'first',status:'completed'},{name:'middle',status:'completed'},{name:'last',status:'skipped'}];
test('original definition and result yield exact agent step indexes',()=>{
  assert.deepEqual(expectedSteps(d,result,'completed',0),[0]);
  assert.deepEqual(expectedSteps(d,result.map(x=>({...x,status:'skipped'})),'completed',0),[]);
  assert.equal(expectedSteps(d,result,'completed',1),null);
  assert.equal(expectedSteps(d,result,'failed',0),null);
  assert.equal(expectedSteps(d,[result[0],result[0],result[2]],'completed',0),null);
  assert.equal(expectedSteps([{a:{...set,call:'switchboard.agent'}}],null,'failed',1),null);
  assert.deepEqual(expectedSteps([{a:set}],null,'failed',2),[]);
});
const owner:ExecutionOwner&{status:string}={job_id:'j',attempt:0,step_index:0,worker_id:'w',provider:'openai',account_id:'a',session_id:'s',status:'succeeded'};
test('coverage checks exact set, attempts, duplicates and failed launches',()=>{
  assert(completeExecutionSet({expected_steps:[0]},[owner]));
  assert(!completeExecutionSet({expected_steps:[1]},[owner]));
  assert(!completeExecutionSet({expected_steps:[0]},[{...owner,attempt:1}]));
  assert(!completeExecutionSet({expected_steps:[0,1]},[owner,{...owner,worker_id:'other'}]));
  assert(!completeExecutionSet({expected_steps:[0]},[{...owner,status:'failed'}]));
  assert(completeExecutionSet({expected_steps:[]},[]));
  assert(!completeExecutionSet({expected_steps:[]},[owner]));
  assert(!completeExecutionSet({expected_steps:null},[]));
});
