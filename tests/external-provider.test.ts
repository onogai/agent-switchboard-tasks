import {test} from 'node:test';
import assert from 'node:assert/strict';
import {externalProviderOverrides} from '../src/execution/codex-runtime-profile.js';

test('external provider supports unauthenticated local endpoints',()=>{
  const args=externalProviderOverrides('http://ollama:11434/v1',false);
  assert.ok(args.includes('model_providers.switchboard_external.base_url="http://ollama:11434/v1"'));
  assert.ok(args.includes('model_providers.switchboard_external.wire_api="responses"'));
  assert.ok(args.includes('model_providers.switchboard_external.requires_openai_auth=false'));
  assert.ok(!args.some(a=>a.includes('.env_key=')));
});

test('external provider references an environment key, not its value',()=>{
  const args=externalProviderOverrides('https://api.openai.com/v1',true);
  assert.ok(args.includes('model_providers.switchboard_external.env_key="SWITCHBOARD_LLM_API_KEY"'));
  assert.ok(args.includes('shell_environment_policy.inherit="core"'));
});

test('external provider rejects unsupported URLs and embedded credentials',()=>{
  for(const url of ['file:///tmp/api','http://user:pass@host/v1','http://host/v1?key=secret','http://host/v1#fragment','not a URL'])
    assert.throws(()=>externalProviderOverrides(url,true));
});
