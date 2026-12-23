import test from 'node:test';
import assert from 'node:assert/strict';
import {pricingSchema,connectionCreateShape,connectionUpdateShape} from '../src/connections/llm-profiles.js';
import {z} from 'zod';

const rates={uncached_input:2,cached_input:0.2,output:10};
const valid={budgets:{pool:{label:'Pool',unit:'QU',capacity:100,period_hours:24}},models:{model:{budgets:{pool:rates},currency:{code:'USD',rates}}}};
test('pricing accepts independent budgets and currency',()=>{
  assert.equal(pricingSchema.parse(valid).budgets.pool.primary,true);
});
test('pricing rejects invalid values, references and extra fields',()=>{
  for(const value of [
    {...valid,budgets:{}},
    {...valid,budgets:{pool:{...valid.budgets.pool,capacity:0}}},
    {...valid,budgets:{pool:{...valid.budgets.pool,period_hours:Infinity}}},
    {...valid,models:{model:{budgets:{pool:{...rates,output:-1}}}}},
    {...valid,secret:'not allowed'},
  ])assert.equal(pricingSchema.safeParse(value).success,false);
});
test('connection pricing distinguishes omission and clear',()=>{
  const create=z.object(connectionCreateShape).strict();
  const update=z.object(connectionUpdateShape).strict();
  const base={name:'Connection',runtime:'codex-cli',auth_type:'chatgpt-oauth'};
  assert.equal(create.parse(base).pricing,undefined);
  const fields={id:'12345678-1234-4234-8234-123456789abc',name:'Connection'};
  assert.equal(update.parse(fields).pricing,undefined);
  assert.equal(update.parse({...fields,pricing:null}).pricing,null);
  assert.deepEqual(update.parse({...fields,pricing:valid}).pricing,pricingSchema.parse(valid));
});
