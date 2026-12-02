import {queueGate,enabled,enable,disable,queueBlock} from './runtime-gate.js';
const [action,...rest]=process.argv.slice(2);
if(rest.length||!['enable','disable','status'].includes(action)){
  console.error('Usage: node queue-control.js enable|disable|status');process.exit(2);
}
if(action==='enable')enable(queueGate);
if(action==='disable')disable(queueGate);
const block=queueBlock();
console.log('Queue execution:',block?'disabled':'enabled');
if(block)console.log('Reason:',block,'; operator intent:',enabled(queueGate)?'enabled':'paused');
