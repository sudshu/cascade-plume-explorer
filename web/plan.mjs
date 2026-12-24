import {weatherJobs,weatherBytes} from './gpu-weather.mjs';
import {weightShader, inputShader, multiplyShader, outputShader} from './winograd.mjs';
import {
  P, partialCount, packShader, scoreShader, attentionShader, fuseShader, spatialShader, headShader
} from './kernels.mjs';

const ceil = (n,d) => Math.ceil(n/d);
export const inputPlanes = {x_seq:35, aux_seq:14, source_map_effective:1};

// Spatial names are also the keys for timestamps, errors and the weight manifest.
const specs = [
  ['stem.0.conv',199,21,32,3], ['stem.1.conv',199,96,64,3], ['score',199,64,1,1],
  ['encoders.0.0',199,79,128,5], ['encoders.0.4',199,128,128,5],
  ['encoders.1.0',99,128,256,3], ['encoders.1.4',99,256,256,3],
  ['bottleneck.0',49,256,512,3], ['bottleneck.4',49,512,512,3],
  ['upconvs.0',98,512,256,3], ['upconvs.1',198,256,128,3],
  ['decoders.0.0',99,512,256,3], ['decoders.0.4',99,256,256,3],
  ['decoders.1.0',199,256,128,3], ['decoders.1.4',199,128,128,3], ['head',199,128,1,1]
];

export function checkManifest(m, meta) {
  if (m?.format !== 'surface-f16-v1' || m.layout !== 'OIHW' || m.dtype !== 'float16-le' ||
      !/^[0-9a-f]{64}$/.test(m.sha256) || !/^[0-9a-f]{32}$/.test(m.checkpoint_md5) ||
      Object.keys(m.layers ?? {}).length !== specs.length) throw Error('Invalid surface manifest');
  let cursor = 0;
  for (const [name,,ci,co,k] of specs) {
    for (const [key, shape] of [['weight',[co,ci,k,k]], ['bias',[co]]]) {
      const t = m.layers[name]?.[key];
      const size = shape.reduce((n,d) => n*d, 2);
      if (t?.offset !== cursor || t.bytes !== size || JSON.stringify(t.shape) !== JSON.stringify(shape))
        throw Error(`${name}.${key} expected [${shape}] at byte ${cursor}`);
      cursor += size;
    }
  }
  if (m.bytes !== cursor || !Number.isFinite(m.alpha) || !(m.temperature > 0) ||
      !Number.isFinite(m.temperature) || !Number.isFinite(m.output?.mean) || !(m.output.std > 0) ||
      !Number.isFinite(m.output.std) || ['mean','std'].some(k =>
        Math.fround(m.output[k]) !== Math.fround(meta?.output?.[k])))
    throw Error('Model length, attention or physical scale mismatch');
}

export const convolutions = specs.filter(s => s[4] > 1).map(([name,h,inputs,co,k]) => {
  // Pad each of the three 7-plane lag slices separately.
  const ci = inputs === 21 ? 24 : ceil(inputs,4)*4;
  const side = ceil(h,7-k), chunks = k === 5 ? 4 : 1;
  const tiles = side*side/chunks, groups = ceil(tiles,4);
  return {name,h,k,ci,co,side,chunks,tiles,groups};
});

// Aggregate sizes in bytes. The original file is live only in the conversion phase.
export function memoryPlan(buffers) {
  const bytes = {};
  let total = 0;
  for (const {group,size} of Object.values(buffers)) {
    bytes[group] = (bytes[group] || 0) + size;
    total += size;
  }
  const resident=total-bytes.uploadWeights;
  return {...bytes, resident, peak:Math.max(resident,total-bytes.weather)};
}

