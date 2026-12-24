/** Display-only sampling. The source frames, weather and statistics stay untouched. */
import {noiseMask, valueAt} from './science.mjs';
import {clamp} from './geo.mjs';

function sample(field, x, y, cols, rows) {
  x = clamp(x, 0, cols-1);
  y = clamp(y, 0, rows-1);
  const i = Math.min(Math.floor(x), cols-2), j = Math.min(Math.floor(y), rows-2);
  const k = j*cols + i, xx = x-i, yy = y-j;
  const a = field[k] + xx * (field[k+1]-field[k]);
  const b = field[k+cols] + xx * (field[k+cols+1]-field[k+cols]);
  return a + yy * (b-a);
}

const smoothstep = t => t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);

/**
 * Interpolate in concentration units, after converting each endpoint with
 * its own surface pressure. U and V already point along the WRF column/row
 * axes. Bilinear back/forward samples use the mean wind at the display cell.
 *
 * A continuous source does not move with the wind. Sliding the later frame
 * upwind would drag the source upwind with it, so cells within one interval
 * of wind travel of `source` ({i: column, j: row}) are cross-faded instead,
 * ramping to full wind motion over the next half interval.
 */
export function blendFields(a, b, tau, method='wind', out, source=null) {
  if (tau >= 1) return b.field;
  if (tau <= 0 || method === 'off') return a.field;
  const {rows,cols} = a;
  out ??= new Float32Array(a.field.length);
  if (method === 'fade') {
    for (let k=0; k<out.length; k++) out[k] = a.field[k] + tau * (b.field[k]-a.field[k]);
    return out;
  }
  const factor = (b.time - a.time) / (1000 * 3000 * 2); // milliseconds, meters per cell, mean
  if (!(Number.isFinite(source?.i) && Number.isFinite(source?.j))) source = null;
  for (let j=0,k=0; j<rows; j++) for (let i=0; i<cols; i++,k++) {
    const dx = (a.u[k]+b.u[k]) * factor, dy = (a.v[k]+b.v[k]) * factor;
    let w = 1;
    if (source) {
      const reach = Math.hypot(dx, dy) + 1;
      w = smoothstep((Math.hypot(i-source.i, j-source.j) - reach) / Math.max(2, reach/2));
    }
    const fade = w < 1 ? a.field[k] + tau * (b.field[k]-a.field[k]) : 0;
    if (w === 0) { out[k] = fade; continue; }
    const left = sample(a.field, i-tau*dx, j-tau*dy, cols, rows);
    const right = sample(b.field, i+(1-tau)*dx, j+(1-tau)*dy, cols, rows);
    const moved = left + tau * (right-left);
    out[k] = w === 1 ? moved : fade + w * (moved-fade);
  }
  return out;
}

/** Cache endpoints and reuse one interpolation buffer during animation. */
export class DisplayFields {
  get(frame, release) {
    if (this.rate !== release.rate || this.type !== release.type || this.hideNoise !== release.hideNoise) {
      this.rate = release.rate;
      this.type = release.type;
      this.hideNoise = release.hideNoise;
      this.converted = new WeakMap();
    }
    if (!this.converted.has(frame)) {
      // Mask each endpoint separately, before Fade or Wind can sample it.
      const field = new Float32Array(frame.y.length), noise = noiseMask(frame,release);
      for (let i=0; i<field.length; i++) {
        if (!noise?.[i]) field[i] = valueAt(frame,i,release);
      }
      this.converted.set(frame, {...frame,field});
    }
    return this.converted.get(frame);
  }

  at(frames, position, release, method, source=null) {
    const k = Math.floor(position), a = this.get(frames[k],release);
    if (position === k || !frames[k+1]) return a.field;
    this.scratch ??= new Float32Array(a.field.length);
    return blendFields(a, this.get(frames[k+1],release), position-k, method, this.scratch, source);
  }
}

/** The playhead sits at frame centers. The first frame is at the origin. */
export function bufferedFraction(ready,total) {
  if (total<=1) return ready>0 ? 1 : 0;
  return clamp((ready-1)/(total-1),0,1);
}

/** Wall-clock phase, targeting 45 distinct fields/s, independent of refresh rate.
 * Wait for incoming frames. Hold the last frame before looping, without
 * interpolating across the discontinuity back to the start.
 */
export function advance(phase, elapsedMs, speed, method, ready, total, loop) {
  const period = 650 / speed;
  const steps = method === 'off' ? 1 : Math.max(1, Math.round(period * 45 / 1000));
  const last = Math.max(0,ready-1);
  phase += Math.min(elapsedMs,100) / period;
  if (ready < total && phase >= last) {
    return {phase:last,position:last,ended:false,buffering:true};
  }
  if (phase >= total) {
    if (!loop) return {phase:last, position:last, ended:true,buffering:false};
    phase = 0;
  }
  return {phase, position:Math.min(last,Math.floor(phase*steps)/steps), ended:false,buffering:false};
}
