/** Browser-independent data, units, scales and temporal statistics. */
export const HOUR = 3_600_000;
export const NOISE_FLOOR_Y = 0.05;
export const units = {smoke: 'µg/m³', methane: 'ppb', co: 'ppb'};
export const presets = {
  smoke: [[1, 'Prescribed burn'], [30, 'Large wildfire day']],
  methane: [[0.1, 'Super-emitter threshold'], [1, 'Large landfill'], [50, 'Major storage blowout']]
};

function header(buffer, magic) {
  const view = new DataView(buffer);
  if (String.fromCharCode(...new Uint8Array(buffer, 0, 4)) !== magic) {
    throw Error('Unsupported data version. Reload the page.');
  }
  const rows = view.getUint16(4, true), cols = view.getUint16(6, true);
  return {rows, cols, count: rows * cols};
}

export function decodeGrid(buffer) {
  const {rows, cols, count} = header(buffer, 'PLG1');
  const corners = (rows + 1) * (cols + 1);
  const read = (offset, size) => new Float32Array(buffer, 8 + offset * 4, size);
  return {rows, cols, lat: read(0, count), lon: read(count, count),
    edgeLat: read(count * 2, corners), edgeLon: read(count * 2 + corners, corners)};
}

// Binary16 lookup even for browsers without Float16Array.
export const halves = Float32Array.from({length: 65536}, (_, bits) => {
  const e = (bits >> 10) & 31, f = bits & 1023;
  return (bits & 32768 ? -1 : 1) * (e === 0 ? f * 2 ** -24
    : e === 31 ? (f ? NaN : Infinity) : (1 + f / 1024) * 2 ** (e - 15));
});

export function decodeFrame(buffer) {
  const {rows, cols, count} = header(buffer, 'PLM1');
  if (buffer.byteLength !== 16 + count * 8) throw Error('Incomplete frame.');
  const read = n => new Uint16Array(buffer, 16 + n * 2 * count, count);
  const half = n => Float32Array.from(read(n), v => halves[v]);
  return {rows, cols, time: new DataView(buffer).getFloat64(8, true) * 1000,
    y: half(0), u: half(1), v: half(2), psfc: Float32Array.from(read(3), p => p + 50000)};
}

// See engine/units.py. Keep raw arrays signed and clamp only at presentation.
export function valueAt(frame, k, release) {
  const y = Math.max(0, frame.y[k]);
  if (release.type === 'co') return y * release.rate * 1000 / (9 * 28.01);
  return release.type === 'smoke' ? y * release.rate * frame.psfc[k] / (9 * 8.314 * 288.15)
    : y * release.rate * 1000 / (9 * 16.04);
}

const palette = ['#ffe57a','#ffcd52','#ffac3e','#f98634','#ec5b38',
  '#db3349','#ba205a','#931a66','#611960','#33124b'];
export const aqiBands = ['0–9.0','9.1–35.4','35.5–55.4','55.5–125.4','125.5–225.4','≥225.5'];

export function scaleError({min,max,spacing}) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 'Enter a number for Min and Max.';
  if (spacing === 'log' && min <= 0) return 'Min must be above 0 for Log.';
  if (min < 0) return 'Min must be 0 or greater.';
  if (min >= max) return 'Min must be below Max.';
  return '';
}

const hidesNoise = release => release.type !== 'co' && release.hideNoise !== false;

// A separate patch smaller than 45 km2 (cells are 9 km2) that never reaches
// twice the cutoff is usually noise too: about 70% of that area lies outside
// WRF-Chem's plume. Over 5,400 held-out hours, hiding these patches leaves 3.0
// an hour instead of 7.4 (WRF-Chem has 3.2 counted the same way) and removes
// 0.05% of the emulator's smoke.
const SPECK_CELLS = 5, SPECK_PEAK_Y = 2*NOISE_FLOOR_Y;
const noiseMasks = new WeakMap();

/** 1 for each cell the map leaves out as model noise, or null when it draws
 * them all. The map and the readout notes share it. It depends only on the
 * unscaled unit-source samples, so each frame is searched once. */
