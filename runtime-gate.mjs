import {existsSync,unlinkSync,writeFileSync} from 'node:fs';
// /tmp is container-local tmpfs, not an installer state/snapshot mount.
export const queueGate='/tmp/switchboard-tasks-claims-enabled';
export const executorGate='/tmp/switchboard-tasks-executor-enabled';
export const runnerGate='/tmp/switchboard-tasks-runner-enabled';
export function enabled(path){return existsSync(path);}
export function disable(path){try{unlinkSync(path);}catch(error){if(error.code!=='ENOENT')throw error;}}
export function enable(path){try{writeFileSync(path,'',{mode:0o600,flag:'wx'});}catch(error){if(error.code!=='EEXIST')throw error;}}
