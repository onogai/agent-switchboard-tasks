import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rangeSpec,isExplicit,bucketIndex} from '../src/usage/usage-range.js';
const from='2026-12-01T10:00:00+01:00',to='2026-12-01T11:00:00+01:00',timezone='Europe/Madrid';
test('explicit periods are offset-aware and auto buckets are bounded',()=>{
  assert.equal(rangeSpec({from,to,timezone}).bucket,'5m');
  assert.equal(rangeSpec({from,to,timezone}).from,'2026-12-01T09:00:00.000Z');
  assert.equal(rangeSpec({from,to:'2026-12-08T10:00:00+01:00',timezone}).bucket,'6h');
  assert.throws(()=>rangeSpec({from,to,timezone,days:7}));
  assert.throws(()=>rangeSpec({from,to,timezone:'Not/AZone'}));
  assert.throws(()=>rangeSpec({from,to:'2026-12-08T10:00:00+01:00',timezone,bucket:'5m'}));
  assert.throws(()=>rangeSpec({from,to:from,timezone}));
  assert(!isExplicit({days:7,timezone}));assert(isExplicit({from,to,timezone}));
});
test('buckets are half open and distinguish DST fold instants',()=>{
  const buckets=[{start:'2026-10-25T00:00:00Z',from:'2026-10-25T00:00:00Z',to:'2026-10-25T01:00:00Z'},{start:'2026-10-25T01:00:00Z',from:'2026-10-25T01:00:00Z',to:'2026-10-25T02:00:00Z'}];
  assert.equal(bucketIndex(buckets,'2026-10-25T02:30:00+02:00'),0);
  assert.equal(bucketIndex(buckets,'2026-10-25T02:30:00+01:00'),1);
  assert.equal(bucketIndex(buckets,'2026-10-25T02:00:00Z'),-1);
});
