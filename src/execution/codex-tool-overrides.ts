import {spawn} from 'node:child_process';

// Only operator-reviewed native app tools may be requested by a Job.
// This is an exposure allowlist, not a replacement for provider permissions.
const calendarApp='connector_947e0d954944416db111db556030eea6';
const appPrefix='codex_apps.';
const calendarPrefix=appPrefix+'google_calendar.';
const calendarReadTools=new Set(['list_calendars','search_events','read_event']);
export const nativeAppToolNames=[...calendarReadTools].map(name=>calendarPrefix+name);

export function buildCodexToolOverrides(enabledTools:unknown):string[] {
  // Preserve the existing implicit Switchboard MCP configuration for old Jobs,
  // but never enable native Apps unless a Job explicitly requests one.
  if(enabledTools===undefined)return ['-c','features.apps=false'];
  if(!Array.isArray(enabledTools)||!enabledTools.every(t=>typeof t==='string'&&/^[a-zA-Z0-9_.-]+$/.test(t)))
    throw Error('Invalid data.enabled_tools');

  const mcp:string[]=[], calendar=new Set<string>();
  for(const tool of enabledTools as string[]){
    if(!tool.startsWith(appPrefix)){mcp.push(tool);continue;}
    const name=tool.startsWith(calendarPrefix)?tool.slice(calendarPrefix.length):'';
    if(!calendarReadTools.has(name))throw Error('Unsupported native app tool in data.enabled_tools: '+tool);
    calendar.add(name);
  }
  const args=['-c','mcp_servers.switchboard.enabled_tools='+JSON.stringify(mcp)];
  if(!calendar.size)return [...args,'-c','features.apps=false'];

  const app='apps.'+calendarApp;
  args.push(
    '-c','features.apps=true',
    '-c','apps._default.enabled=false',
    '-c','apps._default.destructive_enabled=false',
    '-c',app+'.enabled=true',
    '-c',app+'.destructive_enabled=false',
    '-c',app+'.default_tools_enabled=false',
  );
  for(const name of [...calendar].sort())args.push('-c',app+'.tools.'+name+'.enabled=true');
  return args;
}

// The operator owns this transport; a Job can only select approved tool names.
// No token is written to config, argv, prompts, or persistent Codex home.
export function switchboardMcpRuntime(enabledTools:readonly string[],url:string,token:string):{
  overrides:string[]; env:Record<string,string>
}{
  if(!enabledTools.some(t=>!t.startsWith(appPrefix)))
    return {overrides:['-c','mcp_servers.switchboard.url='+JSON.stringify(url),'-c','mcp_servers.switchboard.enabled=false'],env:{}};
  const endpoint=new URL(url);
  if(!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||endpoint.hash||token.length<32)
    throw Error('Invalid managed Switchboard MCP connection');
  return {
    overrides:[
      '-c','mcp_servers.switchboard.enabled=true',
      '-c','mcp_servers.switchboard.required=true',
      '-c','mcp_servers.switchboard.url='+JSON.stringify(url),
      '-c','mcp_servers.switchboard.bearer_token_env_var="SWITCHBOARD_MCP_TOKEN"',
      '-c','mcp_servers.switchboard.http_headers={"X-Switchboard-Tool-Mode"="direct"}',
      // Preserve operator exclusions, but do not inherit arbitrary parent env
      // into model-reachable shell commands. Apply default secret filtering too.
      '-c','shell_environment_policy.inherit="core"',
      '-c','shell_environment_policy.ignore_default_excludes=false',
    ],
    env:{SWITCHBOARD_MCP_TOKEN:token},
  };
}

type Obj=Record<string,unknown>;
function object(value:unknown):Obj {
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid Codex Apps configuration response');
  return value as Obj;
}

