// Operator-only interactive helper; callback codes never appear in command arguments.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {executorGate,enabled,enable,disable} from './runtime-gate.js';
import {Writable} from 'node:stream';

const [action,url,...rest]=process.argv.slice(2);
const home=process.env.CODEX_HOME;
if(!home||rest.length)throw Error('Invalid arguments or missing CODEX_HOME');
const flag=executorGate;
const binary=process.env.CODEX_BIN||'codex';
function cli(args:string[]):Promise<number>{
  return new Promise<number>((resolve,reject)=>{
    const p=spawn(binary,args,{stdio:'inherit'});
    p.once('error',reject);p.once('close',code=>resolve(code??1));
  });
}
async function oauth(args:string[]):Promise<number>{
  if(!process.stdin.isTTY)throw Error('Run with an interactive terminal (docker exec -it)');
  const p=spawn(binary,args,{stdio:['ignore','pipe','pipe']});
  const abort=new AbortController();
  let muted=false;
  const output=Object.assign(new Writable({write(chunk,_encoding,done){if(!muted)process.stdout.write(chunk);done();}}),{isTTY:true,columns:process.stdout.columns||80});
  const rl=createInterface({input:process.stdin,output,terminal:true,historySize:0});
  let seen=new Set<string>(), pending=Promise.resolve(), closed=false;
  const onLine=(line:string)=>{
    // OAuth client prints a URL with redirect_uri and state. Use the exact listener
    // for this attempt instead of relying on a fixed port.
    const candidate=line.trim();
    let authorization,redirect;
    try{
      authorization=new URL(candidate);
      redirect=new URL(authorization.searchParams.get('redirect_uri')||'');
      if(authorization.protocol!=='https:'||redirect.protocol!=='http:'||redirect.hostname!=='127.0.0.1'||redirect.pathname!=='/callback'||!redirect.port||!authorization.searchParams.get('state'))return;
    }catch{return;}
    if(seen.has(candidate))return;seen.add(candidate);
    pending=pending.then(async()=>{
      if(closed)return;
      for(;;){
        // Do not echo/persist codes in a terminal history. Disable readline output
        // only while it reads the secret; the prompt is printed explicitly.
        process.stdout.write('\nOpen the authorization link above, then paste the redirected localhost URL here (input hidden):\n');
        muted=true;
        let raw;
        try{raw=await rl.question('',{signal:abort.signal});}finally{muted=false;process.stdout.write('\n');}
        let cb;
        try{
          cb=new URL(raw.trim());
          if(cb.origin!==redirect.origin||cb.pathname!==redirect.pathname||cb.searchParams.get('state')!==authorization.searchParams.get('state')||(!cb.searchParams.has('code')&&!cb.searchParams.has('error')))throw Error();
        }catch{console.error('Callback does not match the active authorization. Try again.');continue;}
        try{
          const response=await fetch(cb,{redirect:'manual',signal:AbortSignal.timeout(10000)});
          console.log('Callback HTTP:',response.status);
          if(response.ok||response.status>=300&&response.status<400)return;
        }catch{console.error('Callback listener unavailable. Check that authorization is still running.');}
      }
    }).catch(e=>{if(!closed){console.error('OAuth callback helper failed:',e instanceof Error?e.name:'Error');p.kill('SIGTERM');}});
  };
  for(const stream of [p.stdout,p.stderr]){
    let buffered='';
    stream.setEncoding('utf8');stream.on('data',chunk=>{
      (stream===p.stdout?process.stdout:process.stderr).write(chunk);
      buffered+=chunk;
      let n;while((n=buffered.indexOf('\n'))>=0){onLine(buffered.slice(0,n));buffered=buffered.slice(n+1);}
    });
  }
  const stop=()=>p.kill('SIGTERM');
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  rl.on('SIGINT',stop);
  try{return await new Promise<number>((resolve,reject)=>{p.once('error',reject);p.once('close',code=>resolve(code??1));});}
  finally{closed=true;abort.abort();rl.close();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
let code=0;
switch(action){
  case 'codex': code=await cli(['login','--device-auth']);break;
  case 'mcp':
    if(url){const u=new URL(url);if(u.protocol!=='https:'||u.username||u.password||u.hash||u.search)throw Error('Use a credential-free HTTPS endpoint');}
    code=await oauth(url?['mcp','add','switchboard','--url',url]:['mcp','login','switchboard']);break;
  case 'status':
    code=await cli(['login','status']);await cli(['mcp','list']);console.log('Automatic executor:',enabled(flag)?'enabled':'disabled');break;
  case 'enable':
    code=await cli(['login','status']);if(code===0){enable(flag);console.log('Automatic executor enabled');}break;
  case 'disable':
    disable(flag);console.log('Automatic executor disabled; active execution may finish');break;
  default: console.error('Usage: node auth.js codex | mcp [HTTPS_URL] | status | enable | disable');code=2;
}
process.exitCode=code;
