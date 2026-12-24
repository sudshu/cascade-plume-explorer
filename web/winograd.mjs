// Cook-Toom cross-correlation. Each finite row uses M(x)/(x-p) and 1/M'(p).
const range = (n, f) => Array.from({length:n}, (_, i) => f(i));
const polynomial = roots => roots.reduce((v, p) =>
  range(v.length + 1, i => (v[i-1] || 0) - p*(v[i] || 0)), [1]);

export function matrices(k, a = Math.SQRT1_2, b = Math.SQRT2) {
  if (![3,5].includes(k) || !(b > a && a > 0 && Number.isFinite(b)))
    throw Error('Expected kernel 3 or 5 and two distinct positive points');
  const roots = [0, a, -a, b, -b], m = 7-k;
  const BT = [], G = [], AT = range(m, () => []);
  for (const p of roots) {
    const others = roots.filter(q => q !== p);
    const scale = others.reduce((v, q) => v*(p-q), 1);
    BT.push([...polynomial(others), 0]);
    G.push(range(k, i => p**i / scale));
    AT.forEach((row, i) => row.push(p**i));
  }
  BT.push(polynomial(roots));
  G.push(range(k, i => +(i === k-1)));
  AT.forEach((row, i) => row.push(+(i === m-1)));
  return {BT, G, AT};
}

export function f32(n) {
  if (!Number.isFinite(Math.fround(n))) throw Error('Non-finite shader constant');
  return Math.fround(n) + 'f';
}

// Emit a separable transform with named temporaries, no indexed private arrays.
function transform(matrix, load, store) {
  const lines = [];
  function row(prefix, values) {
    const x = values.map((expr, i) => {
      const name = prefix+'x'+i;
      lines.push(`  let ${name} = ${expr};`);
      return name;
    });
    return matrix.map((coeff, i) => {
      const terms = [];
      coeff.forEach((c, j) => {
        if (Math.abs(c) < 1e-14) return;
        const factor = Math.abs(c) === 1 ? '' : f32(Math.abs(c))+' * ';
        const sign = c < 0 ? ' - ' : terms.length ? ' + ' : '';
        terms.push(sign + factor + x[j]);
      });
      const name = prefix+'y'+i;
      lines.push(`  let ${name} = ${terms.join('')};`);
      return name;
    });
  }
  const n = matrix[0].length;
  const horizontal = range(n, y => row('r'+y, range(n, x => load(y, x))));
  for (let x = 0; x < matrix.length; x++) {
    row('c'+x, horizontal.map(r => r[x])).forEach((v, y) => lines.push('  '+store(y, x, v)));
  }
  return lines.join('\n');
}

const uniform = binding => `@group(0) @binding(${binding}) var<uniform> cfg: vec4u;`;

// cfg = [offset in halves, unpadded inputs, padded inputs, outputs].
// Writing one column per invocation gives mat4x4h with input channels as columns.
export function weightShader(k) {
  const {G} = matrices(k);
  return `enable f16;
@group(0) @binding(0) var<storage, read> raw: array<f16>;
@group(0) @binding(1) var<storage, read_write> w: array<vec4h>;
${uniform(2)}
fn readKernel(base: u32, stride: u32) -> vec4f {
  return vec4f(f32(raw[base]), f32(raw[base+stride]),
               f32(raw[base+2u*stride]), f32(raw[base+3u*stride]));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= cfg.z || 4u*g.y >= cfg.w) { return; }
  var i = g.x;
  var keep = true;
  if (cfg.y == 21u) {
    keep = i%8u != 7u;
    i -= i/8u;
  } else {
    keep = i < cfg.y;
  }
  let stride = cfg.y * ${k*k}u;
  let base = cfg.x + 4u*g.y*stride + min(i,cfg.y-1u)*${k*k}u;
  let offset = g.y*cfg.z + g.x;
  let pitch = cfg.z*(cfg.w/4u);
${transform(G, (y,x) => `readKernel(base + ${y*k+x}u, stride)`,
    (y,x,v) => `w[offset + ${6*y+x}u*pitch] = select(vec4h(0), vec4h(${v}), keep);`)}
}`;
}