export function plan(manifest, meta, profile = false, mode = 'float') {
  checkManifest(manifest, meta);
  if (!['half','mixed','float'].includes(mode)) throw Error('Invalid matrix arithmetic mode');
  const buffers = {}, config = [], init = [], batches = [[],[],[]];
  const add = (id, size, group = id) => { buffers[id] = {size, group}; };
  const job = (name, stage, code, io, grid, params) => {
    const item = {name,stage,code,io,grid};
    if (params) {
      item.offset = config.length * 4;
      config.push(...params, ...Array(64-params.length).fill(0)); // 256-byte uniform alignment
    }
    return item;
  };
  add('uploadWeights', manifest.bytes);
  add('scene', 50*P*4);
  // Before the encoder these are [7,32,H,W], [80,H,W] and [5,64,H,W].
  add('skipA', 256*P*2);
  add('skipB', 512*99*99*2);
  add('work', 5*64*P*2);
  add('a', Math.max(...convolutions.map(l => 36*l.groups*4*l.ci*2)));
  add('z', Math.max(...convolutions.map(l => 36*l.groups*4*l.co*2)));
  add('parts', 5*partialCount*4, 'attention');
  add('factors', 5*4, 'attention');
  add('y', P*4);
  add('readback', P*4);
  add('readback2', P*4,'readback');
  const weather=weatherJobs(meta);
  for (const [key,bytes] of Object.entries(weatherBytes)) add(key,bytes,'weather');
  for (const name of ['score','head'])
    add(name, manifest.layers[name].weight.bytes + 8, 'parameters');

  const layers = new Map();
  for (const l of convolutions) {
    const {name,ci,co,k,groups} = l, w = manifest.layers[name].weight;
    add(name, 36*ci*co*2, 'transformedWeights');
    add(name+'.bias', co*2, 'parameters');
    init.push(job(name, 'weights', weightShader(k), ['uploadWeights',name],
      [ceil(ci,8),ceil(co/4,8)], [w.offset/2,w.shape[1],ci,co]));
    layers.set(name, {...l, input:inputShader(k,groups,ci), gemm:multiplyShader(groups,ci,co,mode),
      output:outputShader(k,groups,co,name.startsWith('upconvs'))});
  }

  let batch = batches[0];
  function conv(name, src, dst, from = 0, to = 0) {
    const {h,side,chunks,tiles,groups,ci,co,input,gemm,output} = layers.get(name);
    for (let i = 0; i < chunks; i++) {
      const cfg = [h,side,i*tiles];
      batch.push(
        job(name,'input',input,[src,'a'],[ceil(groups*4,32),ci/8],[...cfg,from/4]),
        job(name,'product',gemm,['a',name,'z'],[ceil(groups,8),co/32,36]),
        job(name,'output',output,['z',name+'.bias',dst],[ceil(groups*4,32),co/8],[...cfg,to/4])
      );
    }
  }
  function spatial(name, src, dst, ci, a, b, pool = false) {
    batch.push(job(name, pool ? 'max' : 'bilinear', spatialShader(a,b,pool), [src,dst],
      [ceil(b,16),ceil(b,8),ci/4], pool ? [ci/4] : undefined));
  }
  const pack = turn => job('pack','input',packShader(meta.normalization,turn),
    ['scene','skipB','skipA'],[partialCount,6]);
  const head = turn => job('head','physical',headShader(manifest.output,turn),
    ['work','head','y'],[partialCount]);

  batch.push(pack(false));
  for (let j = 0; j < 5; j++) conv('stem.0.conv','skipB','skipA',8*j,32*(j+1));
  for (let j = 0; j < 5; j++) conv('stem.1.conv','skipA','work',32*j,64*j);
  batch.push(
    job('attention','score',scoreShader,['work','score','parts'],[partialCount,5]),
    job('attention','softmax',attentionShader(manifest),['parts','factors'],[1]),
    job('attention','fuse',fuseShader,['work','factors','skipB'],[ceil(16*P,128)])
  );

  batch = batches[1];
  conv('encoders.0.0','skipB','work');
  conv('encoders.0.4','work','skipA',0,128);
  spatial('pool.0','skipA','work',128,199,99,true);
  // A full input transform finishes before any output writes to the same map.
  conv('encoders.1.0','work','work');
  conv('encoders.1.4','work','skipB',0,256);
  spatial('pool.1','skipB','work',256,99,49,true);
  conv('bottleneck.0','work','work');
  conv('bottleneck.4','work','work');

  batch = batches[2];
  for (const [i,skip,ci,h] of [[0,'skipB',512,99],[1,'skipA',256,199]]) {
    // z is free until GEMM. The second resize fills the first half of the skip buffer.
    spatial('upsample.'+i,'work','z',ci,(h-1)/2,h-1);
    conv('upconvs.'+i,'z','work');
    spatial('resize.'+i,'work',skip,ci/2,h-1,h);
    conv(`decoders.${i}.0`,skip,'work');
    conv(`decoders.${i}.4`,'work','work');
  }
  batch.push(head(false));
  add('config', config.length*4, 'parameters');
  const queryCount = profile ? 4*batches.flat().length + 2*weather.length : 0; // begin/end, two orientations
  if (queryCount) {
    add('resolve', queryCount*8, 'timestamps');
    add('times', queryCount*8, 'timestamps');
    add('times2', queryCount*8, 'timestamps');
  }
  const turned = {pack:pack(true),head:head(true)};
  return {init,batches,turned,weather,buffers,config:new Uint32Array(config),queryCount};
}
