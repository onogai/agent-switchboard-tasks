import {test} from 'node:test';
import assert from 'node:assert/strict';
import {compactWithRefs,restoreFromRefs} from '../src/execution/reference-compaction.js';

const url='https://example.com/?a=1&b=2';
test('nested JSON round trip and deduplication',()=>{
  const original={news:[{url,title:'News'},url,null,42,true],other:'text'};
  const snapshot=structuredClone(original);
  const compacted=compactWithRefs(original);
  assert.deepEqual(compacted,{data:{news:[{url:'[[URL:0]]',title:'News'},'[[URL:0]]',null,42,true],other:'text'},refs:{'[[URL:0]]':url}});
  assert.deepEqual(restoreFromRefs(compacted.data,compacted.refs),original);
  assert.deepEqual(original,snapshot);
});
test('embedded references and HTML escaping',()=>{
  const {refs}=compactWithRefs(url);
  assert.equal(restoreFromRefs('<a href="[[URL:0]]">Source</a>',refs,'html'),'<a href="https://example.com/?a=1&amp;b=2">Source</a>');
  assert.equal(restoreFromRefs('[[URL:0]] [[URL:0]]',refs),url+' '+url);
});
test('empty dictionaries and non-URL strings',()=>{
  const data=['prefix '+url,'https://','javascript:alert(1)',false];
  assert.deepEqual(compactWithRefs(data),{data,refs:{}});
  assert.deepEqual(restoreFromRefs(data,{}),data);
});
test('invalid references fail explicitly',()=>{
  assert.throws(()=>compactWithRefs('existing [[URL:0]]'));
  assert.throws(()=>restoreFromRefs('[[URL:1]]',{}));
  assert.throws(()=>restoreFromRefs('[[URL:broken]]',{}));
  assert.throws(()=>restoreFromRefs('text',{'[[URL:0]]':'javascript:alert(1)'}));
  assert.throws(()=>compactWithRefs(url,['uuid']));
});

 test('distinct URLs retain independent references',()=>{
  const data=[url,'https://other.example/path',url];
  const packed=compactWithRefs(data);
  assert.deepEqual(packed.data,['[[URL:0]]','[[URL:1]]','[[URL:0]]']);
  assert.deepEqual(restoreFromRefs(packed.data,packed.refs),data);
});
