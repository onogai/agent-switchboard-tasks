import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Classes, validate, type Specification } from '@openworkflowspec/sdk';
import { loadJq } from 'jq-wasm';

const jq = await loadJq();
console.log('jq version', jq.version);
const fixtureDir = new URL('./', import.meta.url);
for (const name of ['shopping-feedback','chollometro-hot','markets-morning']) {
  const raw = readFileSync(new URL(name + '.json', fixtureDir), 'utf8');
  const definition: Specification.Workflow = JSON.parse(raw);
  validate('Workflow', definition);
  const parsed = Classes.Workflow.deserialize(raw);
  const yaml = parsed.serialize();
  Classes.Workflow.deserialize(yaml);
  console.log('PASS SDK JSON/YAML validation', name);
}
assert.throws(() => validate('Workflow', { document: {}, do: [] }));
console.log('PASS invalid definition rejected');
function evaluate(expression: string, input: unknown, context: object): unknown {
  // Always serialize explicitly, including JSON string inputs.
  const result = jq.raw(JSON.stringify(input), expression, ['-c', '--argjson', 'context', JSON.stringify(context)]);
  if (result.exitCode !== 0) throw new Error(result.stderr || 'jq failed');
  const rows = result.stdout.split('\n').filter(Boolean);
  assert.equal(rows.length, 1, 'Expected exactly one JSON result');
  return JSON.parse(rows[0]);
}
const context = { inbox: { events: [{id:'a'},{id:'b'}] }, batch:{count:2,batch_id:'batch'}, decision:{changed:true}, editor:{notify:true}, dates:{date:'2026-12-03'}, delivery:{message_ids:[123]} };
assert.equal(evaluate('($context.inbox.events | length) > 0', null, context), true);
assert.equal(evaluate('($context.inbox.events | length) > 0', null, {inbox:{events:[]}}), false);
assert.deepEqual(evaluate('$context.inbox.events | map(.id)', null, context), ['a','b']);
assert.deepEqual(evaluate('$context + {profile: .}', {content:'text'}, context), {...context,profile:{content:'text'}});
assert.equal(evaluate('$context.batch.batch_id != null', null, {batch:{count:0}}), false);
assert.equal(evaluate('$context.editor.notify == true', null, context), true);
assert.equal(evaluate('"Finance/Movers/" + $context.dates.date + "-morning"', null, context), 'Finance/Movers/2026-12-03-morning');
assert.equal(evaluate('$context.delivery.message_ids[0] | tostring', null, context), '123');
assert.equal(evaluate('.', 'literal JSON string', context), 'literal JSON string');
assert.throws(() => evaluate('this is not valid jq!', null, context));
assert.throws(() => evaluate('error("bad data")', null, context));
assert.throws(() => evaluate('empty', null, context));
assert.throws(() => evaluate('1, 2', null, context));
assert.equal(evaluate('env | type', null, context), 'object');
// Only synthetic filesystem probes. Never read or print real credentials.
assert.throws(() => evaluate('import "/__switchboard_spike_nonexistent__" as $x; $x', null, context));
console.log('PASS jq context, conditions, transformations, cardinality, syntax/runtime errors');
