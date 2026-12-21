/** Web Mercator in degree-sized coordinates. South is positive on the screen. */
const rad = Math.PI / 180;
export const south = lat => -Math.asinh(Math.tan(lat * rad)) / rad;
export const latitude = y => -Math.atan(Math.sinh(y * rad)) / rad;
export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
export const baseScale = (w,h) => Math.min(w/3.85,h/2.85);

/** Fit the source and receptor between the chart, toolbar and legend.
 * Use the open strip below the chart on phones and to its right otherwise. */
export function pairCamera(source,pin,w,h) {
  const wide=w>=600;
  const left=wide ? 404 : 40, right=w-(wide ? 96 : 56);
  const top=wide ? Math.min(115,h*.38) : Math.min(350,h*.5);
  const bottom=Math.max(top+18,h-(h<=525 ? .32*h+42 : 218));
  const a=south(source.lat), b=south(pin.lat);
  const scale=Math.min((right-left)/Math.abs(pin.lon-source.lon), (bottom-top)/Math.abs(b-a));
  const base=baseScale(w,h), zoom=clamp(scale/base,.26,7);
  return {zoom,
    x:(source.lon+pin.lon)/2+(w-left-right)/(2*base*zoom),
    y:(a+b)/2+(h-top-bottom)/(2*base*zoom)};
}

export function nearest(grid, lat, lon) {
  // Same distance as common.nearest_grid_index, including the latitude of
  // each candidate in the longitude scale factor.
  let best = Infinity, index = -1;
  for (let i = 0; i < grid.lat.length; i++) {
    const dy = grid.lat[i] - lat, dx = (grid.lon[i] - lon) * Math.cos(grid.lat[i] * rad);
    const d = dy * dy + dx * dx;
    if (d < best) { best = d; index = i; }
  }
  return index;
}

export function contains(ring, lat, lon) {
  let inside = false;
  for (let i = 1; i < ring.length; i++) {
    const [a,b] = ring[i-1], [c,d] = ring[i];
    if ((a > lat) !== (c > lat) && lon < b + (d-b)*(lat-a)/(c-a)) inside = !inside;
  }
  return inside;
}

/**
 * Scan-convert the actual projected quadrilaterals once per camera change.
 * Pixel-center, half-open ownership gives adjacent cells a shared edge with
 * no interpolation, cracks, or shifts from rectangular image stretching.
 */
export function pixelLookup(grid, project, width, height, smooth=false) {
  const {cols, rows, edgeLat, edgeLon} = grid;
  const pixels = new Uint16Array(width * height);
  const fx = smooth && new Float32Array(pixels.length);
  const fy = smooth && new Float32Array(pixels.length);
  const points = Array.from(edgeLat, (lat, k) => project(lat, edgeLon[k]));
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const p = j * (cols + 1) + i;
      const q = [points[p], points[p+1], points[p+cols+2], points[p+cols+1]];
      if (q[0][0] > width && q[3][0] > width || q[1][0] < 0 && q[2][0] < 0) continue;
      const top = Math.max(0, Math.ceil(Math.min(q[2][1], q[3][1]) - .5));
      const end = Math.min(height, Math.ceil(Math.max(q[0][1], q[1][1]) - .5));
      if (top >= end) continue;
      // Invert the projected bilinear quadrilateral. In its local affine
      // basis the sole nonlinear term is (mx,my)*u*v. On this 3 km grid
      // the distortion is <0.001, so two corrections give subpixel accuracy.
      const [ox,oy] = q[0], ax = q[1][0]-ox, ay = q[1][1]-oy;
      const bx = q[3][0]-ox, by = q[3][1]-oy;
      const det = ax*by - ay*bx;
      const sx = by/det, sy = -bx/det, tx = -ay/det, ty = ax/det;
      const cx = q[2][0]-ox-ax-bx, cy = q[2][1]-oy-ay-by;
      const mx = cx*sx+cy*sy, my = cx*tx+cy*ty;
      for (let row = top; row < end; row++) {
        const y = row + .5;
        let left = width, right = 0;
        for (let k = 0; k < 4; k++) {
          const a = q[k], b = q[(k+1)%4];
          if ((a[1] > y) === (b[1] > y)) continue;
          const x = a[0] + (y-a[1]) * (b[0]-a[0]) / (b[1]-a[1]);
          left = Math.min(left, x);
          right = Math.max(right, x);
        }
        const x0 = Math.max(0, Math.ceil(left - .5));
        const x1 = Math.min(width, Math.ceil(right - .5));
        if (x1 <= x0) continue;
        if (!smooth) {
          pixels.fill(j*cols+i+1, row*width+x0, row*width+x1);
          continue;
        }
        for (let x=x0; x<x1; x++) {
          const pos = row*width+x;
          const u = (x+.5-ox)*sx+(y-oy)*sy, v = (x+.5-ox)*tx+(y-oy)*ty;
          const uv = (u-mx*u*v)*(v-my*u*v);
          const col = clamp(i-.5+u-mx*uv,0,cols-1);
          const r = clamp(j-.5+v-my*uv,0,rows-1);
          const c0 = Math.min(cols-2,Math.floor(col)), r0 = Math.min(rows-2,Math.floor(r));
          pixels[pos] = r0*cols+c0+1;
          fx[pos] = col-c0;
          fy[pos] = r-r0;
        }
      }
    }
  }
  return smooth ? {indices:pixels,fx,fy} : pixels;
}
