// The host only needs to serve static files. Apply the same policies to the
// first controlled navigation, reloads, offline responses and thread workers.
const scope = self.registration.scope;
const key = 'plume-static-v1@'+scope;
const cdn = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const runtime = scope+'ort-cdn/';
const allowed = new Set(['ort.webgpu.min.js','ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm','ort-wasm-simd-threaded.mjs','ort-wasm-simd-threaded.wasm']);

self.addEventListener('install', event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event=>event.waitUntil(self.clients.claim()));

function withPolicies(response, asset) {
  if (!response || response.status===0 || response.redirected) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy','same-origin');
  headers.set('Cross-Origin-Embedder-Policy','require-corp');
  // Fetch exposes a decoded body. Do not pass the transfer encoding to a new response.
  // The CDN may hide encoding headers from a CORS response. Only forward
  // lengths on uncompressed same-origin data files such as the ONNX model.
  if (asset || headers.has('Content-Encoding')) {
    headers.delete('Content-Encoding');
    headers.delete('Content-Length');
  }
  if (asset && response.ok) {
    headers.set('Content-Type',asset.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
  }
  return new Response(response.body,{headers,status:response.status,statusText:response.statusText});
}

async function respond(request,url) {
  const path=url.origin+url.pathname;
  const page=path===scope || path===scope+'index.html';
  // Use same-origin worker URLs for Emscripten. Only these pinned ORT files
  // can be fetched through the alias. Their real CDN URLs are also the cache keys.
  const asset=path.startsWith(runtime) ? path.slice(runtime.length) : '';
  if (asset && !allowed.has(asset)) return new Response('Unknown runtime file',{status:404});
  const cacheKey=asset ? cdn+asset : page ? scope+'index.html' : request;
  let response;
  try { response=await caches.match(cacheKey,{cacheName:key,ignoreVary:true}); }
  catch { /* Storage can be disabled while the network still works. */ }
  if (!response) {
    response=asset ? await fetch(cdn+asset,{mode:'cors',credentials:'omit',referrerPolicy:'no-referrer'})
      : await fetch(request);
  }
  return withPolicies(response,asset || (/\.(mjs|js|wasm)$/.test(path) ? path : ''));
}

self.addEventListener('fetch',event=>{
  const request=event.request;
  if (request.method!=='GET' || (request.cache==='only-if-cached' && request.mode!=='same-origin')) return;
  // Explicit offline saves must refresh files even when an older shell is
  // already cached. A normal navigation or offline reload still gets COOP/COEP.
  if (request.headers.has('X-Plume-Refresh')) return;
  const url=new URL(request.url);
  if (url.origin!==self.location.origin || !url.href.startsWith(scope)) return;
  event.respondWith(respond(request,url));
});
