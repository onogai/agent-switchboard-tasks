import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {queueGate,runnerGate,executorGate,enable,disable,enabled} from '../runtime-gate.mjs';
test('Executor activation is independent from queue and runner, and fail-closed',()=>{
  assert.equal(new Set([queueGate,runnerGate,executorGate]).size,3);
  assert.match(executorGate,/^\/tmp\//);
  const dir=mkdtempSync(join(tmpdir(),'tasks-gate-test-'));
  try{
    const q=join(dir,'queue'),r=join(dir,'runner'),e=join(dir,'executor');
    enable(q);enable(r);enable(e);
    assert.equal(statSync(e).mode&0o777,0o600);
    disable(e);disable(e);
    assert(enabled(q)&&enabled(r)&&!enabled(e));
    enable(e);assert(enabled(e));
    disable(e);assert(!enabled(e));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
