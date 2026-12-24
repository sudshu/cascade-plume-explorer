import {f32} from './winograd.mjs';

export const P = 199*199;
export const partialCount = Math.ceil(P/128);
const winds = new Set(['U10','V10','U500','V500']);

// Compute the same already-rounded offsets as field.turnInputs, even for aux lag 2.
export function windOffsets(stats, aux) {
  const names = aux ? stats.aux_input_channel_names : stats.input_channel_names;
  const mean = aux ? stats.aux_x_mean : stats.x_mean;
  const std = aux ? stats.aux_x_std : stats.x_std;
  if (names?.length !== 7 || mean?.length !== 7 || std?.length !== 7)
    throw Error('Expected seven normalization channels per lag');
  return names.map((name, i) => winds.has(name) ? Math.fround(2*mean[i]/std[i]) : null);
}

export function packShader(stats, turned) {
  const primary = windOffsets(stats, false), aux = windOffsets(stats, true);
  function vector(start, channel, offsets, count) {
    const values = [0,1,2,3].map(lane => {
      const c = channel + lane;
      if (c >= count) return '0.0';
      const load = `src[${start} + ${c*P}u + i]`;
      const v = offsets[c%7];
      return turned && c < 14 && v !== null ? `-${load} - (${f32(v)})` : load;
    });
    return `vec4h(vec4f(${values.join(', ')}))`;
  }
  return `enable f16;
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read_write> packed: array<vec4h>;
@group(0) @binding(2) var<storage, read_write> first: array<vec4h>;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let p = g.x;
  if (p >= ${P}u) { return; }
  let i = ${turned ? (P-1)+'u - p' : 'p'};
  if (g.y < 5u) {
    let base = g.y*${7*P}u;
    let dst = (g.y + 1u)*${2*P}u + p;
    packed[dst] = ${vector('base', 0, primary, 7)};
    packed[dst + ${P}u] = ${vector('base', 4, primary, 7)};
  } else {
    // Leave room for the fused 64 channels before the auxiliary fields.
${[0,1,2,3].map(j => `    packed[${(16+j)*P}u + p] = ${vector(35*P+'u', 4*j, aux, 15)};`).join('\n')}
    // Temporal halo for both convolutions. These buffers held skips in the previous run.
    for (var j=0u; j<2u; j++) {
      packed[j*${P}u + p] = vec4h(0);
      packed[(j+12u)*${P}u + p] = vec4h(0);
    }
    for (var j=0u; j<8u; j++) {
      first[j*${P}u + p] = vec4h(0);
      first[(j+48u)*${P}u + p] = vec4h(0);
    }
  }
}`;
}

const reduce = `
var<workgroup> sums: array<f32,128>;
fn reduce(lane: u32, value: f32) {
  sums[lane] = value;
  workgroupBarrier();
  for (var stepSize=64u; stepSize>0u; stepSize/=2u) {
    if (lane < stepSize) { sums[lane] += sums[lane+stepSize]; }
    workgroupBarrier();
  }
}`;

export const scoreShader = `enable f16;
@group(0) @binding(0) var<storage, read> x: array<vec4h>;
@group(0) @binding(1) var<storage, read> w: array<vec4h>;
@group(0) @binding(2) var<storage, read_write> parts: array<f32>;
${reduce}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_index) lane: u32) {
  var s = 0.0;
  if (g.x < ${P}u) {
    s = f32(w[16].x);
    for (var c=0u; c<16u; c++) {
      s += dot(vec4f(x[(g.y*16u+c)*${P}u+g.x]), vec4f(w[c]));
    }
  }
  reduce(lane, s);
  if (lane == 0u) { parts[g.y*${partialCount}u + g.x/128u] = sums[0]; }
}`;

