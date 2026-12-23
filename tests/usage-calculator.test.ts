import test from 'node:test';
import assert from 'node:assert/strict';
import {calculateUsageEconomics,attributeUsageEconomics} from '../src/usage/usage-calculator.js';
import {nativeMetrics} from '../src/usage/usage-normalize.js';
const rates={uncached_input:2660,cached_input:133,output:13300};
const pricing={budgets:{a:{label:'A',unit:'QU',capacity:64000,period_hours:168},b:{label:'B',unit:'QU',capacity:100,period_hours:24}},models:{sol:{budgets:{a:rates,b:rates},currency:{code:'USD',rates:{uncached_input:2,cached_input:0.2,output:10}}}}};
const tokens={uncached_input:20000,cached_input:80000,output:10000};
const calculate=(t=tokens,p:unknown=pricing,model:string|null='sol')=>calculateUsageEconomics(model,t,[{id:'one',pricing:p}])[0];
test('independent daily budgets and currency use identical tokens',()=>{
  const r=calculate();
  assert.equal(r.reason,null);
  assert.equal(r.budgets.length,2);
  assert.ok(Math.abs(r.budgets[0].amount!-196.84)<1e-9);
  assert.ok(Math.abs(r.budgets[0].daily_percent!-196.84/(64000/7)*100)<1e-9);
  assert.ok(r.budgets[1].daily_percent!>100);
  assert.ok(Math.abs(r.currency!.amount!-0.156)<1e-9);
});
test('native normalization subtracts cached input once and does not add reasoning',()=>{
  const n=nativeMetrics({input_tokens:100000,cached_input_tokens:80000,output_tokens:10000,reasoning_output_tokens:5000},null,null);
  assert.equal(calculateUsageEconomics('sol',{uncached_input:n.uncached,cached_input:n.cache_cached,output:n.output},[{id:'one',pricing}])[0].budgets[0].amount,calculate().budgets[0].amount);
});
test('unavailable is not zero',()=>{
  assert.equal(calculate(tokens,null).reason,'unconfigured');
  assert.equal(calculate(tokens,{}).reason,'invalid_configuration');
  assert.equal(calculate(tokens,pricing,'other').reason,'missing_tariff');
  assert.equal(calculate(tokens,pricing,null).reason,'unknown_model');
  for(const output of [NaN,-1,Infinity])assert.equal(calculate({...tokens,output}).budgets[0].amount,null);
  assert.equal(calculateUsageEconomics('sol',{...tokens,output:null},[{id:'one',pricing}])[0].budgets[0].reason,'missing_tokens');
  assert.equal(calculate({uncached_input:0,cached_input:0,output:0}).budgets[0].amount,0);
});
test('zero rates need no tokens and connections remain separate',()=>{
  const free={models:{sol:{currency:{code:'USD',rates:{uncached_input:0,cached_input:0,output:0}}}}};
  const r=calculateUsageEconomics('sol',{uncached_input:null,cached_input:null,output:null},[{id:'one',pricing:free},{id:'two',pricing}]);
  assert.equal(r[0].currency!.amount,0);
  assert.equal(r[1].currency!.amount,null);
  assert.equal(r[1].connection_id,'two');
});

test('attribution uses recorded connection and effective model without guessing',()=>{
  const connections=[{id:'one',pricing},{id:'two',pricing}];
  const e={connection_id:'one',requested_model:'other',effective_model:'sol',tokens};
  const r=attributeUsageEconomics(e,connections);
  assert.equal(r.model_source,'effective');
  assert.equal(r.actual?.connection_id,'one');
  assert.equal(r.hypothetical[0].connection_id,'two');
  assert.equal(r.actual?.budgets[0].amount,r.hypothetical[0].budgets[0].amount);
  assert.equal(attributeUsageEconomics({...e,effective_model:'Mixed'},connections).actual?.reason,'unknown_model');
  assert.equal(attributeUsageEconomics({...e,effective_model:null},connections).model_source,'requested');
  assert.equal(attributeUsageEconomics({...e,connection_id:'deleted'},connections).actual_unavailable,'missing_connection');
  assert.equal(attributeUsageEconomics({...e,connection_id:null},connections).actual,null);
});
