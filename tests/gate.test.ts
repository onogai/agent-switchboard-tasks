import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claimsAllowed,resumeClaims,pauseClaims,claimPauseFile} from '../src/tasks/claim-gate.js';
test('runtime gates independent of restored Codex marker',()=>{
  const dir=mkdtempSync(join(tmpdir(),'tasks-gate-test-'));
  try{
    const old=join(dir,'enable-executor'), gate=join(dir,'runtime-gate');
    writeFileSync(old,'');assert(claimsAllowed(gate));
    resumeClaims(gate);assert(claimsAllowed(gate));resumeClaims(gate);
    pauseClaims(gate);pauseClaims(gate);assert(!claimsAllowed(gate));assert(!claimsAllowed(old));
    assert.equal(claimPauseFile,'/runtime/multi-step.paused');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
