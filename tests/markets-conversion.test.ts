import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateDefinition} from '../multi-step-definition.js';
import {executeDefinition} from '../multi-step-execution.js';

const request=JSON.parse(readFileSync(new URL('../../examples/markets-europe-test.json',import.meta.url),'utf8'));
const report='<b>Global Markets</b>\n\nS&amp;P 500 <a href="https://example.com">source</a>';
const expectedMarkdown='Global Markets\n\nS&P 500 [source](<https://example.com>)';
test('Markets v4 reuses one report, converts before delivery and archives the confirmed message ID',async()=>{
  assert.doesNotThrow(()=>validateDefinition(request.definition));
  for(const mode of ['publish','skip','invalid'] as const){
    const calls:{name:string,args:Record<string,unknown>}[]=[];
    const run=executeDefinition(request.definition,request.input,async(name,args)=>{
      calls.push({name,args});
      if(name==='knowledge_notes_read_page')return {content:'Profile'};
      if(name==='knowledge_notes_query_pages')return {items:[],truncated:false};
      if(name==='finance_market_data_get_price_history_batch')return {error_count:0};
      if(name==='telegram_send')return {status:'accepted',message_ids:['137']};
      if(name==='knowledge_notes_create_wiki_page')return {created:true};
      return {};
    },new AbortController().signal,Infinity,async({schema})=>{
      assert(!('archive_markdown' in (schema.properties as object)));
      return {output:{publish:mode!=='skip',reason:'fixture',report_html:mode==='invalid'?'<script>invalid</script>':mode==='skip'?'':report,error:null},usage:{output_tokens:10}};
    },'619bf5cf68d14785b1052550ab37e4f7');
    if(mode==='invalid')await assert.rejects(run,/HTML conversion failed/);
    else await run;
    const sends=calls.filter(c=>c.name==='telegram_send');
    const archives=calls.filter(c=>c.name==='knowledge_notes_create_wiki_page');
    assert.equal(sends.length,mode==='publish'?1:0);
    assert.equal(archives.length,mode==='publish'?1:0);
    if(mode==='publish'){
      assert.equal(sends[0].args.text,'<b>[Multi-step · Europe test v4]</b>\n'+report);
      assert.match(String(archives[0].args.content),/message_id: "137"/);
      assert(String(archives[0].args.content).endsWith(expectedMarkdown));
      assert(calls.indexOf(sends[0])<calls.indexOf(archives[0]));
    }
  }
});
