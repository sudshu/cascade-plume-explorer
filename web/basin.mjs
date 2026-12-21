/** BCO1. A logarithmic CO field and two signed wind components per cell. */
import {HOUR} from './science.mjs';
import {readBytes} from './loading.mjs';

export function decodeBasin(buffer,grid,basin,event) {
  const data=new DataView(buffer);
  if (buffer.byteLength<32 || data.getUint32(0)!==0x42434f31) throw Error('Invalid CO case.');
  const rows=data.getUint16(4,true), cols=data.getUint16(6,true);
  const count=data.getUint16(8,true), step=data.getUint16(10,true);
  const start=data.getFloat64(12,true)*1000;
  const hash=Array.from(new Uint8Array(buffer,24,8),x=>x.toString(16).padStart(2,'0')).join('');
  if (rows!==grid.rows || cols!==grid.cols || ![1,2].includes(step) ||
      start!==Date.parse(event.start_utc) || (count-1)*step!==event.hours ||
      data.getUint16(20,true)!==basin.n || data.getUint16(22,true)!==Number(basin.mode==='footprint') ||
      hash!==basin.fingerprint) throw Error('CO case and inventory do not match. Refresh the app files.');
  const n=rows*cols, size=8+3*n;
  if (buffer.byteLength!==32+count*size) throw Error('Incomplete CO case.');
  const frames=[];
  for (let k=0;k<count;k++) {
    const offset=32+size*k;
    const dy=data.getFloat32(offset,true), dw=data.getFloat32(offset+4,true);
    if (!(dy>0 && dy<=1 && dw>0 && dw<=100)) throw Error('Invalid CO case scale.');
    const bytes=new Uint8Array(buffer,offset+8,3*n);
    const y=new Float32Array(n), u=new Float32Array(n), v=new Float32Array(n);
    for (let i=0;i<n;i++) {
      const a=bytes[3*i], b=bytes[3*i+1], c=bytes[3*i+2];
      y[i]=Math.expm1((a+((b&15)<<8))*dy)/100;
      u[i]=((b>>4)+((c&3)<<4)-31)*dw;
      v[i]=((c>>2)-31)*dw;
      if (!Number.isFinite(y[i])) throw Error('Invalid CO case values.');
    }
    frames.push({rows,cols,time:start+k*step*HOUR,y,u,v,origin:'analysis'});
  }
  return {frames,step};
}

export async function loadBasin(grid,basin,start,signal,report) {
  const event=basin.cases.find(c=>Date.parse(c.start_utc)===start);
  if (!event) throw Error('Choose a ready-made CO case.');
  const url='assets/basin/'+encodeURIComponent(event.id)+'.bco';
  const response=await fetch(url,{signal,mode:'same-origin'});
  if (!response.ok) throw Error('This CO case is unavailable. Check the connection or the saved case files.');
  const buffer=await readBytes(response,report);
  return decodeBasin(buffer,grid,basin,event);
}
