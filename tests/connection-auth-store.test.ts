import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthStore } from '../src/connections/connection-auth-store.js';

const id = '1170c36b-f10b-4ded-8b2a-d51accc376f2';
const other = '2170c36b-f10b-4ded-8b2a-d51accc376f2';

test('auth status becomes visible only after acknowledgement', () => {
  const store = createAuthStore();
  const command = store.enqueue(id, 'login')!;
  const waiting = { state: 'waiting' as const, user_code: 'ABCD-EFGH' };
  assert.deepEqual(store.poll().commands, [command]);
  assert.equal(store.report(id, command.id, waiting), true);
  assert.equal(store.status(id, command.id), null);
  assert.equal(store.acknowledge(command.id), true);
  assert.deepEqual(store.status(id, command.id), waiting);
  assert.deepEqual(store.poll().commands, []);
});

test('superseded reports and dialogs cannot affect the latest command', () => {
  const store = createAuthStore();
  const first = store.enqueue(id, 'login')!;
  store.acknowledge(first.id);
  store.report(id, first.id, { state: 'waiting', user_code: 'ABCD-EFGH' });
  const second = store.enqueue(id, 'login')!;
  assert.equal(store.status(id, first.id), null);
  assert.equal(store.enqueue(id, 'cancel', first.id), null);
  assert.equal(store.report(id, first.id, { state: 'connected' }), false);
  store.acknowledge(second.id);
  assert.equal(store.status(id, second.id), null);
  assert.equal(store.report(id, second.id, { state: 'starting' }), true);
  assert.deepEqual(store.status(id, second.id), { state: 'starting' });
});

test('cancellation replaces the command and rejects late login updates', () => {
  const store = createAuthStore();
  const login = store.enqueue(id, 'login')!;
  store.acknowledge(login.id);
  const cancel = store.enqueue(id, 'cancel', login.id)!;
  assert.ok(cancel);
  assert.equal(store.report(id, login.id, { state: 'connected' }), false);
  assert.equal(store.report(id, cancel.id, { state: 'cancelled' }), true);
  store.acknowledge(cancel.id);
  assert.deepEqual(store.status(id, cancel.id), { state: 'cancelled' });
  assert.equal(store.status(id, login.id), null);
});

test('commands and statuses remain isolated between connections', () => {
  const store = createAuthStore();
  const a = store.enqueue(id, 'login')!;
  const b = store.enqueue(other, 'login')!;
  assert.equal(store.report(other, a.id, { state: 'connected' }), false);
  assert.equal(store.enqueue(other, 'cancel', a.id), null);
  store.report(id, a.id, { state: 'connected' });
  store.acknowledge(a.id);
  assert.deepEqual(store.status(id, a.id), { state: 'connected' });
  assert.equal(store.status(other, b.id), null);
});

test('only the newest queued operation for a connection is dispatched', () => {
  const store = createAuthStore();
  const old = store.enqueue(id, 'logout')!;
  const independent = store.enqueue(other, 'login')!;
  const current = store.enqueue(id, 'login')!;
  assert.deepEqual(store.poll().commands, [independent, current]);
  assert.equal(store.acknowledge(old.id), false);
  assert.equal(store.report(id, old.id, { state: 'cancelled' }), false);
});

test('worker can reject a command superseded after polling', () => {
  const store = createAuthStore();
  const old = store.enqueue(id, 'logout')!;
  assert.equal(store.isCurrent(old.id), true);
  const current = store.enqueue(id, 'login')!;
  assert.equal(store.isCurrent(old.id), false);
  assert.equal(store.isCurrent(current.id), true);
});

test('cancel requires a matching nonterminal login command', () => {
  const store = createAuthStore();
  assert.equal(store.enqueue(id, 'cancel'), null);
  const logout = store.enqueue(id, 'logout')!;
  assert.equal(store.enqueue(id, 'cancel', logout.id), null);
  const login = store.enqueue(id, 'login')!;
  assert.equal(store.enqueue(id, 'cancel'), null);
  store.report(id, login.id, { state: 'connected' });
  store.acknowledge(login.id);
  assert.equal(store.enqueue(id, 'cancel', login.id), null);
  const next = store.enqueue(id, 'login')!;
  store.report(id, next.id, { state: 'waiting' });
  const cancel = store.enqueue(id, 'cancel', next.id)!;
  assert.ok(cancel);
  assert.equal(store.enqueue(id, 'cancel', cancel.id), null);
});

test('latest operation is distinguishable from a superseded dialog', () => {
  const store = createAuthStore();
  const first = store.enqueue(id, 'login')!;
  assert.equal(store.isLatest(id, first.id), true);
  store.acknowledge(first.id);
  assert.equal(store.isLatest(id, first.id), true);
  const second = store.enqueue(id, 'login')!;
  assert.equal(store.isLatest(id, first.id), false);
  assert.equal(store.isLatest(id, second.id), true);
  assert.equal(store.isLatest(other, second.id), false);
});
