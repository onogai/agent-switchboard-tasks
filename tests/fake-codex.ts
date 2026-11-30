#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync } from 'node:fs';
import {join} from 'node:path';
const a=process.argv.slice(2);
if(a[0]==='login'&&a[1]==='status')process.exit(existsSync(join(process.env.CODEX_HOME!,'test-login-ready'))?0:1);
if(a[0]==='mcp'&&a[1]==='list'&&a[2]==='--json'){
  const authorized=existsSync(join(process.env.CODEX_HOME!,'test-mcp-ready'));
  console.log(JSON.stringify([{name:'switchboard',enabled:true,auth_status:authorized?'o_auth':'not_logged_in'}]));
  process.exit(0);
}
const out=a[a.indexOf('--output-last-message')+1];
const prompt=readFileSync(0,'utf8');
if(!prompt.includes('synthetic executor test'))process.exit(2);
const session='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const resume=a.indexOf('resume');
if(prompt.includes('second invocation')&&(resume<0||a[resume+1]!==session))process.exit(3);
const day=join(process.env.CODEX_HOME!,'sessions','2026','11','30');
mkdirSync(day,{recursive:true});
const rollout=join(day,'rollout-2026-11-30T12-30-00-'+session+'.jsonl');
if(!existsSync(rollout))writeFileSync(rollout,JSON.stringify({type:'session_meta',payload:{id:session}})+'\n');
appendFileSync(rollout,JSON.stringify({type:'event_msg',payload:{type:'user_message',message:prompt}})+'\n');
console.log(JSON.stringify({type:'thread.started',thread_id:session}));
if(prompt.includes('hold before settlement'))await new Promise(resolve=>setTimeout(resolve,20000));
if(prompt.includes('hold during DB outage'))await new Promise(resolve=>setTimeout(resolve,60000));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:5,output_tokens:2}}));
writeFileSync(out,JSON.stringify({status:'succeeded',summary:'synthetic success'}));
