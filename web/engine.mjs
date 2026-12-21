/** Spatial FP32 from the on-device prototype. One live session and one
 * dispatch at a time, including drag previews. */
import {P} from './field.mjs';
import {threadCount} from './isolation.mjs';

export const cdn='https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
export const runtimeFiles=['ort.webgpu.min.js','ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm'];

export function runtimeDirectory(local,controlled,base) {
  return local ? new URL('ort/',base).href : controlled ? new URL('ort-cdn/',base).href : cdn;
}

async function script(dir) {
  if (globalThis.ort) return globalThis.ort;
  await new Promise((resolve,reject)=>{
    const tag=document.createElement('script');
    tag.src=dir+runtimeFiles[0];
    tag.crossOrigin='anonymous';
    tag.referrerPolicy='no-referrer';
    tag.onload=resolve;
    tag.onerror=()=>reject(Error('Cannot load ONNX Runtime Web. Check the connection or saved app.'));
    document.head.append(tag);
  });
  return globalThis.ort;
}

export async function session(ort,{dir,threads,bytes,meta},ep) {
  ort.env.wasm.wasmPaths=dir;
  ort.env.wasm.numThreads=threads;
  const model=await ort.InferenceSession.create(bytes,{executionProviders:[ep]});
  const {name,std,mean}=meta.output;
  return {
    close:()=>model.release(),
    threads:ort.env.wasm.numThreads,
    async run(inputs) {
      const feeds={};
      for (const [key,shape] of Object.entries(meta.tensors))
        feeds[key]=new ort.Tensor('float32',inputs[key],shape);
      const start=performance.now();
      let output;
      try {
        output=(await model.run(feeds))[name];
        const data=output.getData ? await output.getData() : output.data;
        const ms=performance.now()-start;
        if (data.length!==P) throw Error('Unexpected plume shape.');
        const y=new Float32Array(P);
        for (let i=0;i<P;i++) y[i]=Math.fround(data[i]*Math.fround(std))+Math.fround(mean);
        if (!y.every(Number.isFinite)) throw Error('Invalid model output.');
        return {y,ms};
      } finally {
        output?.dispose?.();
        for (const tensor of Object.values(feeds)) tensor.dispose?.();
      }
    }
  };
}

// Synchronous WASM dispatch can take seconds. Keep it off the map thread.
// A failed multithreaded initialization gets a clean worker for the retry.
async function wasmWorker(config) {
  const worker=new Worker(new URL('./wasm.js',import.meta.url));
  const call=message=>new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('WASM worker timed out.')),120000);
    const done=(fn,arg)=>{clearTimeout(timeout);fn(arg);};
    worker.onmessage=({data})=>data.error ? done(reject,Error(data.error)) : done(resolve,data);
    worker.onerror=e=>done(reject,Error(e.message || 'WASM worker unavailable.'));
    worker.postMessage(message);
  });
  try {
    const {threads}=await call({config});
    return {threads,run:inputs=>call({inputs}),close:()=>worker.terminate()};
  } catch (e) {worker.terminate();throw e;}
}

export class Engine {
  constructor(meta,controlled,query=new URLSearchParams(location.search)) {
    this.meta=meta;
    const local=query.get('runtime')==='local';
    this.dir=runtimeDirectory(local,controlled,document.baseURI);
    this.runtimeHost=new URL(local ? this.dir : cdn).host;
    this.threads=threadCount(query.get('threads')==='1'?1:8);
    this.label='Browser';
    this.candidates=[];
    if (query.get('ep')!=='wasm' && navigator.gpu) this.candidates.push(['WebGPU',this.threads]);
    if (typeof Worker!=='undefined') {
      if (this.threads>1) this.candidates.push(['WASM',this.threads]);
      this.candidates.push(['WASM',1]);
    }
    this.candidates.push(['Inline WASM',1]);
    this.failures=[];
  }
  async next() {
    try { await this.backend?.close(); } catch { /* GPU device loss */ }
    this.backend=null;
    const pair=this.candidates.shift();
    if (!pair) throw Error('Could not run the model. '+this.failures.at(-1));
    const [type,threads]=pair;
    try {
      if (type==='WebGPU' && !await navigator.gpu.requestAdapter()) throw Error('No GPU adapter.');
      const cfg={dir:this.dir,threads,bytes:this.bytes,meta:this.meta};
      this.backend=type==='WASM' ? await wasmWorker(cfg)
        : await session(await script(this.dir),cfg,type==='WebGPU'?'webgpu':'wasm');
      const count=this.backend.threads;
      this.label=type==='WebGPU' ? type : 'WASM · '+count+' thread'+(count===1?'':'s');
    } catch (e) {
      this.failures.push(type+' · '+e.message);
      return this.next();
    }
  }
  async open(bytes) {
    this.bytes=bytes;
    try { await this.next(); }
    catch (cause) {
      throw Error('Could not start the model runtime. Check access to '+this.runtimeHost+
        ' or use a saved copy of the app.',{cause});
    }
  }
  async run(inputs) {
    for (;;) {
      try { return await this.backend.run(inputs); }
      catch (e) {
        this.failures.push(this.label+' · '+e.message);
        await this.next();
      }
    }
  }
}
