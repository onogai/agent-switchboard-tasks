import {claimPauseFile,claimBlockReason,resumeClaims,pauseClaims} from './src/tasks/claim-gate.js';
const action=process.argv[2];
if(action==='resume')resumeClaims(claimPauseFile);
else if(action==='pause')pauseClaims(claimPauseFile);
else if(action!=='status'){console.error('Usage: node executor-control.js status|pause|resume');process.exit(2);}
console.log('Job claims:',claimBlockReason()||'enabled');
