import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {enabled,enable,disable,queueGate,runnerGate} from '../runtime-gate.mjs';
test('runtime gates independent of restored Codex marker',()=>{
  const dir=mkdtempSync(join(tmpdir(),'tasks-gate-test-'));
  try{
    const old=join(dir,'enable-executor'), gate=join(dir,'runtime-gate');
    writeFileSync(old,'');assert(!enabled(gate));
    enable(gate);assert(enabled(gate));enable(gate);
    disable(gate);disable(gate);assert(!enabled(gate));assert(enabled(old));
    assert(queueGate.startsWith('/tmp/'));assert(runnerGate.startsWith('/tmp/'));assert.notEqual(queueGate,runnerGate);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
