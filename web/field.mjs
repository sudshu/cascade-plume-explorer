// The on-device prototype's two trained puff priors and tensor order.
// Time keys are whole UTC hours since 1970. Row zero is south.
export const N = 199, P = N*N;
const f32 = Math.fround;

export function ladder(t) {
  return Array.from({length:15},(_,i)=>t-28+2*i);
}

function sample(a,x,y) {
  x = Math.min(N-1.001,Math.max(0,x));
  y = Math.min(N-1.001,Math.max(0,y));
  const i = Math.floor(y)*N+Math.floor(x);
  const u = x%1, v = y%1;
  return (1-v)*(1-u)*a[i]+(1-v)*u*a[i+1]+v*(1-u)*a[i+N]+v*u*a[i+N+1];
}

// NumPy's float32 pairwise sum for at most 25 values.
function patch(a,x,y) {
  const p=[];
  for (let j=Math.max(0,y-2); j<=Math.min(N-1,y+2); j++)
    for (let i=Math.max(0,x-2); i<=Math.min(N-1,x+2); i++) p.push(a[j*N+i]);
  const lanes = p.slice(0,8);
  let k=8;
  for (; k+7<p.length; k+=8)
    for (let j=0; j<8; j++) lanes[j] = f32(lanes[j]+p[k+j]);
  const pair = j=>f32(lanes[j]+lanes[j+1]);
  let sum=f32(f32(pair(0)+pair(2))+f32(pair(4)+pair(6)));
  for (; k<p.length; k++) sum=f32(sum+p[k]);
  return f32(sum/p.length);
}

// The two frozen specs share the base, terrain and path geometry. Ages are hours.
// The near prior includes the 0–10 h paths, the far prior includes 0–24 h paths.
export function puffSteps({cellMeters,specs},met,src,t,dt=2) {
  const [near,far]=specs;
  const sx=src%N, sy=Math.floor(src/N);
  const [u,v]=met.get(t);
  const steps=[];
  const seconds=dt*3600;
  for (let step=-1; step<=far.trail_hours/dt; step++) {
    const isBase=step<0, age=step*dt;
    let x=sx, y=sy, valid=true;
    for (let h=t-age; h<t; h+=dt) {
      const [uh,vh]=met.get(h);
      const dx=sample(uh,x,y)*seconds/cellMeters, dy=sample(vh,x,y)*seconds/cellMeters;
      x+=dx;
      y+=dy;
      if (x<0 || y<0 || x>N-1 || y>N-1) { valid=false; break; }
    }
    if (!valid) continue;
    const east=isBase ? patch(u,sx,sy) : sample(u,x,y);
    const north=isBase ? patch(v,sx,sy) : sample(v,x,y);
    const speed=Math.hypot(east,north);
    const ux=speed<1e-8 ? 1 : f32(east/speed), uy=speed<1e-8 ? 0 : f32(north/speed);
    const growth=isBase ? 0 : Math.sqrt(Math.max(age,1e-6));
    // This shift uses the fixed spec adv_hours, independent of the integration step.
    const shift=isBase ? f32(speed*3600*near.adv_hours/cellMeters) : 0;
    const down=f32(Math.max(0.5,near.sigma0+near.sigma_speed_gain*speed+near.trail_sigma_growth*growth));
    const cross=f32(Math.max(0.5,near.sigma_cross_factor*near.sigma0+near.trail_cross_growth*growth));
    const a=age<=near.trail_hours ? Math.exp(-age/near.trail_decay_hours) : 0;
    const b=Math.exp(-age/far.trail_decay_hours);
    // Coordinates and Gaussian exponents use NumPy's float32 array arithmetic.
    // Trajectories, exponentials and accumulated weights stay in double precision.
    steps.push({isBase,cx:f32(x),cy:f32(y),ux,uy,down,cross,shift,a,b});
  }
  return steps;
}

