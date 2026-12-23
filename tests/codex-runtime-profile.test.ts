import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codexRuntimeProfile,leanInstructionsFile} from '../src/execution/codex-runtime-profile.js';
import {buildCodexToolOverrides,switchboardMcpRuntime} from '../src/execution/codex-tool-overrides.js';

const expected=[
  'model_instructions_file='+JSON.stringify(leanInstructionsFile),
  'project_doc_max_bytes=0','web_search="disabled"',
  'include_permissions_instructions=false','include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'features.shell_tool=false','features.shell_snapshot=false',
  'features.multi_agent=false','features.multi_agent_v2=false','features.goals=false',
  'features.plugins=false','features.image_generation=false','features.computer_use=false',
  'features.default_mode_request_user_input=false','features.model_catalog_in_context=false',
  'features.skip_host_skill_discovery=true','features.omit_skill_descriptions=true',
  'features.view_image=false','tools.experimental_request_user_input.enabled=false',
  'skills.include_instructions=false','skills.bundled.enabled=false',
];
test('ordinary steps get precisely the Lean runtime overrides, independent of tools',()=>{
  for(const tools of [[],['fixture_read']]){
    const policy=buildCodexToolOverrides(tools);
    const runtime=codexRuntimeProfile(policy);
    assert.equal(runtime.variant,'lean');
    assert.deepEqual(runtime.overrides,expected.flatMap(x=>['-c',x]));
    const composed=[...runtime.overrides,...policy,...switchboardMcpRuntime(tools,'http://mcp:8767/mcp','fixture-token-'.repeat(4)).overrides];
    const keys=composed.filter((_,i)=>i%2===1).map(s=>s.split('=')[0]);
    assert.equal(new Set(keys).size,keys.length);
    assert(!keys.some(k=>k.startsWith('include_environment_context')||k.startsWith('model_reasoning_effort')||k==='model'));
    assert.equal(composed.includes('mcp_servers.switchboard.enabled=false'),!tools.length);
    assert(composed.includes('features.apps=false'));
  }
  assert(leanInstructionsFile.startsWith('/'));
});
test('explicit validated Native Apps policy selects unchanged compatibility runtime',()=>{
  for(const tools of [['codex_apps.google_calendar.search_events'],['fixture_read','codex_apps.google_calendar.list_calendars']]){
    const policy=buildCodexToolOverrides(tools);
    assert.deepEqual(codexRuntimeProfile(policy),{variant:'native-app-compatibility',overrides:[]});
  }
  assert.throws(()=>buildCodexToolOverrides(['codex_apps.google_calendar.create_event']));
});
test('runtime override array is fresh per invocation',()=>{
  const first=codexRuntimeProfile([]);first.overrides.pop();
  assert.deepEqual(codexRuntimeProfile([]).overrides,expected.flatMap(x=>['-c',x]));
});
