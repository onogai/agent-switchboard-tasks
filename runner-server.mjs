import express from 'express';
import { readFileSync } from 'node:fs';
import {runnerGate,enabled as gateEnabled,disable} from './runtime-gate.mjs';
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { runCodex } from './codex-runner.mjs';
const exec=promisify(execFile);
const home=process.env.CODEX_HOME,artifacts=process.env.ARTIFACTS_DIR;
const binary=process.env.CODEX_BIN||'codex';
const token=readFileSync(process.env.RUNNER_TOKEN_FILE,'utf8').trim();
if(!home||!artifacts||token.length<32)throw Error('Invalid runner configuration');
disable(runnerGate);
const enabled=()=>gateEnabled(runnerGate);
let busy=false,active=null,stopping=false,loginUntil=0;
async function readiness(){
  if(stopping)return {ready:false,reason:'stopping'};
  if(busy)return {ready:false,reason:'busy'};
  if(!enabled())return {ready:false,reason:'executor_disabled'};
  if(Date.now()<loginUntil)return {ready:true};
  try{
    await exec(binary,['login','status'],{timeout:5000,maxBuffer:65536,env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_HOME:home}});
    loginUntil=Date.now()+30000;
    return stopping?{ready:false,reason:'stopping'}:busy?{ready:false,reason:'busy'}:!enabled()?{ready:false,reason:'executor_disabled'}:{ready:true};
  }catch{return {ready:false,reason:'codex_login_unavailable'};}
}
const app=express();app.disable('x-powered-by');
app.get('/health',(_q,r)=>r.status(stopping?503:200).json({ok:!stopping}));
app.use((q,r,next)=>{
  const a=Buffer.from(q.get('authorization')||''),b=Buffer.from('Bearer '+token);
  if(a.length!==b.length||!timingSafeEqual(a,b))return r.status(401).json({error:'Unauthorized'});
  next();
});
app.get('/ready',async(_q,r)=>r.json(await readiness()));
const request=z.object({job:z.object({id:z.string().uuid(),retry_count:z.number().int().nonnegative(),data:z.record(z.unknown())}),deadline:z.number().int()});
app.post('/run',express.json({limit:'1mb'}),async(q,r)=>{
  const parsed=request.safeParse(q.body);
  if(!parsed.success)return r.status(400).json({error:'Invalid request'});
  const {job,deadline}=parsed.data;
  if(stopping)return r.status(503).json({error:'Runner stopping'});
  if(!enabled())return r.status(503).json({error:'Runner execution disabled'});
  if(busy)return r.status(409).json({error:'Runner busy'});
  if(deadline<=Date.now()||deadline>Date.now()+3600000)return r.status(400).json({error:'Invalid execution deadline'});
  busy=true;const controller=new AbortController();active=controller;
  r.on('close',()=>{if(!r.writableFinished)controller.abort();});
  try{
    const result=await runCodex({job,deadline,signal:controller.signal,binary,home,artifacts});
    if(!r.destroyed)r.json(result);
  }catch(e){
    console.error('Runner attempt error:',e.message);
    // Unknown state: do not claim a clean failure when artifacts or process state are uncertain.
    if(!r.destroyed)r.status(500).json({error:'Runner attempt state uncertain'});
  }finally{busy=false;active=null;}
});
const server=app.listen(8777,'0.0.0.0');
function stop(){if(stopping)return;stopping=true;active?.abort();server.close(()=>process.exit(0));}
process.on('SIGTERM',stop);process.on('SIGINT',stop);
