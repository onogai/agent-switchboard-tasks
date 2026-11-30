import {executorGate,enabled,enable,disable} from './runtime-gate.js';
const [action,...rest]=process.argv.slice(2);
if(rest.length||!['enable','disable','status'].includes(action)){
  console.error('Usage: node executor-control.js enable|disable|status');process.exit(2);
}
if(action==='enable')enable(executorGate);
if(action==='disable')disable(executorGate);
console.log('Local executor:',enabled(executorGate)?'enabled':'disabled');
