import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enabled,enable,disable,queueGate,executorGate} from '../runtime-gate.js';
test('runtime gates independent of restored Codex marker',()=>{
  const dir=mkdtempSync(join(tmpdir(),'tasks-gate-test-'));
  try{
    const old=join(dir,'enable-executor'), gate=join(dir,'runtime-gate');
    writeFileSync(old,'');assert(enabled(gate));
    enable(gate);assert(enabled(gate));enable(gate);
    disable(gate);disable(gate);assert(!enabled(gate));assert(!enabled(old));
    assert.equal(queueGate,'/runtime/queue.paused');assert.equal(executorGate,'/runtime/worker.paused');assert.notEqual(queueGate,executorGate);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
