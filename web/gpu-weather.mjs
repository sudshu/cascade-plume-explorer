// Only six full maps enter the network. The other hours supply sampled trajectory winds.
import {P,N,ladder,puffSteps} from './field.mjs';
import {f32} from './winograd.mjs';

const slots=28, steps=14, groups=Math.ceil(P/128), hourSize=6*P;
const paramSize=12+2*steps*12;

export function mantissaInverse(d) {
  return Math.fround(2**Math.floor(Math.log2(d))/d);
}

export class WeatherSlots {
  constructor(queue,buffer,capacity=slots) {
    this.queue=queue;
    this.buffer=buffer;
    this.capacity=capacity;
    this.entries=new Map();
  }
  use(fields) {
    const entries=this.entries;
    let slot=entries.get(fields);
    if (slot!==undefined) {
      entries.delete(fields);
    } else {
      if (fields?.length!==6 || !fields.every(a=>a instanceof Float32Array && a.length===P))
        throw Error('Expected six full weather fields');
      slot=entries.size;
      if (slot===this.capacity) {
        const oldest=entries.keys().next().value;
        slot=entries.get(oldest);
        entries.delete(oldest);
      }
      fields.forEach((a,c)=>this.queue.writeBuffer(this.buffer,4*(slot*hourSize+c*P),a));
    }
    entries.set(fields,slot);
    return slot;
  }
}

// Slot offsets and pixel indices are exact integers in f32. Puffs start on a vec4 boundary.
export function sceneParams(meta,{hour,weather,source},cache) {
  if (!Number.isInteger(source) || source<0 || source>=P) throw Error('Source outside grid');
  for (const h of ladder(hour)) if (!weather.has(h)) throw Error('Missing HRRR hour '+h);
  const cfg=new Float32Array(paramSize);
  const {history_lag_hours:lags,aux_history_lag_hours:aux}=meta.normalization;
  [...lags,aux[0]].forEach((d,i)=>{cfg[i]=hourSize*cache.use(weather.get(hour-d));});
  cfg[6]=source;
  for (const [i,d] of aux.entries()) {
    const path=puffSteps(meta,weather,source,hour-d);
    cfg[8+i]=path.length;
    path.forEach(({cx,cy,ux,uy,down,cross,shift,a,b},j)=>{
      cfg.set([cx,cy,ux,uy,down,cross,shift,0,a,b,mantissaInverse(down),mantissaInverse(cross)],
        12+12*(i*steps+j));
    });
  }
  return cfg;
}

// A rounded reciprocal changes dozens of f16 inputs per frame. For normal weather
// values and positive widths, the 24-bit quotient estimate is at most one off.
// The high bits of the two products cancel, so the low 32 bits give the exact
// signed remainder. Use it to round the quotient before restoring sign and exponent.
const division=`
fn divide(x:f32, d:f32, inv:f32) -> f32 {
  if (x==0.0) { return x; }
  let numerator=bitcast<u32>(x);
  let denominator=bitcast<u32>(d);
  let a=(numerator&0x7fffffu)|0x800000u;
  let b=(denominator&0x7fffffu)|0x800000u;
  let shift=u32(a<b);
  let guess=u32(f32(a)*select(inv,2.0*inv,a<b));
  let r=bitcast<i32>((a<<(23u+shift))-guess*b);
  let q=guess+u32(select(0,sign(r),abs(r)>i32(b>>1u)));
  let exponent=(numerator>>23u)+126u-(denominator>>23u)-shift;
  return bitcast<f32>((exponent<<23u)+q);
}`;

const maximum=`
var<workgroup> peaks: array<vec2f,128>;
fn reduce(lane: u32, value: vec2f) {
  peaks[lane] = value;
  workgroupBarrier();
  for (var n=64u; n>0u; n/=2u) {
    if (lane<n) { peaks[lane] = max(peaks[lane],peaks[lane+n]); }
    workgroupBarrier();
  }
}`;

