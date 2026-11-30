import {readFileSync} from 'node:fs';
import {errorCode} from './contracts.js';
import {isIP} from 'node:net';

// Core 2a259a5d (unchanged allocation contract): postgres_allocation.py NAME and token_urlsafe(48).
const allowed=new Set(['PGHOST','PGPORT','PGDATABASE','PGUSER','PGPASSWORD_FILE']);
function fail(key:string):never{throw new ConfigError('Invalid or missing '+key);};
export class ConfigError extends Error {}
export class QueueError extends Error {}
export function databaseConfig(env:NodeJS.ProcessEnv=process.env,read:(file:string,encoding:'utf8')=>string=readFileSync){
  if(Object.keys(env).some(k=>(k.startsWith('PG')&&!allowed.has(k))||['DATABASE_URL','POSTGRES_URL','POSTGRES_PASSWORD'].includes(k)))fail('inherited database configuration');
  const {PGHOST:host,PGPORT:port,PGDATABASE:database,PGUSER:user,PGPASSWORD_FILE:file}=env;
  if(typeof host!=='string'||host.length>253||(!isIP(host)&&!host.split('.').every(part=>/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part))))fail('PGHOST');
  if(typeof port!=='string'||!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535)fail('PGPORT');
  if(typeof database!=='string'||!/^sb_[a-f0-9]{32}$/.test(database))fail('PGDATABASE');
  if(user!==database)fail('PGUSER');
  if(file!=='/run/secrets/pgpassword')fail('PGPASSWORD_FILE');
  let raw:string;
  try{raw=read(file,'utf8');}catch{fail('PGPASSWORD_FILE');}
  if(typeof raw!=='string'||!/^[A-Za-z0-9_-]{64}\n?$/.test(raw))fail('PGPASSWORD_FILE');
  return {host,port:Number(port),database,user,password:raw.trim(),max:8,connectionTimeoutMillis:3000};
}
export function safeError(error:unknown){
  if(error instanceof QueueError||error instanceof ConfigError)return error.message;
  if(errorCode(error)==='28P01'||errorCode(error)==='28000')return 'PostgreSQL authentication failed; inspect managed allocation';
  if(['ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','57P01','08006','08001','53300'].includes(errorCode(error)??''))return 'PostgreSQL unavailable; check operation outcome before retry';
  return 'Queue operation failed; outcome may be uncertain';
}
