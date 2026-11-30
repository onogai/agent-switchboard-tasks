import {executorGate,enabled,enable,disable} from './runtime-gate.mjs';
const [action,...rest]=process.argv.slice(2);
if(rest.length||!['enable','disable','status'].includes(action)){
  console.error('Usage: node executor-control.mjs enable|disable|status');process.exit(2);
}
if(action==='enable')enable(executorGate);
if(action==='disable')disable(executorGate);
console.log('Local executor:',enabled(executorGate)?'enabled':'disabled');
