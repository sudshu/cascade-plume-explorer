// Registration happens before loading ORT, independently of the offline save.
export async function prepareIsolation(log) {
  const next=new URL(location.href);
  const retried=next.searchParams.has('_coi');
  if (retried) {
    next.searchParams.delete('_coi');
    history.replaceState(history.state,'',next.href);
  }
  if (!globalThis.isSecureContext || !navigator.serviceWorker) {
    log('Service workers are unavailable. Use localhost or HTTPS to enable isolation.');
    return {controlled:false};
  }
  const sw=navigator.serviceWorker;
  const scope=new URL('./',document.baseURI).href;
  const script=new URL('sw.js',scope).href;
  const controls=()=>sw.controller?.scriptURL===script;
  let timer,listener,expired=false;
  try {
    if (!controls()) {
      const registered=async()=>{
        await sw.register(script,{scope,updateViaCache:'none'});
        if (controls() || expired) return;
        await new Promise(resolve=>{
          listener=()=>{ if (controls()) resolve(); };
          sw.addEventListener('controllerchange',listener);
          listener();
        });
      };
      await Promise.race([registered(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Service worker activation timed out')),5000);
      })]);
    }
    // The current document predates the new headers. A URL marker also works
    // when session storage is disabled and prevents loops on unsupported browsers.
    if (controls() && !globalThis.crossOriginIsolated && !retried) {
      next.searchParams.set('_coi','1');
      location.replace(next.href);
      return {reloading:true};
    }
  } catch (e) { log('Isolation setup: '+e.message); }
  finally {
    expired=true;
    clearTimeout(timer);
    if (listener) sw.removeEventListener('controllerchange',listener);
  }
  return {controlled:controls()};
}

export function threadCount(limit=8) {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer!=='function' ||
      typeof Worker!=='function' || typeof Atomics==='undefined') return 1;
  try {
    const shared=new WebAssembly.Memory({initial:1,maximum:1,shared:true});
    if (!(shared.buffer instanceof SharedArrayBuffer)) return 1;
  } catch { return 1; }
  const cores=Math.max(1,Math.floor(navigator.hardwareConcurrency || 1));
  return Math.min(8,cores,limit);
}
