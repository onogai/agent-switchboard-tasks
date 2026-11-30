import {errorCode} from './contracts.js';
import {existsSync,unlinkSync,writeFileSync} from 'node:fs';
// /tmp is container-local tmpfs, not an installer state/snapshot mount.
export const queueGate='/tmp/switchboard-tasks-claims-enabled';
export const executorGate='/tmp/switchboard-tasks-executor-enabled';
export const runnerGate='/tmp/switchboard-tasks-runner-enabled';
export function enabled(path:string){return existsSync(path);}
export function disable(path:string){try{unlinkSync(path);}catch(error){if(errorCode(error)!=='ENOENT')throw error;}}
export function enable(path:string){try{writeFileSync(path,'',{mode:0o600,flag:'wx'});}catch(error){if(errorCode(error)!=='EEXIST')throw error;}}
