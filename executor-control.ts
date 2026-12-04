import {executionGate,executionBlock,enable,disable} from './runtime-gate.js';
const action=process.argv[2];
if(action==='enable')enable(executionGate);
else if(action==='disable')disable(executionGate);
else if(action!=='status'){console.error('Usage: node executor-control.js status|enable|disable');process.exit(2);}
console.log('Execution:',executionBlock()||'enabled');
