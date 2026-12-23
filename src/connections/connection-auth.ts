import { spawn, type ChildProcess } from 'node:child_process';
import {
  acquireConnectionLock,
  setExternalApiKey,
  removeConnectionHome,
  connectionHome,
  connectionEnvironment,
  managedCodexOverrides,
  assertManagedHomeConfig,
} from './connection-home.js';
import {
  getConnection,
  deleteConnectionMetadata,
  reportConnectionStatus,
  type ConnectionStatus,
} from './connection-api.js';

type LoginState =
  | 'starting'
  | 'waiting'
  | 'connected'
  | 'failed'
  | 'cancelling'
  | 'confirming'
  | 'cancelled';

export type LoginStatus = {
  state: LoginState;
  verification_url?: string;
  user_code?: string;
  error?: string;
};

type LoginSession = {
  status: LoginStatus;
  child?: ChildProcess;
  cancelled: boolean;
  done?: Promise<void>;
};

const sessions = new Map<string, LoginSession>();
const binary = '/usr/local/bin/codex';
const loginTimeout = 15 * 60 * 1000;

function prepareConnection(id: string) {
  const release = acquireConnectionLock(undefined, id);

  try {
    const home = connectionHome(id, true);
    assertManagedHomeConfig(home);

    return {
      release,
      env: connectionEnvironment(home),
    };
  } catch (error) {
    release();
    throw error;
  }
}

function terminate(child: ChildProcess) {
  child.kill('SIGTERM');

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, 2000);

  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function parseDeviceFlow(output: string): Partial<LoginStatus> {
  const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

  const url = clean.match(
    /https:\/\/auth\.openai\.com\/codex\/device\b/
  )?.[0];

  const code = clean.match(
    /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/
  )?.[0];

  return {
    ...(url ? { verification_url: url } : {}),
    ...(code ? { user_code: code } : {}),
  };
}

async function checkStatus(
  env: NodeJS.ProcessEnv,
): Promise<ConnectionStatus> {
  return new Promise(resolve => {
    const child = spawn(
      binary,
      [...managedCodexOverrides, 'login', 'status'],
      {
        cwd: '/tmp',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
        killSignal: 'SIGKILL',
      },
    );

    let output = '';

    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16384);
    };

    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    child.once('error', () => resolve('unknown'));

    child.once('close', code => {
      if (
        code === 0 &&
        /Logged in using ChatGPT/i.test(output)
      ) {
        resolve('connected');
      } else if (/not logged in/i.test(output)) {
        resolve('unconfigured');
      } else {
        resolve('unknown');
      }
    });
  });
}

