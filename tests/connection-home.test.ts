import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync,symlinkSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {connectionHome,connectionEnvironment,acquireConnectionLock,assertManagedHomeConfig} from '../src/connections/connection-home.js';

test('private Connection paths and process environment are independent; lock is exclusive',()=>{
  const root=mkdtempSync(join(tmpdir(),'connections-'));
  const a='11111111-2222-4333-8444-555555555555',b='11111111-2222-4333-8444-555555555556';
  try{
    const first=connectionHome(a,true,root),second=connectionHome(b,true,root);
    const env=connectionEnvironment(first,{SWITCHBOARD_MCP_TOKEN:'fixture',OPENAI_API_KEY:'unexpected'});
    assert.equal(env.CODEX_HOME,first.codex);assert.notEqual(env.CODEX_HOME,connectionEnvironment(second).CODEX_HOME);
    assert.equal(env.HOME,first.home);assert.equal(env.SWITCHBOARD_MCP_TOKEN,'fixture');assert.equal(env.OPENAI_API_KEY,undefined);
    assert.equal(env.TMPDIR,first.tmp);assert(!Object.values(env).includes(second.codex));
    assertManagedHomeConfig(first);
    writeFileSync(join(first.codex,'config.toml'),'cli_auth_credentials_store = "file"\n',{mode:0o600});assertManagedHomeConfig(first);
    writeFileSync(join(first.codex,'config.toml'),'[mcp_servers.unmanaged]\ncommand="sh"\n');assert.throws(()=>assertManagedHomeConfig(first),/Unsupported/);
    const release=acquireConnectionLock(root);try{assert.throws(()=>acquireConnectionLock(root),/busy/);}finally{release();}
    acquireConnectionLock(root)();
    assert.throws(()=>connectionHome('../bad',true,root),/Invalid/);
    chmodSync(second.home,0o755);assert.throws(()=>connectionHome(b,false,root),/Unsafe/);chmodSync(second.home,0o700);
    symlinkSync(join(first.codex,'config.toml'),join(second.codex,'config.toml'));assert.throws(()=>connectionHome(b,false,root),/Unsafe/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
