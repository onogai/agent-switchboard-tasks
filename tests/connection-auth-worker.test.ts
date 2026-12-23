import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startAuthWorker } from '../src/connections/connection-auth-worker.js';
import type { AuthCommand } from '../src/connections/connection-api.js';

for (const failure of ['report', 'ack'] as const) {
  test('worker retries ' + failure + ' without repeating logout', async () => {
    const command: AuthCommand = {
      id: '11111111-2222-4333-8444-555555555555',
      connection_id: '11111111-2222-4333-8444-555555555556',
      action: 'logout',
    };
    let executions = 0, reports = 0, acks = 0;
    let acknowledged = false;
    let complete!: () => void;
    const finished = new Promise<void>(resolve => { complete = resolve; });
    const stop = startAuthWorker({
      isAuthCommandCurrent: async () => true,
      pollAuthCommands: async () => acknowledged ? [] : [command],
      logout: async () => { executions++; return 'unconfigured'; },
      reportAuthState: async (id, commandId, status) => {
        reports++;
        assert.equal(id, command.connection_id);
        assert.equal(commandId, command.id);
        assert.deepEqual(status, { state: 'cancelled' });
        if (failure === 'report' && reports === 1) throw new Error('offline');
      },
      acknowledgeAuthCommand: async id => {
        acks++;
        assert.equal(id, command.id);
        if (failure === 'ack' && acks === 1) throw new Error('offline');
        acknowledged = true;
        complete();
      },
      listLoginSessions: () => [],
      stopLoginSessions: async () => {},
    }, 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([finished, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Worker did not retry')), 2000);
      })]);
      assert.equal(executions, 1);
      assert.equal(reports, 2);
      assert.equal(acks, failure === 'ack' ? 2 : 1);
    } finally {
      clearTimeout(timer);
      await stop();
    }
  });
}

test('worker skips a superseded command received in an earlier poll', async () => {
  const command: AuthCommand = { id: 'old', connection_id: 'connection', action: 'logout' };
  let executions = 0;
  let checked!: () => void;
  const finished = new Promise<void>(resolve => { checked = resolve; });
  const stop = startAuthWorker({
    pollAuthCommands: async () => [command],
    isAuthCommandCurrent: async () => { checked(); return false; },
    logout: async () => { executions++; return 'unconfigured'; },
    listLoginSessions: () => [],
    stopLoginSessions: async () => {},
  }, 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([finished, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Worker did not check command')), 2000);
    })]);
  } finally { clearTimeout(timer); await stop(); }
  assert.equal(executions, 0);
});