export function noiseMask(frame, release) {
  if (!hidesNoise(release)) return null;
  let mask = noiseMasks.get(frame);
  if (mask) return mask;
  const {y, cols} = frame, open = 2;
  mask = Uint8Array.from(y, v => v < NOISE_FLOOR_Y ? 1 : open);
  for (let k = 0; k < mask.length; ++k) {
    if (mask[k] !== open) continue;
    const patch = [k];
    let peak = 0;
    mask[k] = 0;
    for (const cell of patch) { // Grows as neighbors join, corners included.
      peak = Math.max(peak, y[cell]);
      const col = cell % cols;
      for (let row = cell-col-cols; row <= cell-col+cols; row += cols) {
        for (let i = Math.max(col-1,0); i <= Math.min(col+1,cols-1); ++i) {
          if (mask[row+i] !== open) continue;
          mask[row+i] = 0;
          patch.push(row+i);
        }
      }
    }
    if (patch.length < SPECK_CELLS && peak < SPECK_PEAK_Y) for (const cell of patch) mask[cell] = 1;
  }
  noiseMasks.set(frame, mask);
  return mask;
}

// Standard pressure gives the legend a single approximate smoke threshold.
const referenceCell = {y:[NOISE_FLOOR_Y], psfc:[101325]};
export function displayNoiseFloor(release) {
  return hidesNoise(release) ? valueAt(referenceCell, 0, release) : 0;
}

// A point run can switch units without rerunning. In a ratio to the source,
// the emission rate and conversion constants cancel, but smoke pressure varies.
// In WRF-Chem's Los Angeles test runs the largest value beyond 60 km exceeds a
// quarter of the source cell's in fewer than 1 in 1,000 hours (99.9th percentile
// 0.17-0.25); the emulator on the same WRF weather never went above 0.18.
export const HOT_SPOT_RATIO = 0.25;
export function farFieldHotSpots({cols, y, psfc}, {i, j}) {
  const source = j * cols + i;
  const limit = y[source] * HOT_SPOT_RATIO;
  const flags = {smoke:false, methane:false};
  if (!(limit > 0)) return flags;
  const smokeLimit = y[source] * psfc[source] * HOT_SPOT_RATIO;
  for (let k = 0; k < y.length; ++k) {
    const methane = y[k] > limit, smoke = smokeLimit > 0 && y[k] * psfc[k] > smokeLimit;
    if (!methane && !smoke) continue;
    const dx = k % cols - i, dy = Math.floor(k / cols) - j;
    if (dx*dx + dy*dy <= (60/3)**2) continue;
    flags.methane ||= methane;
    flags.smoke ||= smoke;
    if (flags.methane && flags.smoke) break;
  }
  return flags;
}

function autoLevels(first, release) {
  let peak = 0;
  for (let i = 0; i < first.y.length; ++i) {
    const value = valueAt(first, i, release);
    if (value > peak) peak = value;
  }
  const nice = i => [1, 2, 5][(i % 3 + 3) % 3] * 10 ** Math.floor(i / 3);
  let top = Math.floor(Math.log10(peak || 1)) * 3;
  while (nice(top + 1) <= peak) top++;
  return palette.map((_, i) => Number(nice(top - palette.length + 1 + i).toPrecision(5)));
}

// Keep the exact limits. Only the first and last intervals may be clipped.
function linearLevels(min,max) {
  const span = max-min;
  const order = Math.floor(Math.log10(span))-1;
  const candidates = [1,2,2.5,5,10].map(n => Number(n+'e'+order));
  const count = step => Math.ceil(max/step-1e-10)-Math.floor(min/step+1e-10);
  const score = step => Math.abs(span/step-10) + (count(step)<8 || count(step)>14 ? 10 : 0);
  const step = candidates.reduce((a,b) => score(a)<=score(b) ? a : b);
  const levels = [min], start = Math.floor(min/step+1e-10);
  for (let i=1; i<=14; ++i) {
    const value = Number(((start+i)*step).toPrecision(15));
    if (value >= max-step*1e-10) break;
    if (value > levels.at(-1)+step*1e-10) levels.push(value);
  }
  return [...levels,max];
}

