import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {databaseConfig} from '../db-config.mjs';
const mode=process.argv[2];
const historical=mode==='seed'?await import(createRequire('/tmp/historical/package.json').resolve('pg-boss')):null;
const Boss=historical?(historical.PgBoss??historical.default):(await import('pg-boss')).PgBoss;
const boss=new Boss({...databaseConfig(),schedule:false,supervise:false,migrate:true});
await boss.start();
try{
  if(mode==='seed'){
    await boss.createQueue('tasks2');
    const id=await boss.send('tasks2',{fixture:'prior-version'});
    assert(id);
    await boss.schedule('tasks2','0 0 1 1 *',{fixture:'prior-schedule'});
    console.log(id);
  }else if(mode==='upgrade'){
    const id=process.argv[3];
    const job=await boss.getJobById('tasks2',id);
    assert.equal(job.data.fixture,'prior-version');
    const schedules=await boss.getSchedules('tasks2');
    assert(schedules.some(s=>s.data.fixture==='prior-schedule'));
    const [claimed]=await boss.fetch('tasks2',{batchSize:1,includeMetadata:true});
    assert.equal(claimed.id,id);
    assert.equal((await boss.complete('tasks2',{id,retryCount:claimed.retryCount},{fixture:'upgraded'})).affected,1);
  }else throw Error('Unknown mode');
}finally{await boss.stop();}
