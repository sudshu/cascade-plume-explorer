/** Read-only HRRR surface Zarr v2 subset. No lengths from the archive control
 * the output shape. All offsets below are relative to the current stream. */
import {halves} from './science.mjs';

export const FIELDS = ['10m_above_ground/UGRD','10m_above_ground/VGRD','surface/PRES',
  '500mb/UGRD','500mb/VGRD','surface/HPBL'];
const TILE=150, AREA=TILE*TILE, SIDE=243;
export const CELLS=SIDE*SIDE;
export const TILES=FIELDS.flatMap((field,c)=>[2,3].flatMap(j=>[1,2].map(i=>({field,c,j,i}))));

function check(ok) {
  if (!ok) throw Error('Invalid HRRR Blosc/LZ4 chunk. Check archive format or clear downloaded weather.');
}

function lz4(raw, pos, end, dest, at, limit) {
  const start=at;
  function length(n) {
    if (n===15) {
      let extra;
      do { check(pos<end); extra=raw[pos++]; n+=extra; } while (extra===255);
    }
    return n;
  }
  while (pos<end) {
    const token=raw[pos++];
    const literals=length(token>>4);
    check(pos+literals<=end && at+literals<=limit);
    for (let i=0;i<literals;i++) dest[at++]=raw[pos++];
    if (pos===end) break;
    check(pos+2<=end);
    const distance=raw[pos++] | (raw[pos++]<<8);
    const count=4+length(token&15);
    check(distance>0 && distance<=at-start && at+count<=limit);
    // Match ranges can overlap their destination.
    for (let i=0;i<count;i++,at++) dest[at]=dest[at-distance];
  }
  check(at===limit);
}

export function decodeChunk(buffer, leads=1) {
  const raw=buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  check((leads===1 || leads===48) && raw.length>=16);
  const header=new DataView(raw.buffer,raw.byteOffset,raw.byteLength);
  const word=i=>{check(i+4<=raw.length);return header.getUint32(i,true);};
  const flags=raw[2], width=raw[3], bytes=word(4), block=word(8);
  check(raw[0]===2 && (width===2 || width===4) && bytes===leads*AREA*width &&
        word(12)===raw.length && raw.length<=bytes+16);
  const out=new Uint8Array(bytes);
  if (flags&2) {
    check(raw.length===bytes+16);
    out.set(raw.subarray(16));
  } else {
    check((flags>>5)===1 && !(flags&4) && block>0 && block<=bytes);
    const count=Math.ceil(bytes/block);
    check(count<=4096 && 16+4*count<raw.length);
    const scratch=new Uint8Array(block);
    let consumed=16+4*count;
    for (let b=0;b<count;b++) {
      let pos=word(16+4*b);
      const begin=pos, offset=b*block, size=Math.min(bytes-offset,block);
      check(pos>=16+4*count);
      const streams=(flags&16) || size<block ? 1 : width;
      const slice=size/streams;
      check(Number.isInteger(slice));
      for (let k=0;k<streams;k++) {
        const n=word(pos);
        pos+=4;
        check(n>0 && pos+n<=raw.length);
        if (n===slice) scratch.set(raw.subarray(pos,pos+n),k*slice);
        else lz4(raw,pos,pos+n,scratch,k*slice,(k+1)*slice);
        pos+=n;
      }
      consumed+=pos-begin;
      if (flags&1) {
        const pixels=Math.floor(size/width);
        for (let c=0;c<width;c++) {
          let q=offset+c;
          for (let k=0;k<pixels;k++,q+=width) out[q]=scratch[c*pixels+k];
        }
        out.set(scratch.subarray(pixels*width,size),offset+pixels*width);
      } else out.set(scratch.subarray(0,size),offset);
    }
    check(consumed===raw.length);
  }
  if (width===4) return new Float32Array(out.buffer);
  const half=new Uint16Array(out.buffer), values=new Float32Array(half.length);
  for (let i=0;i<half.length;i++) values[i]=halves[half[i]];
  return values;
}

/** Write just the intersection with rows 329..571, columns 163..405.
 * Each forecast plane corresponds to lead index+1. Ignore fills outside LA. */
export function cropTile(dest, values, {j,i}) {
  const y0=TILE*j-329, x0=TILE*i-163;
  const left=Math.max(0,x0), right=Math.min(SIDE,x0+TILE);
  check((j===2 || j===3) && (i===1 || i===2) && dest.length*AREA===values.length*CELLS);
  for (let t=0;t<dest.length/CELLS;t++) {
    for (let y=Math.max(0,y0);y<Math.min(SIDE,y0+TILE);y++) {
      let p=t*AREA+(y-y0)*TILE+left-x0, q=t*CELLS+y*SIDE+left;
      for (let x=left;x<right;x++) {
        const v=values[p++];
        if (!Number.isFinite(v) || v < -9000) throw Error('Invalid or missing HRRR values in the LA window.');
        dest[q++]=v;
      }
    }
  }
}

export const newCrops=leads=>FIELDS.map(()=>new Float32Array(leads*CELLS));

export function readTransform(buffer) {
  const n=199*199;
  if (buffer.byteLength!==n*22) throw Error('Incomplete HRRR grid transform.');
  return {cos:new Float64Array(buffer,0,n),sin:new Float64Array(buffer,8*n,n),
    hgt:new Float32Array(buffer,16*n,n),index:new Uint16Array(buffer,20*n,n)};
}

export function regrid(raw, {cos,sin,index}, plane=0) {
  const offset=plane*CELLS;
  const fields=raw.map(a=>{
    if (a.length<offset+CELLS) throw Error('HRRR lead outside forecast.');
    const dst=new Float32Array(index.length);
    for (let i=0;i<index.length;i++) dst[i]=a[offset+index[i]];
    return dst;
  });
  for (const k of [0,3]) {
    const u=fields[k], v=fields[k+1];
    for (let i=0;i<index.length;i++) {
      const x=u[i], y=v[i];
      u[i]=x*cos[i]-y*sin[i];
      v[i]=x*sin[i]+y*cos[i];
    }
  }
  return fields;
}