/** Thresholds are inclusive lower edges, including the saturated color at Max. */
export function scaleLevels(min,max,spacing='log') {
  const error = scaleError({min,max,spacing});
  if (error) throw RangeError(error);
  if (spacing === 'linear') return linearLevels(min,max);
  const lo = Math.floor(Math.log10(min)), hi = Math.floor(Math.log10(max));
  function sequence(factors) {
    const levels = [min];
    for (let power=lo; power<=hi; power++) {
      for (const factor of factors) {
        const v = Number(factor+'e'+power);
        if (v > levels.at(-1) && v < max) levels.push(v);
      }
    }
    return [...levels,max];
  }
  let levels = sequence([1,2,5]);
  if (levels.length < 9) levels = sequence([1,1.5,2,3,5,7]);
  // Less than a decade can exhaust even the denser sequence. Keep its
  // landmarks and split the widest log gaps at short decimal values.
  while (levels.length < 9) {
    let widest = 0, at, mid;
    for (let i=1; i<levels.length; i++) {
      const a=levels[i-1], b=levels[i], width=Math.log(b/a);
      if (width<=widest) continue;
      for (let digits=1; digits<=16; digits++) {
        const v = Number((a*Math.exp(width/2)).toPrecision(digits));
        if (v>a && v<b) { widest=width; at=i; mid=v; break; }
      }
    }
    if (!at) break;
    levels.splice(at,0,mid);
  }
  if (levels.length <= 14) return levels;
  // Sample across the whole range, keeping both endpoints and round ticks.
  const bins = Math.min(13,Math.max(8,Math.round((levels.length-1)/2)));
  return Array.from({length:bins+1},(_,i)=>levels[Math.round(i*(levels.length-1)/bins)]);
}

const rgb = palette.map(h => [1, 3, 5].map(o => parseInt(h.slice(o, o + 2), 16)));
function interpolate(t) {
  const s = t*(rgb.length-1), i = Math.min(rgb.length-2,Math.floor(s));
  return rgb[i].map((v,j) => Math.round(v+(rgb[i+1][j]-v)*(s-i)));
}

export function makeScale(first, release, settings={}) {
  if (release.type === 'smoke' && release.aqi) {
    return {aqi: true, levels: [0, 9.1, 35.5, 55.5, 125.5, 225.5],
      colors: ['#00e400','#ffff00','#ff7e00','#ff0000','#8f3f97','#7e0023']};
  }
  const spacing = settings.spacing ?? 'log', custom = settings.limits === 'custom';
  let levels;
  if (custom) levels = scaleLevels(settings.min,settings.max,spacing);
  else {
    levels = release.type==='co' ? [1,2,5,10,20,50,100,200,500,1000] : autoLevels(first,release);
    const floor = displayNoiseFloor(release), top = levels.at(-1);
    if (floor > levels[0] && floor < top) {
      // Auto starts with consecutive 1–2–5 thresholds. Round down before
      // rebuilding the steps so a short range still has enough colors.
      const min = levels.findLast(level => level <= floor);
      levels = scaleLevels(min,top,spacing);
    } else if (spacing === 'linear') levels = scaleLevels(0,top,spacing);
  }
  const colors = release.continuous || levels.length === palette.length ? palette :
    levels.map((_,i) => '#'+interpolate(i/(levels.length-1)).map(c=>c.toString(16).padStart(2,'0')).join(''));
  const min = levels[0], max = levels.at(-1);
  // A Linear scale from 0 has nothing below Min, so every cell in the window
  // would take the first color. Leave its first step clear instead: stepped
  // maps hide it and continuous maps fade in across it.
  const clear = spacing === 'linear' && min === 0 ? levels[1] : min;
  return {levels,colors,min,max,custom,spacing,aqi:false,continuous:!!release.continuous,clear,
    low:spacing === 'log' && release.continuous ? min*(min/levels[1]) : min};
}

export function scalePosition({min,max,spacing},value) {
  if (value<=min) return 0;
  if (value>=max) return 1;
  return spacing === 'linear' ? (value-min)/(max-min)
    : (Math.log(value)-Math.log(min))/(Math.log(max)-Math.log(min));
}

