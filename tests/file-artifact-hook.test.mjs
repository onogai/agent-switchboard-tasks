import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {convertHtml,rewriteArguments} from '../file-artifact-hook.mjs';

const html='<b>Title &amp; facts</b>\n\n<i>Section</i>\n<a href="https://example.com/?a=1&amp;b=2"><b>Source [1]</b></a> &#8364; &lt; 10';
test('minimal Markdown preserves paragraphs, links and literal text',()=>{
  assert.equal(convertHtml(html,'markdown'),'Title & facts\n\nSection\n[Source \\[1\\]](<https://example.com/?a=1&b=2>) € \\< 10');
  assert.equal(convertHtml(html,'text'),'Title & facts\n\nSection\nSource [1] € < 10');
  assert.equal(convertHtml('<h2>Title</h2><p>One<br>Two</p>','markdown'),'Title\n\nOne\nTwo');
});
test('unsupported markup and unsafe URLs fail explicitly',()=>{
  for(const value of ['<script>secret</script>','<a href="javascript:alert(1)">x</a>','<a href="https://example.com">x','</a>','&#0;'])
    assert.throws(()=>convertHtml(value,'markdown'));
});
test('raw and converted references work at any JSON argument value',()=>{
  const args={payload:[{body:'@file:report.html:markdown'},'@file:report.html:text'],text:'@file:report.html',ordinary:'prefix @file:report.html',count:4,'@file:report.html':null};
  const read=name=>{assert.equal(name,'report.html');return html;};
  assert.equal(rewriteArguments(args,read),true);
  assert.equal(args.text,html);
  assert.deepEqual(args.payload,[{body:convertHtml(html,'markdown')},convertHtml(html,'text')]);
  assert.equal(args.ordinary,'prefix @file:report.html');
  assert.equal(args.count,4);
  assert.equal(args['@file:report.html'],null);
  assert.equal(rewriteArguments({text:'hello'},()=>assert.fail('unexpected read')),false);
});
test('invalid references never reach the filesystem',()=>{
  for(const value of ['@file:../../config.toml','@file:/codex/auth.json','@file:.secret.txt','@file:folder/report.html','@file:report.html:unknown','@file:report.txt:markdown','@file:report.html\n','@file:report.html more'])
    assert.throws(()=>rewriteArguments({text:value},()=>assert.fail('unexpected read')));
  assert.throws(()=>rewriteArguments({text:'@file:report.txt'},()=> ''));
  assert.throws(()=>rewriteArguments({text:'@file:report.txt'},()=> '@file:secret.txt'));
  assert.throws(()=>rewriteArguments({text:Array(17).fill('@file:report.txt')},()=> 'x'));
  assert.throws(()=>rewriteArguments({text:Array(5).fill('@file:report.txt')},()=> 'x'.repeat(16384)));
});
test('hook process leaves ordinary MCP calls unchanged and blocks invalid workspace',()=>{
  const script=fileURLToPath(new URL('../file-artifact-hook.mjs',import.meta.url));
  const run=event=>spawnSync(process.execPath,[script],{input:JSON.stringify(event),encoding:'utf8'});
  const base={tool_name:'mcp__switchboard__arbitrary_future_tool',cwd:'/tmp'};
  const ordinary=run({...base,tool_input:{anything:'ordinary'}});
  assert.equal(ordinary.status,0);
  assert.equal(ordinary.stdout,'');
  const denied=run({...base,tool_input:{anything:'@file:report.html'}});
  assert.equal(denied.status,2);
  assert.equal(denied.stdout,'');
  const ignored=run({...base,tool_name:'other',tool_input:{anything:'@file:report.html'}});
  assert.equal(ignored.status,0);
  assert.equal(ignored.stdout,'');
});
