import {closeSync,constants,fstatSync,ftruncateSync,lstatSync,mkdirSync,openSync,readFileSync,writeFileSync,unlinkSync,rmSync,type Stats} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {errorCode} from '../common/contracts.js';

export const connectionsRoot='/connections';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const managedCodexOverrides=['-c','default_permissions="tasks-agent"','-c','cli_auth_credentials_store="file"'];
function owned(stat:Stats,mode:number){
  return stat.uid===process.getuid?.()&&stat.gid===process.getgid?.()&&(stat.mode&0o777)===mode;
}
function privateDir(path:string,create=false){
  if(create)try{mkdirSync(path,{mode:0o700});}catch(e){if(errorCode(e)!=='EEXIST')throw e;}
  const st=lstatSync(path);
  if(!st.isDirectory()||!owned(st,0o700))throw Error('Unsafe LLM Connection directory');
}
function privateFile(path:string){
  let st:Stats;
  try{st=lstatSync(path);}catch(e){if(errorCode(e)==='ENOENT')return;throw e;}
  if(!st.isFile()||st.nlink!==1||!owned(st,0o600))throw Error('Unsafe LLM Connection private file');
}
export type ConnectionHome={root:string;codex:string;home:string;config:string;data:string;cache:string;state:string;runtime:string;tmp:string};
// Root is fixed in production. The optional argument is for local unit tests.
export function connectionHome(id:string,create=false,root=connectionsRoot):ConnectionHome{
  if(!uuid.test(id))throw Error('Invalid LLM Connection ID');
  privateDir(root);
  const base=join(root,id.toLowerCase());
  privateDir(base,create);
  const paths={root:base,codex:join(base,'codex'),home:join(base,'home'),config:join(base,'config'),
    data:join(base,'data'),cache:join(base,'cache'),state:join(base,'state'),runtime:join(base,'runtime'),tmp:join(base,'tmp')};
  for(const [name,path] of Object.entries(paths))if(name!=='root')privateDir(path,create);
  for(const name of ['sessions','archived_sessions'])privateDir(join(paths.codex,name),create);
  for(const name of ['auth.json','config.toml'])privateFile(join(paths.codex,name));
  return paths;
}
// Homes are managed OAuth state, not arbitrary Codex configuration. Refuse
// unsupported operator edits rather than silently loading MCP/providers/hooks.
export function assertManagedHomeConfig(home:ConnectionHome){
  let raw:string;
  try{
    const path=join(home.codex,'config.toml');privateFile(path);
    if(lstatSync(path).size>16384)throw Error('Unsupported LLM Connection config');
    raw=readFileSync(path,'utf8');
  }catch(e){if(errorCode(e)==='ENOENT')return;throw e;}
  const lines=raw.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#'));
  if(lines.length>1||lines.some(s=>!/^cli_auth_credentials_store\s*=\s*["']file["']\s*(?:#.*)?$/.test(s)))
    throw Error('Unsupported LLM Connection config; keep only managed file credential storage');
}
export function connectionEnvironment(home:ConnectionHome,mcpEnv:Record<string,string>={}):NodeJS.ProcessEnv{
  return {PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:home.home,CODEX_HOME:home.codex,
    XDG_CONFIG_HOME:home.config,XDG_DATA_HOME:home.data,XDG_CACHE_HOME:home.cache,XDG_STATE_HOME:home.state,
    XDG_RUNTIME_DIR:home.runtime,TMPDIR:home.tmp,
    ...(mcpEnv.SWITCHBOARD_MCP_TOKEN?{SWITCHBOARD_MCP_TOKEN:mcpEnv.SWITCHBOARD_MCP_TOKEN}:{})};
}
// Linux flock locks the open file description, shared with the short-lived
// flock child. The parent's FD remains open until worker/maintenance exits.
export function acquireConnectionLock(root=connectionsRoot,id?:string){
  if(id!==undefined&&!uuid.test(id))throw Error('Invalid LLM Connection ID');
  privateDir(root);
  const fd=openSync(join(root,id===undefined?'worker.lock':id.toLowerCase()+'.lock'),constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try{
    const st=fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||!owned(st,0o600))throw Error('Unsafe LLM Connection lock');
    const result=spawnSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','pipe',fd]});
    if(result.status!==0)throw Error('LLM Connections busy or lock unavailable');
    return ()=>closeSync(fd);
  }catch(e){closeSync(fd);throw e;}
}

export function readExternalApiKey(home:ConnectionHome):string|undefined{
  const path=join(home.root,'api-key');
  try{
    privateFile(path);
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||!owned(st,0o600)||st.size>8192)throw Error('Unsafe API key file');
      return readFileSync(fd,'utf8');
    }finally{closeSync(fd);}
  }catch(e){if(errorCode(e)==='ENOENT')return;throw e;}
}
export function setExternalApiKey(home:ConnectionHome,key?:string){
  const path=join(home.root,'api-key');
  privateFile(path);
  if(key===undefined){try{unlinkSync(path);}catch(e){if(errorCode(e)!=='ENOENT')throw e;}return;}
  if(!key||Buffer.byteLength(key)>8192||/[\r\n\x00]/.test(key))throw Error('Invalid API key');
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
    const st=fstatSync(fd);
    if(!st.isFile()||st.nlink!==1||!owned(st,0o600))throw Error('Unsafe API key file');
    writeFileSync(fd,key);
    ftruncateSync(fd,Buffer.byteLength(key));
  }finally{closeSync(fd);}
}

export function removeConnectionHome(id:string,root=connectionsRoot){
  if(!uuid.test(id))throw Error('Invalid LLM Connection ID');
  privateDir(root);
  const path=join(root,id.toLowerCase());
  try{privateDir(path);}catch(e){if(errorCode(e)==='ENOENT')return;throw e;}
  rmSync(path,{recursive:true,force:true});
}
