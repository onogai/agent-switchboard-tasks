import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {queueGate,executorGate,enable,disable,enabled} from '../runtime-gate.js';
test('Executor activation is independent from queue and fail-closed',()=>{
  assert.equal(new Set([queueGate,runnerGate,executorGate]).size,3);
  assert.match(executorGate,/^\/tmp\//);
  const dir=mkdtempSync(join(tmpdir(),'tasks-gate-test-'));
  try{
    const q=join(dir,'queue'),e=join(dir,'executor');
    enable(q);enable(e);
    assert.equal(statSync(e).mode&0o777,0o600);
    disable(e);disable(e);
    assert(enabled(q)&&!enabled(e));
    enable(e);assert(enabled(e));
    disable(e);assert(!enabled(e));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
