import {multiStepGate,multiStepBlock,enable,disable} from './runtime-gate.js';
const action=process.argv[2];
if(action==='enable')enable(multiStepGate);
else if(action==='disable')disable(multiStepGate);
else if(action!=='status'){console.error('Usage: node multi-step-control.js status|enable|disable');process.exit(2);}
console.log('Multi-step execution:',multiStepBlock()||'enabled');
