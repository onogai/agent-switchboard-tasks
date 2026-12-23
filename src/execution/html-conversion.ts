function decodeEntities(s:string) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi,(whole,entity)=>{
    if(entity[0]==='#'){
      const hex=entity[1].toLowerCase()==='x';
      const n=Number.parseInt(entity.slice(hex?2:1),hex?16:10);
      if(n===0||n>0x10ffff||(n>=0xd800&&n<=0xdfff))throw Error('Invalid HTML entity');
      return String.fromCodePoint(n);
    }
    return ({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '} as Record<string,string>)[entity.toLowerCase()];
  });
}

function markdownLiteral(s:string) {
  return s.replace(/[\\\[\]*_~<>\x60|]/g,'\\$&')
    .replace(/(^|\n)([ \t]*)(#{1,6} |[-+] )/g,'$1$2\\$3')
    .replace(/(^|\n)([ \t]*\d+)([.)] )/g,'$1$2\\$3');
}

// Intentionally not a general HTML parser. Accept a small report/Telegram
// subset, drop decoration, retain line breaks and HTTP(S) links. Reject
// unsupported markup rather than silently discard content.
export function convertHtml(html:string,mode:'markdown'|'text') {
  if(mode!=='markdown'&&mode!=='text')throw Error('Invalid conversion');
  const literal=mode==='markdown'?markdownLiteral:(s:string)=>s;
  const tokens=html.match(/<(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+|</g)||[];
  let out='';let link:{url:string,label:string}|null=null;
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