// cfg = [image side, tile columns, first tile, first vec4 plane].
// The final tile group may be partial. Dummy tiles are never scattered.
export function inputShader(k, groups, ci) {
  const {BT} = matrices(k);
  return `enable f16;
@group(0) @binding(0) var<storage, read> src: array<vec4h>;
@group(0) @binding(1) var<storage, read_write> a: array<vec4h>;
${uniform(2)}
fn pixel(base: u32, x: i32, y: i32) -> vec4f {
  if (u32(x) >= cfg.x || u32(y) >= cfg.x) { return vec4f(0); }
  return vec4f(src[base + u32(y)*cfg.x + u32(x)]);
}
@compute @workgroup_size(32, 2)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${groups*4}u || g.y >= ${ci/4}u) { return; }
  let tile = cfg.z + g.x;
  let x = i32(tile%cfg.y)*${7-k} - ${k>>1};
  let y = i32(tile/cfg.y)*${7-k} - ${k>>1};
  let base = (cfg.w + g.y)*cfg.x*cfg.x;
  let offset = (g.x/4u)*${ci}u + g.y*4u + g.x%4u;
${transform(BT, (y,x) => `pixel(base, x+${x}, y+${y})`,
    (y,x,v) => `a[offset + ${(6*y+x)*groups*ci}u] = vec4h(${v});`)}
}`;
}

export function multiplyShader(groups, ci, co, mode) {
  const half = mode === 'half';
  const product = half ? 'w[iw+k] * a[ia+k]' : mode === 'mixed'
    ? 'mat4x4f(w[iw+k] * a[ia+k])' : 'mat4x4f(w[iw+k]) * mat4x4f(a[ia+k])';
  return `enable f16;
@group(0) @binding(0) var<storage, read> a: array<mat4x4h>;
@group(0) @binding(1) var<storage, read> w: array<mat4x4h>;
@group(0) @binding(2) var<storage, read_write> z: array<mat4x4h>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ${groups}u || g.y >= ${co/4}u) { return; }
  let ia = (g.z*${groups}u + g.x)*${ci/4}u;
  let iw = (g.z*${co/4}u + g.y)*${ci/4}u;
  var s = mat4x4${half ? 'h' : 'f'}();
  for (var k = 0u; k < ${ci/4}u; k++) {
    s += ${product};
  }
  z[(g.z*${co/4}u + g.y)*${groups}u + g.x] = ${half ? 's' : 'mat4x4h(s)'};
}`;
}

export function outputShader(k, groups, co, linear) {
  const {AT} = matrices(k);
  const m = 7-k;
  return `enable f16;
@group(0) @binding(0) var<storage, read> z: array<vec4h>;
@group(0) @binding(1) var<storage, read> bias: array<vec4h>;
@group(0) @binding(2) var<storage, read_write> dst: array<vec4h>;
${uniform(3)}
fn put(base: u32, x: u32, y: u32, v: vec4f) {
  if (x < cfg.x && y < cfg.x) {
    dst[base + y*cfg.x + x] = vec4h(${linear ? 'v' : 'max(v, vec4f(0))'});
  }
}
@compute @workgroup_size(32, 2)
fn main(@builtin(global_invocation_id) g: vec3u) {
  let tile = cfg.z + g.x;
  if (g.x >= ${groups*4}u || tile >= cfg.y*cfg.y || g.y >= ${co/4}u) { return; }
  let x = (tile%cfg.y)*${m}u;
  let y = (tile/cfg.y)*${m}u;
  let base = (cfg.w + g.y)*cfg.x*cfg.x;
  let offset = g.y*${groups*4}u + g.x;
  let b = vec4f(bias[g.y]);
${transform(AT, (y,x) => `vec4f(z[offset + ${(6*y+x)*groups*co}u])`,
    (y,x,v) => `put(base, x+${x}u, y+${y}u, ${v} + b);`)}
}`;
}
