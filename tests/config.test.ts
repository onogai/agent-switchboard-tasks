import {test} from 'node:test';
import assert from 'node:assert/strict';
import {databaseConfig,safeError,QueueError} from '../db-config.js';
const id='sb_'+'a'.repeat(32),password='A'.repeat(64);
const env:NodeJS.ProcessEnv={PGHOST:'switchboard-postgres',PGPORT:'5432',PGDATABASE:id,PGUSER:id,PGPASSWORD_FILE:'/run/secrets/pgpassword'};
test('pinned Core connection contract',()=>{
  const c=databaseConfig(env,()=>password+'\n');
  assert.equal(c.database,id);assert.equal(c.user,id);assert.equal(c.password,password);
  assert.equal(c.port,5432);assert(c.max<20);
});
test('every setting required',()=>{
  for(const k of Object.keys(env)){const copy={...env};delete copy[k];assert.throws(()=>databaseConfig(copy,()=>password));}
});
test('reject invalid and inherited config without leaking values',()=>{
  for(const [k,v] of [['PGHOST','postgres://'+password+'@host'],['PGHOST',' '],['PGPORT','0'],['PGPORT','65536'],['PGPORT','1e3'],['PGDATABASE','postgres'],['PGUSER','sb_'+'b'.repeat(32)],['PGPASSWORD_FILE','/tmp/password'],['PGPASSWORD',password],['DATABASE_URL',password],['PGSERVICE','x']]){
    assert.throws(()=>databaseConfig({...env,[k]:v},()=>password),e=>e instanceof Error&&!e.message.includes(password));
  }
  for(const value of ['', ' ', 'a'.repeat(63)])assert.throws(()=>databaseConfig(env,()=>value));
  assert.throws(()=>databaseConfig(env,()=>{throw Error(password)}),e=>e instanceof Error&&!e.message.includes(password));
});
test('driver errors and causes never echoed',()=>{
  for(const code of ['28P01','ECONNREFUSED',password,undefined]){
    const e=Object.assign(Error(password,{cause:Error(password)}),{code,detail:password});
    assert(!safeError(e).includes(password));
  }
  assert.equal(safeError(new QueueError('Attempt not accepted')),'Attempt not accepted');
});
