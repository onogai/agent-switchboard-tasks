// Resolve explicit file references in MCP argument values, never in keys.
// The only filesystem authority is the current Job's private workspace.
import { constants, openSync, fstatSync, readSync, closeSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAX_FILE=16*1024, MAX_EXPANDED=64*1024, MAX_REFS=16;
const REFERENCE=/^@file:([A-Za-z0-9][A-Za-z0-9_-]{0,95}\.(?:html|md|txt|json|csv))(?::(markdown|text))?$/;
const WORKSPACE=/^\/artifacts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/\d+\/workspace$/i;

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi,(whole,entity)=>{
    if(entity[0]==='#'){
      const hex=entity[1].toLowerCase()==='x';
      const n=Number.parseInt(entity.slice(hex?2:1),hex?16:10);
      if(n===0||n>0x10ffff||(n>=0xd800&&n<=0xdfff))throw Error('Invalid HTML entity');
      return String.fromCodePoint(n);
    }
    return {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}[entity.toLowerCase()];
  });
}

function markdownLiteral(s) {
  return s.replace(/[\\\[\]*_~<>\x60|]/g,'\\$&')
    .replace(/(^|\n)([ \t]*)(#{1,6} |[-+] )/g,'$1$2\\$3')
    .replace(/(^|\n)([ \t]*\d+)([.)] )/g,'$1$2\\$3');
}

// Intentionally not a general HTML parser. Accept a small report/Telegram
// subset, drop decoration, retain line breaks and HTTP(S) links. Reject
// unsupported markup rather than silently discard content.
export function convertHtml(html,mode) {
  if(mode!=='markdown'&&mode!=='text')throw Error('Invalid conversion');
  const literal=mode==='markdown'?markdownLiteral:s=>s;
  const tokens=html.match(/<(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+|</g)||[];
  let out='',link=null;
  for(const token of tokens){
    if(!token.startsWith('<')){
      const value=literal(decodeEntities(token));
      if(link)link.label+=value;else out+=value;
    }else if(/^<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote)>$/i.test(token)){
      // Decorative tags do not change report text.
    }else if(/^<br\s*\/?>$|^<\/?(?:p|div|h[1-6]|li|ul|ol)>$/i.test(token)){
      if(link)throw Error('Block within link');
      out+='\n';
    }else if(/^<a\s+href=(?:"[^"]*"|'[^']*')>$/i.test(token)){
      if(link)throw Error('Nested link');
      const url=decodeEntities(token.slice(token.indexOf('=')+2,-2));
      if(!/^https?:\/\//i.test(url)||/[\s<>\\]/.test(url))throw Error('Invalid link');
      new URL(url);
      link={url,label:''};
    }else if(/^<\/a>$/i.test(token)){
      if(!link)throw Error('Unmatched link');
      out+=mode==='markdown'?'['+link.label+'](<'+link.url+'>)':link.label;
      link=null;
    }else{
      throw Error('Unsupported report HTML');
    }
  }
  if(link)throw Error('Unclosed link');
  return out.replace(/\r\n?/g,'\n').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
}

function readArtifact(cwd,name){
  if(typeof cwd!=='string'||!WORKSPACE.test(cwd)||realpathSync(cwd)!==cwd)
    throw Error('Invalid workspace');
  const dir=openSync(cwd,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
    const root='/proc/self/fd/'+dir;
    if(realpathSync(root)!==cwd)throw Error('Invalid workspace');
    const fd=openSync(root+'/'+name,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||st.size<1||st.size>MAX_FILE)throw Error('Invalid artifact');
      const buf=Buffer.alloc(MAX_FILE+1);
      let n=0;
      while(n<buf.length){
        const count=readSync(fd,buf,n,buf.length-n,null);
        if(!count)break;
        n+=count;
      }
      if(n===0||n>MAX_FILE)throw Error('Invalid artifact length');
      return new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n));
    }finally{closeSync(fd);}
  }finally{closeSync(dir);}
}

// Input is JSON-owned. Traverse iteratively; don't interpret keys, embedded
// substrings, or the substituted content as another reference.
export function rewriteArguments(args,read){
  if(!args||typeof args!=='object'||Array.isArray(args))return false;
  let refs=0,bytes=0;
  const stack=[args];
  while(stack.length){
    const parent=stack.pop();
    for(const key of Object.keys(parent)){
      const v=parent[key];
      if(v&&typeof v==='object'){stack.push(v);continue;}
      if(typeof v!=='string'||!v.startsWith('@file:'))continue;
      const m=REFERENCE.exec(v);
      if(!m||m[0]!==v||++refs>MAX_REFS)throw Error('Invalid file reference');
      const [,name,mode]=m;
      if(mode&&!name.endsWith('.html'))throw Error('Conversion requires HTML');
      let content=read(name);
      if(mode)content=convertHtml(content,mode);
      bytes+=Buffer.byteLength(content);
      if(!content.trim()||content.startsWith('@file:')||bytes>MAX_EXPANDED)
        throw Error('Invalid expanded content');
      parent[key]=content;
    }
  }
  return refs>0;
}

function main(){
  try{
    const event=JSON.parse(readFileSync(0,'utf8'));
    if(typeof event.tool_name!=='string'||!event.tool_name.startsWith('mcp__switchboard__'))return;
    const args=event.tool_input;
    if(!rewriteArguments(args,name=>readArtifact(event.cwd,name)))return;
    console.log(JSON.stringify({hookSpecificOutput:{
      hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:args
    }}));
  }catch{
    console.error('File artifact hook: invalid file reference, workspace, report content or conversion');
    process.exitCode=2;
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main();
