export async function requestApi(path,body){
  const opts={credentials:'same-origin',cache:'no-store'};
  if(body!==undefined){
    const session=await fetch('/admin/api/session',opts);
    if(!session.ok)throw Error('Manager session unavailable');
    const auth=await session.json();
    if(!auth.authenticated||!auth.csrf_token)throw Error('Sign in to Manager again');
    Object.assign(opts,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':auth.csrf_token},body:JSON.stringify(body)});
  }
  const r=await fetch('api/'+path,opts);
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Error(data.error||'HTTP '+r.status);
  return data;
}