const gaussian=`
@group(0) @binding(0) var<storage, read> cfg: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> fields: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> partials: array<vec2f>;
${division}
${maximum}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) lane: u32) {
  var trail=vec2f(0);
  if (g.x < ${P}u) {
    let p=vec2f(f32(g.x%${N}u), f32(g.x/${N}u));
    let count=u32(cfg[2][g.y]);
    var base=0.0;
    // A one-ulp drift in the global maximum can change half rounding across the plume.
    var correction=vec2f(0);
    for (var j=0u; j<count; j++) {
      let k=3u+3u*(g.y*${steps}u+j);
      let center=cfg[k];
      let shape=cfg[k+1u];
      let d=p-center.xy;
      let along=d.x*center.z+d.y*center.w;
      let across=d.y*center.z-d.x*center.w;
      let weights=cfg[k+2u];
      let v=vec2f(divide(along-shape.z,shape.x,weights.z),divide(across,shape.y,weights.w));
      let puff=exp(-0.5*dot(v,v));
      if (j==0u) { base=puff; }
      else {
        let delta=weights.xy*puff-correction;
        let updated=trail+delta;
        correction=(updated-trail)-delta;
        trail=updated;
      }
    }
    fields[g.y*${P}u+g.x]=vec4f(base,trail,0);
  }
  reduce(lane,trail);
  if (lane==0u) { partials[g.y*${groups}u+g.x/128u]=peaks[0]; }
}`;

const maxTrail=`
@group(0) @binding(0) var<storage, read> partials: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> result: array<vec2f>;
${maximum}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) lane: u32) {
  var v=vec2f(0);
  for (var i=lane; i<${groups}u; i+=128u) { v=max(v,partials[g.y*${groups}u+i]); }
  reduce(lane,v);
  if (lane==0u) { result[g.y]=select(vec2f(1),peaks[0],peaks[0]>vec2f(1e-12)); }
}`;

// Fill the standard 50 planes once. Both orientations then use the original pack shader.
function pack({normalization:s,specs}) {
  const pair=key=>'vec2f('+specs.map(p=>f32(p[key])).join(', ')+')';
  const baseWeight='vec2f('+specs.map(p=>f32(1-p.blend_trail)).join(', ')+')';
  const channels=(raw,mean,std)=>raw.map((v,c)=>
    `  dst[start+${c*P}u]=divide(${v} - (${f32(mean[c])}),${f32(std[c])},${f32(mantissaInverse(std[c]))});`).join('\n');
  const load=c=>`met[offset+${c*P}u]`;
  return `
@group(0) @binding(0) var<storage, read> cfg: array<f32>;
@group(0) @binding(1) var<storage, read> met: array<f32>;
@group(0) @binding(2) var<storage, read> hgt: array<f32>;
@group(0) @binding(3) var<storage, read> fields: array<vec4f>;
@group(0) @binding(4) var<storage, read> peaks: array<vec2f>;
@group(0) @binding(5) var<storage, read_write> dst: array<f32>;
${division}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x>=${P}u) { return; }
  let start=g.y*${7*P}u+g.x;
  if (g.y<5u) {
    let offset=u32(cfg[g.y])+g.x;
${channels([...Array.from({length:6},(_,c)=>load(c)),'hgt[g.x]'],s.x_mean,s.x_std)}
  } else {
    let lag=g.y-5u;
    let offset=u32(cfg[5u-lag])+g.x;
    let source=u32(cfg[6]);
    let v=fields[lag*${P}u+g.x];
    let terrain=exp(vec2f(-abs(hgt[g.x]-hgt[source]))/${pair('h_scale_m')});
    let scale=terrain*${pair('blend_trail')}/peaks[lag];
    let prior=${baseWeight}*v.x*terrain+scale*v.yz;
${channels([...[0,1,3,4,5].map(load),'prior.x','prior.y'],s.aux_x_mean,s.aux_x_std)}
    if (lag==0u) { dst[${49*P}u+g.x]=select(0.0,1.0,g.x==source); }
  }
}`;
}

export const weatherBytes={
  weather:slots*hourSize*4, terrain:P*4, sceneConfig:paramSize*4,
  puffs:2*P*16, maxima:2*groups*8, peaks:2*8
};

export function weatherJobs(meta) {
  const job=(stage,code,io,grid)=>({name:'weather.'+stage,stage,code,io,grid});
  return [
    job('puffs',gaussian,['sceneConfig','puffs','maxima'],[groups,2]),
    job('maximum',maxTrail,['maxima','peaks'],[1,2]),
    job('pack',pack(meta),['sceneConfig','weather','terrain','puffs','peaks','scene'],[groups,7])
  ];
}
