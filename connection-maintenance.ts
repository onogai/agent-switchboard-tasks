import {spawnSync} from 'node:child_process';
import {acquireConnectionLock,connectionHome,connectionEnvironment,managedCodexOverrides,assertManagedHomeConfig} from './src/connections/connection-home.js';
import {getConnection,reportConnectionStatus,type ConnectionStatus} from './src/connections/connection-api.js';
import {StepError} from './src/tasks/definition.js';

process.umask(0o077);
const [id,action,...extra]=process.argv.slice(2);
if(!id||!['login','status','logout'].includes(action)||extra.length){
  console.error('Usage: node connection-maintenance.js <connection UUID> login|status|logout');
  process.exit(2);
}
let release:(()=>void)|undefined;
try{
  const connection=await getConnection(id);
  release=acquireConnectionLock(undefined,connection.id);
  const home=connectionHome(connection.id,true);
  assertManagedHomeConfig(home);
  const env=connectionEnvironment(home);
  let status:ConnectionStatus='unknown';
  if(action==='login'){
    // The operator sees the device flow directly in the disposable terminal.
    const result=spawnSync('/usr/local/bin/codex',[...managedCodexOverrides,'login','--device-auth'],{cwd:'/tmp',env,stdio:'inherit'});
    if(result.status!==0){await reportConnectionStatus(id,'unavailable');throw Error('Connection login failed or interrupted');}
  }else if(action==='logout'){
    const result=spawnSync('/usr/local/bin/codex',[...managedCodexOverrides,'logout'],{cwd:'/tmp',env,stdio:['ignore','ignore','ignore'],timeout:30000});
    if(result.status!==0){await reportConnectionStatus(id,'unknown');throw Error('Connection logout failed or interrupted');}
  }
  const check=spawnSync('/usr/local/bin/codex',[...managedCodexOverrides,'login','status'],{cwd:'/tmp',env,encoding:'utf8',timeout:30000,maxBuffer:16384});
  if(check.status===0&&/Logged in using ChatGPT/i.test(check.stdout+check.stderr))status='connected';
  else if(check.status!==null&&/not logged in/i.test(check.stdout+check.stderr))status='unconfigured';
  await reportConnectionStatus(id,status);
  console.log('Connection status:',status);
  if(action==='login'&&status!=='connected')process.exitCode=1;
  if(action==='logout'&&status!=='unconfigured')process.exitCode=1;
}catch(e){console.error(e instanceof StepError?e.message:e instanceof Error&&/^(LLM Connections busy|Unsafe LLM Connection|Connection login|Connection logout)/.test(e.message)?e.message:'Connection maintenance failed');process.exitCode=1;}
finally{release?.();}
