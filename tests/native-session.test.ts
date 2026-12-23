import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,symlinkSync,truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {initializeSessionExport,exportNativeSession,sessionExportMarker} from '../src/connections/native-session.js';
import {getJobArtifact} from '../src/tasks/job-artifacts.js';

test('new native session export preserves exact plain or compressed bytes and never falls back to legacy',async()=>{
  const root=mkdtempSync(join(tmpdir(),'llm-export-'));
  const id='12345678-1234-1234-1234-123456789abc',job='11111111-2222-4333-8444-555555555555';
  const date='2026-12-15T10:00:00.000Z';
  const payload=Buffer.from(JSON.stringify({type:'session_meta',payload:{id,timestamp:date}})+'\n'+JSON.stringify({type:'fixture'})+'\n');
  const home=join(root,'home'),archive=join(home,'archived_sessions'),sessions=join(home,'sessions');
  const day=join(sessions,'2026','12','15'),artifacts=join(root,'artifacts');
  const rollout='rollout-2026-12-15T10-00-00-'+id+'.jsonl';
  try{
    mkdirSync(day,{recursive:true});mkdirSync(archive);
    for(const [index,compressed] of [false,true].entries()){
      const step=join(artifacts,job,'0',String(index));mkdirSync(step,{recursive:true});
      const source=join(compressed?archive:day,rollout+(compressed?'.zst':''));
      const bytes=compressed?zstdCompressSync(payload):payload;
      writeFileSync(source,bytes);initializeSessionExport(step);
      const result=await exportNativeSession(home,step,id,Date.now()+10000);
      assert.equal(result.status,'complete');assert.equal(result.session_created_at,date);
      assert.deepEqual(readFileSync(join(step,'native-session.jsonl'+(compressed?'.zst':''))),bytes);
      assert.equal(JSON.parse(readFileSync(join(step,sessionExportMarker),'utf8')).version,1);
      const page=await getJobArtifact({job_id:job,attempt_index:0,step_index:index,artifact:'session',offset:0,limit:10,line_byte_offset:0},async()=>true,{artifacts,sessions:'/missing',archived:'/missing'});
      assert.equal(page.text,payload.toString());
      rmSync(source);
    }
    const step=join(artifacts,job,'0','2');mkdirSync(step,{recursive:true});initializeSessionExport(step);
    writeFileSync(join(step,'metadata.json'),JSON.stringify({session_id:id}));
    writeFileSync(join(day,rollout),payload);
    await assert.rejects(getJobArtifact({job_id:job,attempt_index:0,step_index:2,artifact:'session',offset:0,limit:10,line_byte_offset:0},async()=>true,{artifacts,sessions,archived:archive}),/export missing/);
    writeFileSync(join(archive,rollout),payload);
    assert.equal((await exportNativeSession(home,step,id,Date.now()+10000)).status,'missing');
    assert(!existsSync(join(step,'native-session.jsonl')));
    rmSync(join(archive,rollout));rmSync(join(day,rollout));
    symlinkSync(join(root,'other'),join(day,rollout));
    assert.equal((await exportNativeSession(home,step,id,Date.now()+10000)).status,'missing');
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('native session timestamp survives oversized or failed artifact export',async()=>{
  const root=mkdtempSync(join(tmpdir(),'llm-export-skipped-'));
  const id='12345678-1234-1234-1234-123456789abc',date='2026-12-15T10:00:00.000Z';
  const home=join(root,'home'),day=join(home,'sessions','2026','12','15');
  const source=join(day,'rollout-2026-12-15T10-00-00-'+id+'.jsonl');
  try{
    mkdirSync(day,{recursive:true});
    const payload=JSON.stringify({type:'session_meta',payload:{id,timestamp:date}})+'\n';
    for(const mode of ['oversized','copy-failure']){
      const step=join(root,mode);mkdirSync(step);initializeSessionExport(step);
      writeFileSync(source,payload);
      if(mode==='oversized')truncateSync(source,64*1024*1024+1);
      else mkdirSync(join(step,'native-session.jsonl.tmp'));
      const result=await exportNativeSession(home,step,id,Date.now()+10000);
      assert.equal(result.status,'missing');
      assert.equal(result.session_id,id);
      assert.equal(result.session_created_at,date);
      assert.deepEqual(JSON.parse(readFileSync(join(step,sessionExportMarker),'utf8')),result);
      assert(!existsSync(join(step,'native-session.jsonl')));
    }
  }finally{rmSync(root,{recursive:true,force:true});}
});
