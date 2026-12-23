// Process-local overrides only. The validated managed tool policy owns Apps
// and MCP grants; explicit model/effort and retained auth are independent.
export type RuntimeVariant='lean'|'native-app-compatibility';

export const leanInstructionsFile='/etc/codex/lean-instructions.md';

const leanSettings=[
  'model_instructions_file='+JSON.stringify(leanInstructionsFile),
  'project_doc_max_bytes=0',
  'web_search="disabled"',
  'include_permissions_instructions=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'features.shell_tool=false',
  'features.shell_snapshot=false',
  'features.multi_agent=false',
  'features.multi_agent_v2=false',
  'features.goals=false',
  'features.plugins=false',
  'features.image_generation=false',
  'features.computer_use=false',
  'features.default_mode_request_user_input=false',
  'features.model_catalog_in_context=false',
  'features.skip_host_skill_discovery=true',
  'features.omit_skill_descriptions=true',
  'features.view_image=false',
  'tools.experimental_request_user_input.enabled=false',
  'skills.include_instructions=false',
  'skills.bundled.enabled=false',
];
// Retain environment/time settings. Native Apps must keep their existing
// runtime configuration; this is intentional selection, never a retry.
export function codexRuntimeProfile(toolOverrides:readonly string[]):{
  variant:RuntimeVariant; overrides:string[]
}{
  if(toolOverrides.includes('features.apps=true'))
    return {variant:'native-app-compatibility',overrides:[]};
  return {variant:'lean',overrides:leanSettings.flatMap(setting=>['-c',setting])};
}

export function externalProviderOverrides(baseUrl:string,hasApiKey:boolean):string[]{
  const url=new URL(baseUrl);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
    throw Error('Invalid external LLM endpoint');
  const settings=[
    'model_provider="switchboard_external"',
    'model_providers.switchboard_external.name="External API"',
    'model_providers.switchboard_external.base_url='+JSON.stringify(baseUrl),
    'model_providers.switchboard_external.wire_api="responses"',
    'model_providers.switchboard_external.requires_openai_auth=false',
    ...(hasApiKey?['model_providers.switchboard_external.env_key="SWITCHBOARD_LLM_API_KEY"']:[]),
    'shell_environment_policy.inherit="core"',
    'shell_environment_policy.ignore_default_excludes=false',
  ];
  return settings.flatMap(setting=>['-c',setting]);
}
