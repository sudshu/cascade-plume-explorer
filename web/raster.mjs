/** Fast scalar-to-RGBA conversion for both exact and bilinear plume layers. */
import {bin, colorAt} from './science.mjs';

const pack = ([r,g,b,a]) => (a << 24) | (b << 16) | (g << 8) | r;
const tables = new WeakMap();

export function paletteFor(scale) {
  if (tables.has(scale)) return tables.get(scale);
  const lv = scale.levels;
  let palette;
  if (scale.continuous && (scale.spacing === 'linear' || scale.max/scale.min < 2)) {
    // Zero and very narrow ranges need uniform resolution across the limits.
    const {low,min,max}=scale;
    const colors=Uint32Array.from({length:2049},(_,i)=>{
      const color=colorAt(scale,min+(max-min)*i/2048);
      return color ? pack(color) : 0;
    });
    palette={low,colors,uniform:true};
  } else if (scale.continuous) {
    const {low,max:high}=scale;
    // The high 19 bits of a nonnegative float32 retain 10 mantissa
    // bits and its full exponent. Use this monotonic index so the inner
    // loop needs no logs, component allocations or searches.
    const f = new Float32Array(1), u = new Uint32Array(f.buffer);
    f[0] = low;
    const base = u[0] >>> 13;
    f[0] = high;
    const colors = new Uint32Array((u[0] >>> 13) - base + 2);
    for (let i=0; i<colors.length; i++) {
      u[0] = ((base+i) << 13) + 4096;
      const color = colorAt(scale,f[0]);
      colors[i] = color ? pack(color) : 0;
    }
    palette = {low, high, base, colors, f, u};
  } else {
    const colors = scale.colors.map((hex,i) => {
      const v = parseInt(hex.slice(1),16);
      const opacity = Math.min(244,Math.round(170+99*i/(scale.colors.length-1)));
      return pack([v>>>16, (v>>>8)&255, v&255, scale.aqi ? 155 : opacity]);
    });
    palette = {low:scale.aqi ? .1 : scale.clear ?? lv[0], colors};
  }
  tables.set(scale,palette);
  return palette;
}

export function packedColor(scale, palette, v) {
  if (v < palette.low) return 0;
  if (palette.uniform) {
    if (v < scale.min) {
      const fade=colorAt(scale,v);
      return fade ? pack(fade) : 0;
    }
    const fraction=(Math.min(v,scale.max)-scale.min)/(scale.max-scale.min);
    return palette.colors[Math.round(fraction*2048)];
  }
  if (palette.high) {
    palette.f[0] = Math.min(v,palette.high);
    return palette.colors[(palette.u[0] >>> 13)-palette.base];
  }
  return palette.colors[bin(scale,v)];
}

/** Each index is one-based, with zero reserved for outside the domain. */
export function rasterize(field, scale, lookup, pixels, cols, scratch) {
  const palette = paletteFor(scale);
  const values = scratch ?? new Uint32Array(field.length+1);
  if (!lookup.fx) {
    for (let k=0; k<field.length; k++) values[k+1] = packedColor(scale,palette,field[k]);
    for (let i=0; i<pixels.length; i++) pixels[i] = values[lookup[i]];
    return;
  }
  const {indices, fx, fy} = lookup;
  // Skip complete patches below the visibility threshold. The weights are
  // nonnegative, so no interpolated value there can cross it.
  for (let k=0; k<field.length-cols-1; k++) {
    values[k+1] = Math.max(field[k],field[k+1],field[k+cols],field[k+cols+1]) >= palette.low;
  }
  const {colors,base,high} = palette;
  const floats = new Float32Array(pixels.buffer, pixels.byteOffset, pixels.length);
  for (let i=0; i<pixels.length; i++) {
    const cell = indices[i];
    if (!values[cell]) { pixels[i] = 0; continue; }
    const k = cell-1, x = fx[i], y = fy[i];
    const a = field[k] + x*(field[k+1]-field[k]);
    const b = field[k+cols] + x*(field[k+cols+1]-field[k+cols]);
    const v = a+y*(b-a);
    if (high) {
      if (v <= palette.low) { pixels[i] = 0; continue; }
      floats[i] = Math.min(v,high);
      pixels[i] = colors[(pixels[i] >>> 13)-base];
    } else pixels[i] = packedColor(scale,palette,v);
  }
}
