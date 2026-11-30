import {requiredEnv,mcpText,parseResponse,readinessSchema,type Payload} from '../contracts.js';
// Disposable E2E only. Separate process + append-only effect outside backup.
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import assert from 'node:assert/strict';
const c=new Client({name:'independent-restore-fixture',version:'1'});
await c.connect(new StreamableHTTPClientTransport(new URL(requiredEnv('MCP_URL')),{requestInit:{headers:{Authorization:'Bearer '+readFileSync(requiredEnv('MCP_TOKEN_FILE'),'utf8').trim()}}}));
const r=await c.callTool({name:'claim_job',arguments:{}});
assert(!r.isError);
const {job}=parseResponse('claim_job',mcpText(r).text);
assert(job);
assert.equal(job.id,process.env.TEST_JOB_ID);
appendFileSync('/effects/counter','effect\n',{mode:0o600});
writeFileSync('/effects/attempt.json',JSON.stringify({id:job.id,retry_count:job.retry_count}),{mode:0o600});
console.log('External worker holds attempt after irreversible synthetic effect');
// Deliberately no settlement: operator stops worker and abandons lease.
setInterval(()=>{},1000);
