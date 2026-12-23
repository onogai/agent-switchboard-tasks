import { randomUUID } from 'node:crypto';
import type { AuthCommand } from './connection-api.js';
import type { LoginStatus } from './connection-auth.js';

const ttl = 16 * 60 * 1000;

export function createAuthStore() {
  const commands = new Map<string, { command: AuthCommand; expires: number }>();
  const latest = new Map<string, { id: string; action: AuthCommand['action']; expires: number }>();
  const states = new Map<string, { status: LoginStatus; expires: number }>();

  function prune() {
    const now = Date.now();
    for (const [id, entry] of commands) {
      if (entry.expires <= now) commands.delete(id);
    }
    for (const [id, entry] of latest) {
      if (entry.expires <= now) latest.delete(id);
    }
    for (const [id, entry] of states) {
      if (entry.expires <= now) states.delete(id);
    }
  }

  return {
    enqueue(connectionId: string, action: AuthCommand['action'], expectedCommandId?: string, apiKey?:string) {
      prune();
      const connection_id = connectionId.toLowerCase();
      if([...commands.values()].some(e=>e.command.connection_id===connection_id&&e.command.action==='delete'))throw Error('Connection deletion in progress');
      if (action === 'cancel') {
        const current = latest.get(connection_id);
        const state = states.get(connection_id)?.status.state;
        if (!expectedCommandId || current?.id !== expectedCommandId ||
            current.action !== 'login' ||
            (state && !['starting', 'waiting'].includes(state))) return null;
      }
      const command = { id: randomUUID(), connection_id, action, ...(apiKey===undefined?{}:{api_key:apiKey}) };
      // Supersede queued operations for this Connection before dispatch.
      for (const [id, entry] of commands) {
        if (entry.command.connection_id === connection_id) commands.delete(id);
      }
      commands.set(command.id, { command, expires: Date.now() + ttl });
      latest.set(connection_id, { id: command.id, action, expires: Date.now() + ttl });
      states.delete(connection_id);
      return {id:command.id,connection_id,action};
    },
    poll() {
      prune();
      return { commands: Array.from(commands.values(), entry => ({ ...entry.command })) };
    },
    isCurrent(commandId: string) {
      prune();
      const entry = commands.get(commandId);
      return !!entry && latest.get(entry.command.connection_id)?.id === commandId;
    },
    isDeleteCurrent(connectionId:string,commandId:string){
      prune();
      const entry=commands.get(commandId);
      return entry?.command.action==='delete'&&entry.command.connection_id===connectionId&&latest.get(connectionId)?.id===commandId;
    },
    acknowledge(commandId: string) {
      return commands.delete(commandId);
    },
    report(connectionId: string, commandId: string, status: LoginStatus) {
      prune();
      const current = latest.get(connectionId.toLowerCase());
      if (current?.id !== commandId) return false;
      current.expires = Date.now() + ttl;
      states.set(connectionId.toLowerCase(), {
        status: { ...status },
        expires: Date.now() + ttl,
      });
      return true;
    },
    isLatest(connectionId: string, commandId: string) {
      prune();
      return latest.get(connectionId.toLowerCase())?.id === commandId;
    },
    status(connectionId: string, commandId: string): LoginStatus | null {
      prune();
      const id = connectionId.toLowerCase();
      if (latest.get(id)?.id !== commandId) return null;
      // Hide previous results until the worker acknowledges queued operations.
      for (const { command } of commands.values()) {
        if (command.connection_id === id) return null;
      }
      const entry = states.get(id);
      return entry ? { ...entry.status } : null;
    },
  };
}
