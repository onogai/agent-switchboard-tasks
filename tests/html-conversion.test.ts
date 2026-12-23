import {test} from 'node:test';
import assert from 'node:assert/strict';
import {convertHtml} from '../src/execution/html-conversion.js';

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
