import assert from 'node:assert/strict';
import {PgBoss} from 'pg-boss';
import type {Payload} from '../contracts.js';
import {createRequire} from 'node:module';
import {databaseConfig} from '../db-config.js';
const mode=process.argv[2];
const historical:unknown=mode==='seed'?await import(createRequire('/tmp/historical/package.json').resolve('pg-boss')):null;
let Boss=PgBoss;
if(historical!==null){
  assert(typeof historical==='object'&&historical!==null);
  const ctor=('PgBoss' in historical?historical.PgBoss:undefined)??('default' in historical?historical.default:undefined);
  assert(typeof ctor==='function');
  // Historical package is loaded dynamically and has no compile-time declaration.
  // This fixture uses the common PgBoss methods; live migration verifies them.
  Boss=ctor as typeof PgBoss;
}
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
    const job=await boss.getJobById<Payload>('tasks2',id);
    assert(job?.data);
    assert.equal(job.data.fixture,'prior-version');
    const schedules=await boss.getSchedules('tasks2');
    assert(schedules.some(s=>s.data&&'fixture' in s.data&&s.data.fixture==='prior-schedule'));
    const [claimed]=await boss.fetch('tasks2',{batchSize:1,includeMetadata:true});
    assert.equal(claimed.id,id);
    assert.equal((await boss.complete('tasks2',{id,retryCount:claimed.retryCount},{fixture:'upgraded'})).affected,1);
  }else throw Error('Unknown mode');
}finally{await boss.stop();}