export async function startLogin(
  connectionId: string,
): Promise<LoginStatus> {
  const connection = await getConnection(connectionId);
  if(connection.auth_type!=='chatgpt-oauth')throw Error('OAuth operation requires Subscription Connection');
  const id = connection.id;

  const existing = sessions.get(id);

  if (
    existing &&
    ['starting', 'waiting', 'cancelling', 'confirming'].includes(
      existing.status.state,
    )
  ) {
    return { ...existing.status };
  }

  const { release, env } = prepareConnection(id);

  const session: LoginSession = {
    status: { state: 'starting' },
    cancelled: false,
  };

  sessions.set(id, session);

  let child: ChildProcess;

  try {
    child = spawn(
      binary,
      [...managedCodexOverrides, 'login', '--device-auth'],
      {
        cwd: '/tmp',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch {
    release();
    session.status = {
      state: 'failed',
      error: 'Unable to start Codex login',
    };
    return { ...session.status };
  }

  session.child = child;

  let output = '';
  let spawnFailed = false;
  let timedOut = false;

  const collect = (chunk: Buffer) => {
    if (session.cancelled || timedOut) return;

    output = (output + chunk.toString()).slice(-16384);

    const device = parseDeviceFlow(output);

    session.status = {
      ...session.status,
      ...device,
    };

    if (
      session.status.verification_url &&
      session.status.user_code
    ) {
      session.status.state = 'waiting';
    }
  };

  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  child.once('error', () => {
    spawnFailed = true;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    terminate(child);
  }, loginTimeout);

  timer.unref();

  session.done = new Promise<void>(resolve => {
  child.once('close', async code => {
    clearTimeout(timer);
    output = '';
    session.status = { state: 'confirming' };

    try {
      const status = await checkStatus(env);

      await reportConnectionStatus(id, status).catch(() => {
      // Local credential state is authoritative; periodic worker status checks reconcile the API.
      console.error('Unable to publish Connection status');
    });

      if (session.cancelled) {
        session.status = { state: 'cancelled' };
      } else if (
        !spawnFailed &&
        !timedOut &&
        code === 0 &&
        status === 'connected'
      ) {
        session.status = { state: 'connected' };
      } else {
        session.status = {
          state: 'failed',
          error: timedOut
            ? 'Authorization timed out'
            : 'Codex authorization failed',
        };
      }
    } catch {
      session.status = {
        state: 'failed',
        error: 'Unable to confirm authorization status',
      };
    } finally {
      session.child = undefined;
      release();
      resolve();
    }
  });
  });

  return { ...session.status };
}

export function getLoginStatus(
  connectionId: string,
): LoginStatus | null {
  const session = sessions.get(connectionId.toLowerCase());

  return session ? { ...session.status } : null;
}

export function cancelLogin(
  connectionId: string,
): LoginStatus | null {
  const session = sessions.get(connectionId.toLowerCase());

  if (!session) return null;

  if (
    session.child &&
    ['starting', 'waiting'].includes(session.status.state)
  ) {
    session.cancelled = true;
    session.status = { state: 'cancelling' };
    terminate(session.child);
  }

  return { ...session.status };
}

export async function logout(
  connectionId: string,
): Promise<ConnectionStatus> {
  const connection = await getConnection(connectionId);
  if(connection.auth_type!=='chatgpt-oauth')throw Error('OAuth operation requires Subscription Connection');
  const id = connection.id;
  const { release, env } = prepareConnection(id);

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        binary,
        [...managedCodexOverrides, 'logout'],
        {
          cwd: '/tmp',
          env,
          stdio: 'ignore',
          timeout: 30000,
          killSignal: 'SIGKILL',
        },
      );

      child.once('error', reject);

      child.once('close', code => {
        if (code === 0) resolve();
        else reject(new Error('Codex logout failed'));
      });
    });

    const status = await checkStatus(env);

    await reportConnectionStatus(id, status).catch(() => {
      // Local credential state is authoritative; periodic worker status checks reconcile the API.
      console.error('Unable to publish Connection status');
    });
    sessions.delete(id);

    return status;
  } finally {
    release();
  }
}

export function listLoginSessions() {
  return Array.from(
    sessions.entries(),
    ([connection_id, session]) => ({
      connection_id,
      status: { ...session.status },
    }),
  );
}

// Forget terminal sessions only after their final state has reached the API.
export function forgetReportedLoginSession(connectionId: string): void {
  const id = connectionId.toLowerCase();
  const session = sessions.get(id);
  if (session && !session.child &&
      ['connected', 'failed', 'cancelled'].includes(session.status.state)) {
    sessions.delete(id);
  }
}

export async function stopLoginSessions(): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const [id, session] of sessions) {
    if (!session.child) continue;
    cancelLogin(id);
    if (session.done) pending.push(session.done);
  }
  await Promise.all(pending);
}

export async function updateExternalKey(id:string,key?:string):Promise<LoginStatus>{
  const connection=await getConnection(id);
  if(connection.auth_type!=='external-api')throw Error('External API Connection required');
  const release=acquireConnectionLock(undefined,id);
  try{
    setExternalApiKey(connectionHome(id,true),key);
    await reportConnectionStatus(id,'unknown');
    return {state:'connected'};
  }finally{release();}
}

export async function deleteConnection(id:string,commandId:string):Promise<LoginStatus>{
  const release=acquireConnectionLock(undefined,id);
  try{
    await deleteConnectionMetadata(id,commandId);
    try{removeConnectionHome(id);}catch{return {state:'failed',error:'Connection metadata deleted; local home cleanup failed. Operator cleanup required.'};}
    return {state:'connected'};
  }finally{release();}
}