/** Continuous color and alpha. Only Log fades over one interval below Min. */
export function colorAt(scale, value) {
  if (!(value >= scale.low)) return null;
  if (value < scale.min) {
    if (value <= scale.low) return null;
    const fade = Math.log(value/scale.low) / Math.log(scale.min/scale.low);
    return [...rgb[0],Math.round(170*fade)];
  }
  const t = scalePosition(scale,value);
  const alpha = Math.min(244,170+t*99);
  if (value < scale.clear) {
    if (!(value > 0)) return null;
    return [...interpolate(t),Math.round(alpha*value/scale.clear)];
  }
  return [...interpolate(t),Math.round(alpha)];
}

export function bin(scale, value) {
  // AQI breakpoints are expressed in tenths. Hide zero at this precision
  // to avoid painting the entire background green for trace model noise.
  if (scale.aqi && value < 0.1) return -1;
  for (let i = scale.levels.length - 1; i >= 0; i--) {
    if (value >= scale.levels[i]) return i;
  }
  return -1;
}

export function series(frames, index, release, threshold) {
  const values = frames.map(f => valueAt(f, index, release));
  let arrival = null, peak = -1, peakTime = null, above = 0;
  values.forEach((v, i) => {
    if (arrival === null && v > threshold) arrival = frames[i].time;
    if (v > peak) { peak = v; peakTime = frames[i].time; }
    if (!i) return;
    const low = Math.min(v, values[i-1]), high = Math.max(v, values[i-1]);
    const interval = (frames[i].time - frames[i-1].time) / HOUR;
    if (low > threshold) above += interval;
    else if (high > threshold) above += interval * (high - threshold) / (high - low);
  });
  return {values, peak, peakTime, arrival, above};
}

export function formatValue(value) {
  if (value === 0) return '0';
  if (value < 0.001) return '<0.001';
  return new Intl.NumberFormat('en-US', {maximumSignificantDigits: 3}).format(value);
}

const zone = 'America/Los_Angeles';
const wall = new Intl.DateTimeFormat('en-US', {
  timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit',
  hour:'2-digit', hourCycle:'h23', timeZoneName:'short'
});
const local = new Intl.DateTimeFormat('en-US', {timeZone: zone, month:'short', day:'numeric',
  hour:'numeric', timeZoneName:'short'});
const minutes = new Intl.DateTimeFormat('en-US', {timeZone:zone, month:'short', day:'numeric',
  hour:'numeric', minute:'2-digit', timeZoneName:'short'});
const short = new Intl.DateTimeFormat('en-US', {timeZone:zone, month:'short', day:'numeric', hour:'numeric'});

export function parts(t) {
  const p = Object.fromEntries(wall.formatToParts(t).map(x => [x.type, x.value]));
  return {date: p.year + '-' + p.month + '-' + p.day, hour: +p.hour, zone: p.timeZoneName};
}

// Enumerate actual instants, skipping spring gaps and showing both fall hours.
export function dayHours(date) {
  const base = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(base)) return [];
  const times = [];
  for (let n = 7; n <= 31; n++) {
    const t = base + n * HOUR;
    const p = parts(t);
    if (p.date === date) times.push({t, label: hourLabel(p.hour) + ' ' + p.zone});
  }
  return times;
}

export function hourLabel(h) { return (h % 12 || 12) + (h < 12 ? ' AM' : ' PM'); }
export function localTime(t, showMinutes=false) { return (showMinutes ? minutes : local).format(t); }
export function shortTime(t) { return t == null ? '—' : short.format(t); }
export function utcTime(t) { return new Date(t).toISOString().slice(0,16).replace('T',' ') + ' UTC'; }

export function missingHours(start, hours, step, coverage, cycle=null) {
  const intervals = coverage.map(pair => pair.map(Date.parse));
  const needed = new Set();
  for (let k = 0; k <= hours; k += step) {
    for (let lag = 0; lag <= 28; lag += 2) needed.add(start + (k - lag) * HOUR);
  }
  return [...needed].filter(t => (cycle == null || t < start || t <= cycle) &&
    !intervals.some(([a,b]) => a <= t && b >= t)).length;
}
