import { setTimeout as sleep } from 'node:timers/promises';
import { startLogin, cancelLogin, logout, deleteConnection, updateExternalKey, listLoginSessions, forgetReportedLoginSession, stopLoginSessions } from './connection-auth.js';
import type { LoginStatus } from './connection-auth.js';
import { pollAuthCommands, isAuthCommandCurrent, reportAuthState, acknowledgeAuthCommand } from './connection-api.js';

const defaults = { startLogin, cancelLogin, logout, deleteConnection, updateExternalKey, listLoginSessions, forgetReportedLoginSession, stopLoginSessions, pollAuthCommands, isAuthCommandCurrent, reportAuthState, acknowledgeAuthCommand };

export function startAuthWorker(dependencies: Partial<typeof defaults> = {}, pollInterval = 2000) {
  const { startLogin, cancelLogin, logout, deleteConnection, updateExternalKey, listLoginSessions, forgetReportedLoginSession, stopLoginSessions, pollAuthCommands, isAuthCommandCurrent, reportAuthState, acknowledgeAuthCommand } = { ...defaults, ...dependencies };
  const controller = new AbortController();
  const { signal } = controller;

  const sessionCommands = new Map<string, string>();
  const processed = new Map<string, LoginStatus>();
  const done = (async () => {
    while (!signal.aborted) {
      try {
        const commands = await pollAuthCommands(signal);
        const pending = new Set(commands.map(command => command.id));
        for (const id of processed.keys()) if (!pending.has(id)) processed.delete(id);
        for (const command of commands) {
          if (signal.aborted) break;
          const id = command.connection_id;
          let result = processed.get(command.id);
          if (!result) {
            if (!await isAuthCommandCurrent(command.id, signal) || signal.aborted) continue;
            try {
              switch (command.action) {
                case 'delete':
                  result=await deleteConnection(id,command.id);
                  break;
                case 'set-key':
                  if(!command.api_key)throw Error('Missing API key');
                  result=await updateExternalKey(id,command.api_key);
                  break;
                case 'remove-key':
                  result=await updateExternalKey(id);
                  break;
                case 'login':
                  result = await startLogin(id);
                  break;
                case 'cancel':
                  result = cancelLogin(id) ?? { state: 'cancelled' };
                  break;
                case 'logout':
                  result = await logout(id) === 'unconfigured'
                    ? { state: 'cancelled' }
                    : { state: 'failed', error: 'Logout not confirmed' };
                  break;
              }
            } catch {
              result = {
                state: 'failed',
                error: 'Connection operation failed or busy',
              };
            }
            if (command.action !== 'logout' && ['starting', 'waiting', 'cancelling', 'confirming'].includes(result.state)) {
              sessionCommands.set(id, command.id);
            }
            processed.set(command.id, result);
          }
          await reportAuthState(id, command.id, result);
          await acknowledgeAuthCommand(command.id);
        }
        for (const session of listLoginSessions()) {
          if (signal.aborted) break;
          const commandId = sessionCommands.get(session.connection_id);
          if (commandId) await reportAuthState(session.connection_id, commandId, session.status);
          if (['connected', 'failed', 'cancelled'].includes(session.status.state)) {
            forgetReportedLoginSession(session.connection_id);
            sessionCommands.delete(session.connection_id);
          }
        }
      } catch {
        if (!signal.aborted) console.error('Auth worker polling failed');
      }
      try {
        await sleep(pollInterval, undefined, { signal });
      } catch {
        break;
      }
    }
  })();

  return async () => {
    controller.abort();
    await done;
    await stopLoginSessions();
  };
}
