import {P,N,ladder,assembler} from './field.mjs';

// Deterministic physical fields. No HRRR download, even for a first offline launch.
export function checkScene() {
  const hour=28, source=84*N+87;
  const states=[0,1,2].map(k=>{
    const a=[1+k*.5,-1+k*.25,100000,7-k,3+k,360+90*k].map(v=>new Float32Array(P).fill(v));
    for (let p=0;p<P;p++) {
      a[0][p]+=(p%N-99)/128;
      a[1][p]+=((p/N|0)-99)/128;
    }
    return a;
  });
  return {hour,source,weather:new Map(ladder(hour).map((h,i)=>[h,states[i%3]]))};
}

// The sample grid includes a denser patch around the peak and non-plume cells.
export function checkOutput(y,{indices,values}) {
  if (y?.length!==P || !y.every(Number.isFinite) || !(indices?.length>=100) ||
      indices.length!==values?.length) throw Error('Invalid model check data.');
  let sum=0,squares=0,error=0;
  for (let i=0;i<indices.length;i++) {
    const v=values[i], d=Math.abs(y[indices[i]]-v);
    if (!(d<=0.01+0.01*Math.abs(v)) || (v<1 && d>0.01))
      throw Error('Model check failed at cell '+indices[i]+', expected '+v+', got '+y[indices[i]]);
    sum+=v;
    squares+=v*v;
    error+=d*d;
  }
  const r2=1-error/(squares-sum*sum/values.length);
  if (!(r2>=0.99999)) throw Error('Model check failed with R² '+r2);
}

export async function checkBackend(backend,meta,hgt,reference) {
  const scene=checkScene();
  const {y}=backend.runScene ? await backend.runScene(scene,{average:false}) :
    await backend.run(assembler(meta,{hgt},scene.weather,scene.source)(scene.hour));
  checkOutput(y,reference);
  backend.releaseWeather?.();
}