export function attentionShader({alpha, temperature}) {
  return `
@group(0) @binding(0) var<storage, read> parts: array<f32>;
@group(0) @binding(1) var<storage, read_write> factors: array<f32>;
${reduce}
var<workgroup> logits: array<f32,5>;
@compute @workgroup_size(128)
fn main(@builtin(local_invocation_index) lane: u32) {
  for (var lag=0u; lag<5u; lag++) {
    var s = 0.0;
    for (var j=lane; j<${partialCount}u; j+=128u) {
      s += parts[lag*${partialCount}u+j];
    }
    reduce(lane, s);
    if (lane==0u) { logits[lag] = sums[0] / ${f32(P)} / ${f32(temperature)}; }
    workgroupBarrier();
  }
  if (lane == 0u) {
    var peak = logits[0];
    for (var j=1u; j<5u; j++) { peak = max(peak, logits[j]); }
    var total = 0.0;
    for (var j=0u; j<5u; j++) {
      logits[j] = exp(logits[j] - peak);
      total += logits[j];
    }
    for (var j=0u; j<5u; j++) { factors[j] = ${f32(alpha)} * (logits[j]/total); }
  }
}`;
}

export const fuseShader = `enable f16;
@group(0) @binding(0) var<storage, read> x: array<vec4h>;
@group(0) @binding(1) var<storage, read> factors: array<f32>;
@group(0) @binding(2) var<storage, read_write> dst: array<vec4h>;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${16*P}u) { return; }
  var total = vec4f(0);
  var weighted = vec4f(0);
  for (var j=0u; j<5u; j++) {
    let v = vec4f(x[g.x+j*${16*P}u]);
    total += v;
    weighted += factors[j]*v;
  }
  dst[g.x] = vec4h(total*0.2 + weighted);
}`;

export function spatialShader(src, dst, pool) {
  const gather = pool ? `
  let i = plane + 2u*(g.y*${src}u+g.x);
  let top = max(x[i], x[i+1u]);
  let bottom = max(x[i+${src}u], x[i+${src+1}u]);
  let value = max(top, bottom);` : `
  let t = vec2f(g.xy)*${f32((src-1)/(dst-1))};
  let lo = min(vec2u(t), vec2u(${src-1}u));
  let hi = min(lo+vec2u(1), vec2u(${src-1}u));
  let d = t-vec2f(lo);
  let a = plane+lo.y*${src}u;
  let b = plane+hi.y*${src}u;
  let top = mix(vec4f(x[a+lo.x]), vec4f(x[a+hi.x]), d.x);
  let bottom = mix(vec4f(x[b+lo.x]), vec4f(x[b+hi.x]), d.x);
  let value = vec4h(mix(top, bottom, d.y));`;
  return `enable f16;
@group(0) @binding(0) var<storage, read> x: array<vec4h>;
@group(0) @binding(1) var<storage, read_write> y: array<vec4h>;
@compute @workgroup_size(16, 8)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${dst}u || g.y >= ${dst}u) { return; }
  let plane = (g.z+${pool ? 'cfg.x' : '0u'})*${src*src}u;
  ${gather}
  y[g.z*${dst*dst}u + g.y*${dst}u + g.x] = value;
}
${pool ? '@group(0) @binding(2) var<uniform> cfg: vec4u;' : ''}`;
}

export function headShader({mean, std}, turned) {
  return `enable f16;
@group(0) @binding(0) var<storage, read> x: array<vec4h>;
@group(0) @binding(1) var<storage, read> w: array<vec4h>;
@group(0) @binding(2) var<storage, read_write> y: array<f32>;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${P}u) { return; }
  var v = f32(w[32].x);
  for (var c=0u; c<32u; c++) {
    v += dot(vec4f(x[g.x+c*${P}u]), vec4f(w[c]));
  }
  let physical = v*${f32(std)} + ${f32(mean)};
  ${turned ? `let i = ${P-1}u-g.x;
  y[i] = 0.5*(y[i]+physical);` : 'y[g.x] = physical;'}
}`;
}
