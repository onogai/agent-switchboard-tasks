import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateDefinition} from '../src/tasks/definition.js';
import {executeDefinition} from '../src/execution/execution.js';

test('reference bindings preserve context and restore HTML before delivery',async()=>{
  const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'refs-test',version:'1.0.0'},do:[
    {compact:{call:'switchboard.compact_with_refs',with:{data:'${ . }'},export:{as:'${ {prepared:.} }'}}},
    {restore:{call:'switchboard.restore_from_refs',with:{data:{html:'<a href="[[URL:0]]">Source</a>'},refs:'${ $context.prepared.refs }',escape:'html'}}}
  ]};
  assert.doesNotThrow(()=>validateDefinition(definition));
  const result=await executeDefinition(definition,{url:'https://example.com/?a=1&b=2'},async()=>{throw Error('Unexpected MCP call');},new AbortController().signal,Infinity,async()=>{throw Error('Unexpected agent call');},'619bf5cf68d14785b1052550ab37e4f7');
  assert.deepEqual(result.result,{html:'<a href="https://example.com/?a=1&amp;b=2">Source</a>'});
});

test('invalid reference bindings fail validation',()=>{
  const document={dsl:'1.0.3',namespace:'switchboard',name:'refs-test',version:'1.0.0'};
  for(const step of [
    {call:'switchboard.compact_with_refs',with:{types:['url']}},
    {call:'switchboard.compact_with_refs',with:{data:null,types:['uuid']}},
    {call:'switchboard.restore_from_refs',with:{data:null,refs:{},escape:'xml'}},
    {call:'switchboard.restore_from_refs',with:{data:null}}
  ])assert.throws(()=>validateDefinition({document,do:[{invalid:step}]}));
});
test('unknown reference prevents subsequent delivery',async()=>{
  const definition={document:{dsl:'1.0.3',namespace:'switchboard',name:'refs-test',version:'1.0.0'},do:[
    {restore:{call:'switchboard.restore_from_refs',with:{data:'[[URL:42]]',refs:{}}}},
    {deliver:{call:'switchboard.mcp',with:{name:'telegram_send',arguments:{text:'${ . }'}}}}
  ]};
  let calls=0;
  await assert.rejects(executeDefinition(definition,{},async()=>{calls++;return {};},new AbortController().signal),{message:'Step 0: Unknown reference: [[URL:42]]'});
  assert.equal(calls,0);
});
