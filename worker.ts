import {runExecutor} from './executor.js';
import {createCodexRunner} from './codex-runner.js';
import {startUsageCollector} from './usage-collector.js';
const runner=createCodexRunner();
const stop=startUsageCollector('legacy',process.env.CODEX_HOME!);
try{await runExecutor(runner);}finally{await stop();}
