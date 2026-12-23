type Json = null | boolean | number | string | Json[] | {[key:string]:Json};
type Refs = Record<string,string>;
const marker = /\[\[URL:\d+\]\]/g;
const reserved = /\[\[URL:/;
function mapStrings(value:Json, fn:(s:string)=>string):Json {
  if(typeof value==='string')return fn(value);
  if(Array.isArray(value))return value.map(v=>mapStrings(v,fn));
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,mapStrings(v,fn)]));
  return value;
}
function isUrl(s:string):boolean {
  if(!/^https?:\/\//i.test(s)||/[\s<>\\]/.test(s))return false;
  try {return !!new URL(s).hostname;} catch {return false;}
}
export function compactWithRefs(data:Json,types:readonly string[]=['url']):{data:Json,refs:Refs} {
  if(types.some(t=>t!=='url'))throw Error('Unsupported reference type');
  const seen=new Map<string,string>();
  const refs:Refs={};
  const compacted=mapStrings(data,s=>{
    if(reserved.test(s))throw Error('Reference marker collision');
    if(!types.includes('url')||!isUrl(s))return s;
    const existing=seen.get(s);
    if(existing!==undefined)return existing;
    const key='[[URL:'+seen.size+']]';
    seen.set(s,key);
    refs[key]=s;
    return key;
  });
  return {data:compacted,refs};
}
function escapeHtml(s:string):string {
  return s.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
export function restoreFromRefs(data:Json,refs:Refs,escape:'none'|'html'='none'):Json {
  if(escape!=='none'&&escape!=='html')throw Error('Unsupported reference escape mode');
  for(const [key,value] of Object.entries(refs)){
    if(!/^\[\[URL:\d+\]\]$/.test(key)||typeof value!=='string'||!isUrl(value)||reserved.test(value))throw Error('Invalid reference dictionary');
  }
  return mapStrings(data,s=>{
    const restored=s.replace(marker,key=>{
      if(!Object.hasOwn(refs,key))throw Error('Unknown reference: '+key);
      return escape==='html'?escapeHtml(refs[key]):refs[key];
    });
    if(reserved.test(restored))throw Error('Malformed reference marker');
    return restored;
  });
}