export function puffPair(meta,met,hgt,src,t,dt=2) {
  const {specs}=meta;
  const base=new Float64Array(P), short=new Float64Array(P), long=new Float64Array(P);
  for (const {isBase,cx,cy,ux,uy,down,cross,shift,a,b} of puffSteps(meta,met,src,t,dt)) {
    for (let i=0; i<P; i++) {
      const dx=f32(i%N-cx), dy=f32(Math.floor(i/N)-cy);
      const along=f32(f32(dx*ux)+f32(dy*uy));
      const across=f32(f32(dy*ux)-f32(dx*uy));
      const p=f32(f32(along-shift)/down), q=f32(across/cross);
      const puff=Math.exp(-0.5*f32(f32(p*p)+f32(q*q)));
      if (isBase) base[i]=puff;
      else {
        short[i]+=a*puff;
        long[i]+=b*puff;
      }
    }
  }
  return [short,long].map((trail,c)=>{
    const s=specs[c], blend=s.blend_trail;
    let peak=0;
    for (const value of trail) peak=Math.max(peak,value);
    const field=new Float32Array(P);
    for (let i=0; i<P; i++) {
      const mixed=(1-blend)*base[i]+blend*(trail[i]/(peak>1e-12 ? peak : 1));
      field[i]=mixed*Math.exp(-Math.abs(f32(hgt[i]-hgt[src]))/s.h_scale_m);
    }
    return field;
  });
}

function normalize(dst,channel,a,mean,scale) {
  const offset=channel*P;
  for (let i=0; i<P; i++) dst[offset+i]=f32(a[i]-mean)/scale;
}

/** Turn each map 180 degrees without changing lag or channel order.
 * Negate the physical winds by accounting for each channel's normalization. */
export function turnInputs({normalization:s},inputs) {
  function turn(seq,names,means,stds) {
    const out=new Float32Array(seq.length);
    for (let base=0;base<seq.length;base+=P) {
      const c=(base/P)%names.length;
      const wind=['U10','V10','U500','V500'].includes(names[c]);
      const offset=wind ? f32(2*means[c]/stds[c]) : 0;
      for (let k=0;k<P;k++) {
        const x=seq[base+P-1-k];
        out[base+k]=wind ? -x-offset : x;
      }
    }
    return out;
  }
  return {
    x_seq:turn(inputs.x_seq,s.input_channel_names,s.x_mean,s.x_std),
    aux_seq:turn(inputs.aux_seq,s.aux_input_channel_names,s.aux_x_mean,s.aux_x_std),
    source_map_effective:inputs.source_map_effective.slice().reverse()
  };
}

/** Turn the second signed plume back and average into the first. */
export function averageInPlace(y,turned) {
  for (let k=0;k<P;k++) y[k]=(y[k]+turned[P-1-k])/2;
}

export function assembler(meta,grid,weather,src) {
  if (!Number.isInteger(src) || src<0 || src>=P) throw Error('Source outside grid');
  const stats=meta.normalization, cache=new Map(), source=new Float32Array(P);
  source[src]=1;
  return hour=>{
    const met=weather;
    for (const h of ladder(hour)) if (!met.has(h)) throw Error('Missing HRRR hour '+h);
    const x=new Float32Array(35*P), aux=new Float32Array(14*P);
    for (const [l,lag] of stats.history_lag_hours.entries()) {
      const fields=[...met.get(hour-lag),grid.hgt];
      fields.forEach((a,c)=>normalize(x,7*l+c,a,stats.x_mean[c],stats.x_std[c]));
    }
    for (const [l,lag] of stats.aux_history_lag_hours.entries()) {
      const t=hour-lag;
      const [u,v,,u500,v500,bl]=met.get(t);
      if (!cache.has(t)) cache.set(t,puffPair(meta,met,grid.hgt,src,t,2));
      const fields=[u,v,u500,v500,bl,...cache.get(t)];
      fields.forEach((a,c)=>normalize(aux,7*l+c,a,stats.aux_x_mean[c],stats.aux_x_std[c]));
    }
    for (const t of cache.keys()) if (t<=hour-4 || t>hour) cache.delete(t);
    return {x_seq:x,aux_seq:aux,source_map_effective:source};
  };
}
