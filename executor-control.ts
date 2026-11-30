import {executorGate,enabled,enable,disable,workerBlock,recoveryCommand} from './runtime-gate.js';
const [action,...rest]=process.argv.slice(2);
if(rest.length||!['enable','disable','status'].includes(action)){
  console.error('Usage: node executor-control.js enable|disable|status; use '+recoveryCommand()+' for recovery');process.exit(2);
}
if(action==='enable')enable(executorGate);
if(action==='disable')disable(executorGate);
const block=workerBlock();
console.log('Local executor:',block?'disabled':'enabled');
if(block)console.log('Reason:',block,'; operator intent:',enabled(executorGate)?'enabled':'paused');
