#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const a=process.argv.slice(2);
if(a[0]==='login'&&a[1]==='status')process.exit(0);
const out=a[a.indexOf('--output-last-message')+1];
const prompt=readFileSync(0,'utf8');
if(!prompt.includes('synthetic executor test'))process.exit(2);
const session='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const resume=a.indexOf('resume');
if(prompt.includes('second invocation')&&(resume<0||a[resume+1]!==session))process.exit(3);
console.log(JSON.stringify({type:'thread.started',thread_id:session}));
if(prompt.includes('hold before settlement'))await new Promise(resolve=>setTimeout(resolve,20000));
if(prompt.includes('hold during DB outage'))await new Promise(resolve=>setTimeout(resolve,60000));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,cached_input_tokens:5,output_tokens:2}}));
writeFileSync(out,JSON.stringify({status:'succeeded',summary:'synthetic success'}));
