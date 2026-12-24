import {WeatherSlots,sceneParams,weatherBytes} from './gpu-weather.mjs';
import {P} from './kernels.mjs';
import {inputPlanes, memoryPlan, plan} from './plan.mjs';

export async function verifyWeights(weights, manifest) {
  const bytes = ArrayBuffer.isView(weights)
    ? new Uint8Array(weights.buffer, weights.byteOffset, weights.byteLength)
    : new Uint8Array(weights);
  if (bytes.length !== manifest.bytes) throw Error(`Expected ${manifest.bytes} weight bytes, got ${bytes.length}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, n => n.toString(16).padStart(2,'0')).join('');
  if (hex !== manifest.sha256) throw Error('Weight SHA-256 mismatch');
  return bytes;
}

function describe(job) { return job.name+' / '+job.stage; }

async function compile(device, job) {
  const {code} = job, label = describe(job);
  const module = device.createShaderModule({code,label});
  const info = await module.getCompilationInfo?.();
  for (const m of info?.messages ?? []) {
    const where = `${label} WGSL line ${m.lineNum}:${m.linePos}`;
    const message = `${where} ${m.message}\n${code.split('\n')[m.lineNum-1] ?? ''}`;
    if (m.type === 'error') throw Error(message);
    if (m.type === 'warning') console.warn(message);
  }
  try {
    return await device.createComputePipelineAsync({label,layout:'auto',compute:{module,entryPoint:'main'}});
  } catch (e) {
    throw Error(`${label} pipeline: ${e.message}`, {cause:e});
  }
}

async function checked(device, label, work) {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  let result, failure;
  try { result = await work(); } catch (e) { failure = e; }
  const errors = await Promise.all([device.popErrorScope(),device.popErrorScope()]);
  const messages = [failure,...errors].filter(Boolean).map(e => e.message || String(e));
  if (messages.length) throw Error(label+' — '+messages.join('\n'), {cause:failure});
  return result;
}

function allocate(device, graph, manifest, bytes) {
  const u = GPUBufferUsage, read = u.MAP_READ | u.COPY_DST;
  const usage = {
    config:u.UNIFORM | u.COPY_DST, readback:read, readback2:read, times:read, times2:read,
    resolve:u.QUERY_RESOLVE | u.COPY_SRC, y:u.STORAGE | u.COPY_SRC
  };
  const buffers = {};
  for (const [id, {size,group}] of Object.entries(graph.buffers)) {
    if (group==='weather') continue;
    buffers[id] = device.createBuffer({label:id, size, usage:usage[id] ?? (u.STORAGE | u.COPY_DST)});
  }
  const upload = (id, data) => device.queue.writeBuffer(buffers[id],0,data);
  upload('config',graph.config);
  upload('uploadWeights',bytes);
  for (const [name, {weight,bias}] of Object.entries(manifest.layers)) {
    if (weight.shape[2] === 1) {
      // Two 1x1 kernels are tiny. Append the scalar bias as a padded vec4.
      const param = new Uint8Array(weight.bytes+8);
      param.set(bytes.subarray(weight.offset,bias.offset+2));
      upload(name,param);
    } else {
      upload(name+'.bias',bytes.subarray(bias.offset,bias.offset+bias.bytes));
    }
  }
  return buffers;
}

function encode(encoder, jobs, querySet, first) {
  let pass;
  if (!querySet) pass = encoder.beginComputePass({label:jobs[0].name+' … '+jobs.at(-1).name});
  for (const {name,stage,pipeline,group,grid} of jobs) {
    if (querySet) {
      pass = encoder.beginComputePass({label:name+' / '+stage,timestampWrites:{
        querySet,beginningOfPassWriteIndex:first++,endOfPassWriteIndex:first++
      }});
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0,group);
    pass.dispatchWorkgroups(...grid);
    if (querySet) pass.end();
  }
  if (!querySet) pass.end();
}

async function prepare(device, graph, manifest, bytes) {
  const buffers = allocate(device,graph,manifest,bytes);
  const jobs = [...graph.init,...graph.weather,...graph.batches.flat(),...Object.values(graph.turned)];
  const pipelines = new Map();
  for (const j of jobs) if (!pipelines.has(j.code)) pipelines.set(j.code,compile(device,j));
  await Promise.all([...pipelines].map(async ([code,p]) => pipelines.set(code,await p)));

  function bind(job) {
    const {name,stage,grid,io,offset} = job;
    const pipeline = pipelines.get(job.code);
    const entries = io.map((id,binding) => ({binding, resource:{buffer:buffers[id]}}));
    if (offset !== undefined)
      entries.push({binding:entries.length,resource:{buffer:buffers.config,offset,size:16}});
    const group = device.createBindGroup({label:describe(job),layout:pipeline.getBindGroupLayout(0),entries});
    return {name,stage,grid,pipeline,group};
  }
  const encoder = device.createCommandEncoder({label:'Winograd weights'});
  encode(encoder,graph.init.map(bind));
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  buffers.uploadWeights.destroy();
  delete buffers.uploadWeights;
  const batches = graph.batches.map(batch => batch.map(bind));
  const turned = batches.map(batch => batch.map(job =>
    job.name === 'pack' || job.name === 'head' ? bind(graph.turned[job.name]) : job));
  const querySet = graph.queryCount
    ? device.createQuerySet({label:'layer times',type:'timestamp',count:graph.queryCount}) : null;
  // Keep only the three weather pipelines available for re-binding between runs.
  const raw = graph.weather.map(({name,stage,code,io,grid}) =>
    ({name,stage,io,grid,pipeline:pipelines.get(code)}));
  return {buffers,batches,turned,raw,querySet,memory:memoryPlan(graph.buffers)};
}

function uploadScene(queue, buffer, inputs) {
  let offset = 0;
  for (const [key,n] of Object.entries(inputPlanes)) {
    const x = inputs?.[key];
    if (!(x instanceof Float32Array) || x.length !== n*P)
      throw Error(`Expected ${key} as Float32Array(${n*P})`);
    queue.writeBuffer(buffer,offset,x);
    offset += x.byteLength;
  }
}

function timings(buffer, jobs) {
  const stamps = new BigUint64Array(buffer.getMappedRange());
  const result = {};
  jobs.forEach(({name},i) => {
    const ms = Number(stamps[2*i+1] - stamps[2*i])/1e6;
    result[name] = (result[name] ?? 0) + ms;
  });
  return result;
}

// Weather resources belong to one run. Queue writes and complete command sequences
// are submitted synchronously, so a later hour can reuse the same slots and scratch.
function openWeather(device,buffers,raw,hgt) {
  if (!(hgt instanceof Float32Array) || hgt.length!==P) throw Error('runScene needs the grid hgt at open');
  const usage=GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  for (const [label,size] of Object.entries(weatherBytes))
    buffers[label]=device.createBuffer({label,size,usage});
  device.queue.writeBuffer(buffers.terrain,0,hgt);
  const jobs=raw.map(({name,stage,pipeline,grid,io})=>{
    const entries=io.map((id,binding)=>({binding,resource:{buffer:buffers[id]}}));
    const group=device.createBindGroup({label:name,layout:pipeline.getBindGroupLayout(0),entries});
    return {name,stage,pipeline,grid,group};
  });
  return {jobs,slots:new WeatherSlots(device.queue,buffers.weather)};
}

function session(device,{buffers,batches,turned,raw,querySet,memory},health,meta,hgt) {
  const slots=[{read:buffers.readback,times:buffers.times},{read:buffers.readback2,times:buffers.times2}];
  let weather,closed=false,last=null;
  function check() {
    if (closed) throw Error('Plume GPU engine closed');
    if (health.error) throw health.error;
  }
  function releaseWeather() {
    weather=null;
    for (const id of Object.keys(weatherBytes)) {
      buffers[id]?.destroy();
      delete buffers[id];
    }
  }
  function submit(slot,inputs,average,scene) {
    let assembly=0;
    const groups=average ? [...batches,...turned] : [...batches];
    if (scene) {
      const begin=performance.now();
      weather??=openWeather(device,buffers,raw,hgt);
      device.queue.writeBuffer(buffers.sceneConfig,0,sceneParams(meta,scene,weather.slots));
      groups[0]=[...weather.jobs,...groups[0]];
      assembly=performance.now()-begin;
    } else uploadScene(device.queue,buffers.scene,inputs);

    let first=0,encoder;
    for (const [i,jobs] of groups.entries()) {
      health.stage=jobs[0].name+' … '+jobs.at(-1).name;
      encoder??=device.createCommandEncoder({label:health.stage});
      encode(encoder,jobs,querySet,first);
      first+=jobs.length*2;
      if (i===groups.length-1) {
        encoder.copyBufferToBuffer(buffers.y,0,slot.read,0,P*4);
        if (querySet) {
          encoder.resolveQuerySet(querySet,0,first,buffers.resolve,0);
          encoder.copyBufferToBuffer(buffers.resolve,0,slot.times,0,first*8);
        }
      }
      if (!average || i%3!==0) {
        device.queue.submit([encoder.finish()]);
        encoder=null;
      }
    }
    return {assembly,groups};
  }
  async function run(inputs,average,scene) {
    check();
    const slot=slots.find(s=>!s.busy);
    if (!slot) throw Error('Two plume predictions already in flight');
    slot.busy=true;
    const start=performance.now();
    try {
      // Pop both scopes before yielding. Scopes are a device stack shared by both hours.
      device.pushErrorScope('out-of-memory');
      device.pushErrorScope('validation');
      let work,scopes;
      try { work=submit(slot,inputs,average,scene); }
      finally { scopes=[device.popErrorScope(),device.popErrorScope()]; }
      const pending=[...scopes,slot.read.mapAsync(GPUMapMode.READ)];
      if (querySet) pending.push(slot.times.mapAsync(GPUMapMode.READ));
      const results=await Promise.allSettled(pending);
      check();
      for (const result of results) {
        if (result.status==='rejected') throw result.reason;
        if (result.value) throw Error('Plume inference — '+result.value.message);
      }
      if (querySet) last=timings(slot.times,work.groups.flat());
      const y=new Float32Array(slot.read.getMappedRange()).slice();
      if (!y.every(Number.isFinite)) throw Error('head / physical: non-finite plume');
      const {assembly}=work;
      return {y,ms:performance.now()-start-assembly,assembly};
    } catch (e) {
      // A mapping rejection can arrive just before device.lost resolves.
      if (!health.error && (e.name==='OperationError' || e.name==='AbortError'))
        await new Promise(resolve=>setTimeout(resolve,0));
      check();
      throw e;
    } finally {
      slot.read.unmap();
      slot.times?.unmap();
      slot.busy=false;
    }
  }
  return {
    label:'WebGPU',
    run:inputs=>run(inputs,false),
    runAverage:inputs=>run(inputs,true),
    runScene:(scene,{average=false}={})=>run(null,average,scene),
    releaseWeather,
    profile:()=>last && {...last},
    memory:()=>({...memory,weatherAllocated:!!weather,
      resident:memory.resident-(weather ? 0 : memory.weather)}),
    close() {
      if (closed) return;
      closed=true;
      releaseWeather();
      querySet?.destroy();
      for (const buffer of Object.values(buffers)) buffer.destroy();
      device.destroy();
    }
  };
}

export async function openPlumeGPU({weights,manifest,meta,hgt,adapter,profile=false,mode='float'}) {
  adapter ??= await globalThis.navigator?.gpu?.requestAdapter({powerPreference:'high-performance'});
  if (!adapter) throw Error('No WebGPU adapter. Use a secure context with WebGPU enabled.');
  if (!adapter.features.has('shader-f16')) throw Error('Plume GPU requires shader-f16');
  const timed = profile && adapter.features.has('timestamp-query');
  const graph = plan(manifest,meta,timed,mode);
  const bytes = await verifyWeights(weights,manifest);
  const largest = Math.max(...Object.values(graph.buffers).map(b => b.size));
  for (const key of ['maxBufferSize','maxStorageBufferBindingSize']) {
    if (adapter.limits[key] < largest) throw Error(`Need ${key} >= ${largest}`);
  }
  // All buffers and workgroups fit core WebGPU limits. No subgroups or extended limits.
  const requiredFeatures = timed ? ['shader-f16','timestamp-query'] : ['shader-f16'];
  const device = await adapter.requestDevice({label:'Cascade Plume',requiredFeatures});
  const health = {stage:'initialization',error:null};
  device.lost.then(info => {
    health.error = Error(`WebGPU device lost during ${health.stage} (${info.reason}): ${info.message}`);
    health.error.name='GPUDeviceLostError';
  });
  device.addEventListener('uncapturederror', e => {
    health.error ??= Error(`WebGPU ${health.stage}: ${e.error.message}`);
  });
  try {
    const state = await checked(device,'Plume initialization',() => prepare(device,graph,manifest,bytes));
    if (health.error) throw health.error;
    return session(device,state,health,meta,hgt);
  } catch (e) {
    device.destroy();
    throw health.error || e;
  }
}
