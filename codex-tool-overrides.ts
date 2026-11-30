// Only operator-reviewed native app tools may be requested by a Job.
// This is an exposure allowlist, not a replacement for provider permissions.
const calendarApp='connector_947e0d954944416db111db556030eea6';
const appPrefix='codex_apps.';
const calendarPrefix=appPrefix+'google_calendar.';
const calendarReadTools=new Set(['list_calendars','search_events','read_event']);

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
