import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildCodexToolOverrides} from '../codex-tool-overrides.js';

const app='apps.connector_947e0d954944416db111db556030eea6';
test('legacy jobs keep MCP defaults and disable native apps',()=>{
  assert.deepEqual(buildCodexToolOverrides(undefined),['-c','features.apps=false']);
  assert.deepEqual(buildCodexToolOverrides(['rss_get_headlines']),['-c','mcp_servers.switchboard.enabled_tools=["rss_get_headlines"]','-c','features.apps=false']);
});
test('calendar jobs only enable requested read operations',()=>{
  const args=buildCodexToolOverrides(['telegram_send','codex_apps.google_calendar.search_events','codex_apps.google_calendar.search_events']);
  assert.deepEqual(args,[
    '-c','mcp_servers.switchboard.enabled_tools=["telegram_send"]',
    '-c','features.apps=true',
    '-c','apps._default.enabled=false',
    '-c','apps._default.destructive_enabled=false',
    '-c',app+'.enabled=true',
    '-c',app+'.destructive_enabled=false',
    '-c',app+'.default_tools_enabled=false',
    '-c',app+'.tools.search_events.enabled=true',
  ]);
});
test('calendar-only job does not expose Switchboard tools',()=>{
  assert.ok(buildCodexToolOverrides(['codex_apps.google_calendar.list_calendars']).includes('mcp_servers.switchboard.enabled_tools=[]'));
});
test('invalid or unsupported app requests fail closed',()=>{
  for(const value of [null,'foo',[1],['bad=1'],['codex_apps.google_calendar.create_event'],['codex_apps.github.search'],['codex_apps.google_calendar.search_events.extra']])
    assert.throws(()=>buildCodexToolOverrides(value));
});
