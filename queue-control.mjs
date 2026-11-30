import {queueGate,enabled,enable,disable} from './runtime-gate.mjs';
const [action,...rest]=process.argv.slice(2);
if(rest.length||!['enable','disable','status'].includes(action)){
  console.error('Usage: node queue-control.mjs enable|disable|status');process.exit(2);
}
if(action==='enable'){
  const response=await fetch('http://127.0.0.1:8776/health',{signal:AbortSignal.timeout(5000)});
  if(!response.ok)throw Error('Queue not healthy; claims remain disabled');
  enable(queueGate);
}
if(action==='disable')disable(queueGate);
console.log('Queue execution:',enabled(queueGate)?'enabled':'disabled');
