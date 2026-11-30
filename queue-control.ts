import {queueGate,enabled,enable,disable,queueBlock,recoveryBlock,coreBlock,recoverAttempt,recoveryCommand} from './runtime-gate.js';
const [action,...rest]=process.argv.slice(2);
if(action==='recovery-status'&&!rest.length){
  const core=coreBlock();
  if(core)throw Error(core+'; use Core recovery commands');
  // Successful, explicit status for both outcomes. Nonzero exit means an
  // actual error (including Docker/Node failure), never a successful no-op.
  console.log(recoveryBlock()?'required':'none');process.exit(0);
}
if(action==='recover'&&rest.length===1&&rest[0]==='--yes'){
  recoverAttempt();
  console.log('Local recovery acknowledged; operator pauses preserved');
}else{
  if(rest.length||!['enable','disable','status'].includes(action)){
    console.error('Usage: node queue-control.js enable|disable|status; use '+recoveryCommand()+' for recovery');process.exit(2);
  }
  if(action==='enable')enable(queueGate);
  if(action==='disable')disable(queueGate);
}
const block=queueBlock();
console.log('Queue execution:',block?'disabled':'enabled');
if(block)console.log('Reason:',block,'; operator intent:',enabled(queueGate)?'enabled':'paused');
