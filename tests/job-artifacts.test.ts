import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {z} from 'zod';
import {artifactShape,getJobArtifact,MAX_PAGE_BYTES} from '../src/tasks/job-artifacts.js';

const job='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const other='aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff';
const session='11111111-2222-4333-8444-555555555555';
const file='rollout-2026-11-30T12-30-00-'+session+'.jsonl';
function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'tasks-artifacts-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const roots={artifacts:join(root,'artifacts'),sessions:join(root,'sessions'),archived:join(root,'archived')};
  const a=join(roots.artifacts,job,'0','0'),b=join(roots.artifacts,job,'2','0'),day=join(roots.sessions,'2026','11','30');
  for(const d of [a,b,day,roots.archived])mkdirSync(d,{recursive:true});
  const read=async(args:Record<string,unknown>)=>getJobArtifact(z.object(artifactShape).parse({job_id:job,step_index:0,artifact:'events',...args}),async id=>id===job,roots);
  return {root,roots,a,b,day,read};
}
test('existing attempts, exact selection, missing and empty artifacts',async t=>{
  const {a,b,read}=fixture(t);
  writeFileSync(join(a,'events.jsonl'),'old\n');
  writeFileSync(join(b,'events.jsonl'),'one\r\ntwo\nlast');
  writeFileSync(join(b,'stderr.log'),'');
  writeFileSync(join(b,'metadata.json'),JSON.stringify({status:'failed',session_id:null}));
  const p=await read({limit:2});
  assert.equal(p.attempt_index,2);assert.equal(p.text,'one\r\ntwo\n');assert.equal(p.total_lines,3);assert.equal(p.next_offset,2);
  assert.equal((await read({offset:p.next_offset})).text,'last');
  assert.equal((await read({attempt_index:0})).text,'old\n');
  assert.deepEqual(await read({artifact:'stderr'}),{job_id:job,attempt_index:2,step_index:0,artifact:'stderr',text:'',total_lines:0,next_offset:null,next_line_byte_offset:null});
  assert.match((await read({artifact:'metadata'})).text,/failed/);
  await assert.rejects(()=>read({attempt_index:1}),/Unknown execution attempt/);
  await assert.rejects(()=>read({artifact:'final'}),/Artifact missing/);
  await assert.rejects(()=>read({artifact:'session'}),/not recorded/);
  await assert.rejects(()=>read({job_id:other}),/Unknown Job/);
  await assert.rejects(()=>read({job_id:'../../etc'}));
  await assert.rejects(()=>read({attempt_index:-1}));
});
test('bounded UTF-8 pages reconstruct long records without changing line endings',async t=>{
  const {b,read}=fixture(t);
  const raw='x'.repeat(MAX_PAGE_BYTES-1)+'🚀'+'é'.repeat(MAX_PAGE_BYTES)+'\r\nlast\n';
  writeFileSync(join(b,'events.jsonl'),raw);
  let result='',offset=0,line_byte_offset=0;
  for(let i=0;i<10;i++){
    const p=await read({offset,line_byte_offset,limit:1});
    assert.equal(p.total_lines,2);assert(Buffer.byteLength(p.text)<=MAX_PAGE_BYTES);result+=p.text;
    if(p.next_offset===null)break;
    offset=p.next_offset;line_byte_offset=p.next_line_byte_offset!;
  }
  assert.equal(result,raw);
  await assert.rejects(()=>read({line_byte_offset:MAX_PAGE_BYTES}),/UTF-8 boundary/);
});
test('fresh and interrupted attempts resolve native history; archived compressed rollout',async t=>{
  const {a,b,day,roots,read}=fixture(t);
  const native='{"type":"session_meta","payload":{"id":"'+session+'"}}\n{"type":"event_msg","payload":{"type":"user_message"}}\n';
  writeFileSync(join(a,'events.jsonl'),JSON.stringify({type:'thread.started',thread_id:session})+'\n');
  writeFileSync(join(b,'metadata.json'),JSON.stringify({session_id:session}));
  writeFileSync(join(day,file),native);
  assert.equal((await read({artifact:'session',attempt_index:0})).text,native);
  assert.equal((await read({artifact:'session'})).text,native);
  rmSync(join(day,file));
  await assert.rejects(()=>read({artifact:'session'}),/missing or not persisted/);
  writeFileSync(join(roots.archived,file+'.zst'),zstdCompressSync(native));
  assert.equal((await read({artifact:'session'})).text,native);
});
test('reject symlinks for job, attempt and artifact; never follow session symlinks',async t=>{
  const {root,roots,a,b,day,read}=fixture(t);
  const outside=join(root,'private');writeFileSync(outside,'do not expose');
  symlinkSync(outside,join(b,'stderr.log'));
  await assert.rejects(()=>read({artifact:'stderr'}),/Unsafe artifact path/);
  symlinkSync(a,join(roots.artifacts,job,'3'));
  await assert.rejects(()=>read({}),/Unsafe artifact path/);
  symlinkSync(join(roots.artifacts,job),join(roots.artifacts,other));
  await assert.rejects(()=>read({job_id:other}),/Unsafe artifact path/);
  writeFileSync(join(a,'metadata.json'),JSON.stringify({session_id:session}));
  symlinkSync(outside,join(day,file));
  await assert.rejects(()=>read({artifact:'session',attempt_index:0}),/Unsafe artifact path/);
});
