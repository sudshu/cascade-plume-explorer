// Pick a checked backend before exposing a plume. Only the chosen model is downloaded.
import {P} from './field.mjs';
import {checkBackend} from './gpu-check.mjs';
import {loadFile} from './loading.mjs';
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

const lost=e=>e?.name==='GPUDeviceLostError' || /device (?:was )?lost/i.test(e?.message);

export class Engine {
  constructor(meta,controlled,query=new URLSearchParams(location.search),{hgt,files={},report=()=>{}}={}) {
    Object.assign(this,{meta,hgt,files,report});
    const local=query.get('runtime')==='local';
    this.dir=runtimeDirectory(local,controlled,document.baseURI);
    this.runtimeHost=new URL(local ? this.dir : cdn).host;
    this.threads=threadCount(query.get('threads')==='1'?1:8);
    this.label='Browser';
    this.failures=[];
    this.candidates=[];
    this.retries=0;
    const ep=query.get('ep');
    if (ep!=='wasm' && navigator.gpu?.requestAdapter) {
      if (ep!=='onnx') this.candidates.push(['plume',1]);
      // ONNX Runtime on the GPU peaks at over 2 GB in WebKit. A phone may close the page. WASM is slower but light.
      const handheld=globalThis.matchMedia?.('(pointer: coarse)').matches;
      if (!handheld || ep==='onnx') this.candidates.push(['onnx',this.threads]);
    }
    if (typeof Worker!=='undefined') {
      if (this.threads>1) this.candidates.push(['worker',this.threads]);
      this.candidates.push(['worker',1]);
    }
    this.candidates.push(['inline',1]);
  }

  async file(name,json=false) {
    const progress=json ? undefined : (_,loaded,total)=>this.report({stage:'download',loaded,total});
    return this.files[name]??=await loadFile('assets/'+name,progress,json);
  }

  async createBackend(kind,threads,adapter) {
    if (kind==='plume') {
      const {openPlumeGPU}=await import('./plume-gpu.mjs');
      return openPlumeGPU({adapter,weights:this.weights,manifest:this.manifest,meta:this.meta,hgt:this.hgt});
    }
    const cfg={dir:this.dir,threads,bytes:this.bytes,meta:this.meta};
    if (kind==='worker') return wasmWorker(cfg);
    return session(await script(this.dir),cfg,kind==='onnx'?'webgpu':'wasm');
  }

  async next() {
    const old=this.backend;
    this.backend=null;
    try { await old?.close(); } catch { /* The device may already be gone. */ }
    while (this.candidates.length) {
      const [kind,threads]=this.candidates.shift();
      let backend;
      try {
        let adapter;
        if (kind==='plume' || kind==='onnx') {
          adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
          if (!adapter) throw Error('No GPU adapter.');
          if (kind==='plume' && !adapter.features.has('shader-f16')) continue;
        }
        if (kind==='plume') {
          [this.weights,this.manifest]=await Promise.all([
            this.file('surface_fp16.bin'),this.file('surface_fp16.json',true)
          ]);
        } else this.bytes??=await this.file('spatial_fp32.onnx');
        const reference=await this.file('gpu_check.json',true);
        this.report({stage:'runtime'});
        backend=await this.createBackend(kind,threads,adapter);
        await checkBackend(backend,this.meta,this.hgt,reference);
        this.backend=backend;
        this.kind=kind;
        const count=backend.threads || threads;
        this.label=kind==='plume' || kind==='onnx' ? 'WebGPU' : 'WASM · '+count+' thread'+(count===1?'':'s');
        return;
      } catch (e) {
        this.failures.push(kind+' · '+e.message);
        try { await backend?.close(); } catch { /* failed self-check */ }
        this.retryLost(kind,threads,e);
      }
    }
    throw Error('Could not run the model. '+this.failures.at(-1));
  }

  async open(bytes) {
    this.bytes=bytes;
    try {
      if (this.candidates[0][0]!=='plume') this.bytes??=await this.file('spatial_fp32.onnx');
      await this.next();
    } catch (cause) {
      throw Error('Could not start the model runtime. Check access to '+this.runtimeHost+
        ' or use a saved copy of the app. '+cause.message,{cause});
    }
  }

  beginRun() { this.retries=0; }
  get defaultPredictions() { return this.label==='WebGPU' ? 2 : 1; }
  releaseWeather() { this.backend?.releaseWeather?.(); }

  retryLost(kind,threads,e) {
    if ((kind==='plume' || kind==='onnx') && lost(e) && this.retries<3) {
      this.retries++;
      this.candidates.unshift([kind,threads]);
    }
  }

  // An hour and a preview can observe the same loss. Only one owns the transition.
  recover(failed,error) {
    if (this.changing) return this.changing;
    if (this.backend!==failed) return;
    this.failures.push(this.kind+' · '+error.message);
    this.retryLost(this.kind,this.kind==='plume'?1:this.threads,error);
    this.changing=this.next().then(()=>{
      this.report({stage:'ready',predictions:this.defaultPredictions});
    },e=>{
      this.report({stage:'error',error:e.message});
      throw e;
    }).finally(()=>{this.changing=null;});
    return this.changing;
  }

  async infer(method,value,options={}) {
    for (;;) {
      if (this.changing) await this.changing;
      options.signal?.throwIfAborted();
      options.previewSignal?.throwIfAborted();
      const backend=this.backend;
      if (!backend) throw Error(this.failures.at(-1) || 'No model session.');
      // Return to the scheduler for CPU assembly and serial ORT dispatch.
      if (method==='runScene' && !backend.runScene) return null;
      try {
        const result=await backend[method](value,options);
        // Count only losses in a row. A phone may lose the GPU each time the app is switched.
        this.retries=0;
        return result;
      } catch (e) {
        options.signal?.throwIfAborted();
        options.previewSignal?.throwIfAborted();
        await this.recover(backend,e);
      }
    }
  }
  run(inputs,options) { return this.infer('run',inputs,options); }
  runScene(scene,options) { return this.infer('runScene',scene,options); }
}