// config/read returns the merged top-level and enabled-plugin Apps policy.
// CLI tables merge recursively; defaults alone cannot revoke explicit grants.
// Refuse to start the model if an inherited grant survives the job overrides.
export function verifyNativeAppPolicy(config:unknown,overrides:readonly string[]):void {
  const cfg=object(config);
  if(object(cfg.features).apps!==true)throw Error('Native Apps not enabled in effective Codex configuration');
  const apps=object(cfg.apps);
  if(object(apps._default).enabled!==false)throw Error('Native Apps default must be disabled');
  const allowed=new Set([...calendarReadTools].filter(name=>
    overrides.includes('apps.'+calendarApp+'.tools.'+name+'.enabled=true')));
  if(!allowed.size)throw Error('Missing requested Calendar tools');
  for(const [id,value] of Object.entries(apps)){
    if(id==='_default')continue;
    const app=object(value);
    if(id!==calendarApp){
      if(app.enabled!==false)throw Error('Conflicting native App configuration; remove explicit App grants from Codex config');
      continue;
    }
    if(app.enabled!==true||app.default_tools_enabled!==false||app.destructive_enabled!==false)
      throw Error('Unsafe or unavailable effective Calendar policy');
    const tools=object(app.tools);
    for(const [name,entry] of Object.entries(tools)){
      const enabled=object(entry).enabled;
      if(enabled===true&&!allowed.has(name))throw Error('Conflicting Calendar tool configuration; remove explicit tool grants from Codex config');
      if(enabled!==true&&enabled!==false&&enabled!==null&&enabled!==undefined)
        throw Error('Invalid effective Calendar tool policy');
    }
    for(const name of allowed)if(object(tools[name]).enabled!==true)
      throw Error('Requested Calendar tool not enabled in effective policy');
  }
  if(!Object.hasOwn(apps,calendarApp))throw Error('Calendar missing from effective Codex policy');
}

type PolicyProbe={binary:string,home:string,cwd:string,deadline:number,signal:AbortSignal,overrides:readonly string[];mcpEnv?:Record<string,string>;processEnv?:NodeJS.ProcessEnv};

// No model turn, credential read, or configuration write. Use Codex's own
// resolver with the exact same cwd and overrides as the upcoming invocation.
export async function preflightNativeAppPolicy({binary,home,cwd,deadline,signal,overrides,mcpEnv,processEnv}:PolicyProbe):Promise<void>{
  if(!overrides.includes('features.apps=true'))return;
  const timeoutMs=Math.min(15000,deadline-Date.now());
  if(signal.aborted||timeoutMs<=0)throw Error('Cancelled before native Apps policy check');
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(binary,[...overrides,'app-server'],{
      cwd,env:processEnv??{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:home,LANG:'C.UTF-8',...mcpEnv},
      stdio:['pipe','pipe','pipe'],detached:true
    });
    let done=false,verified=false,failure:Error|undefined,buffer='',bytes=0,initialized=false;
    const finish=(error?:Error)=>{
      if(done)return;
      done=true;failure=error;verified=!error;
      // This is a short-lived private diagnostics process, never the Runner.
      if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}
      child.stdin.destroy();
    };
    const abort=()=>finish(Error('Cancelled during native Apps policy check'));
    const timer=setTimeout(()=>finish(Error('Native Apps policy check timed out')),timeoutMs);
    const send=(message:unknown)=>child.stdin.write(JSON.stringify(message)+'\n');
    child.stdin.on('error',()=>finish(Error('Native Apps policy check input failed')));
    child.stderr.resume(); // never persist config-server diagnostics or secrets
    child.on('error',()=>finish(Error('Cannot start Codex native Apps policy check')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',(chunk:string)=>{
      if(done)return;
      bytes+=Buffer.byteLength(chunk);
      if(bytes>4*1024*1024){finish(Error('Native Apps policy response exceeded limit'));return;}
      buffer+=chunk;
      let end:number;
      while(!done&&(end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
        if(!line.trim())continue;
        try{
          const reply=object(JSON.parse(line));
          if(reply.id===1){
            if(reply.error||!reply.result||initialized)throw Error('Codex configuration initialization failed');
            initialized=true;
            send({method:'initialized'});
            send({id:2,method:'config/read',params:{cwd,include_layers:false}});
          }else if(reply.id===2){
            if(!initialized||reply.error)throw Error('Codex effective configuration unavailable');
            verifyNativeAppPolicy(object(reply.result).config,overrides);
            finish();
          }
        }catch(e){finish(e instanceof Error&&!(e instanceof SyntaxError)?e:Error('Invalid Codex policy response'));}
      }
    });
    child.on('close',()=>{
      clearTimeout(timer);signal.removeEventListener('abort',abort);
      if(verified)resolve();else reject(failure??Error('Codex exited before native Apps policy was verified'));
    });
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted){abort();return;}
    send({id:1,method:'initialize',params:{clientInfo:{name:'tasks-policy',version:'1.0'},capabilities:{experimentalApi:true}}});
  });
}
