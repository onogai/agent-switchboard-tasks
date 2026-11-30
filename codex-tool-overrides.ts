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
