/** Reader for the local WRF-Chem and emulator PLM1 sequences. */
import {decodeFrame, HOUR} from './science.mjs';

const files = new Map();
function read(path, kind='json') {
  if (!files.has(path)) {
    const pending = fetch('assets/showcase/'+path).then(response=>{
      if (!response.ok) throw Error('Comparison file unavailable. Connect or save Compare for offline use.');
      return response[kind]();
    }).catch(error=>{files.delete(path);throw error;});
    files.set(path,pending);
  }
  return files.get(path);
}

export async function caseIndex() {
  return (await read('index.json')).cases;
}

/** Array-compatible timeline, retaining only four decoded samples per side.
 * Check each small header up front without expanding any float16 plane. */
export function sequence(buffer, meta, grid) {
  const {frame_bytes:size,n_frames:count,times_utc:times} = meta;
  if (count<2 || size!==16+8*grid.rows*grid.cols || times.length!==count ||
      buffer.byteLength!==size*count || meta.metrics.frame_r2.length!==count) {
    throw Error('Incomplete comparison data.');
  }
  const view = new DataView(buffer);
  const cache = new Map(), frames = new Array(count);
  for (let i=0;i<count;i++) {
    const offset=i*size;
    if (view.getUint32(offset)!==0x504c4d31 || view.getUint16(offset+4,true)!==grid.rows ||
        view.getUint16(offset+6,true)!==grid.cols ||
        view.getFloat64(offset+8,true)*1000!==Date.parse(times[i]) ||
        Date.parse(times[i])!==Date.parse(times[0])+i*meta.frame_step_h*HOUR) {
      throw Error('Comparison times or grid do not match.');
    }
    Object.defineProperty(frames,i,{enumerable:true,get(){
      if (!cache.has(i)) {
        cache.set(i,decodeFrame(buffer.slice(offset,offset+size)));
        if (cache.size>4) cache.delete(cache.keys().next().value);
      }
      return cache.get(i);
    }});
  }
  return frames;
}

export async function loadCase(id, grid) {
  const base=encodeURIComponent(id)+'/';
  const meta=await read(base+'case.json');
  const [row,col]=meta.source_cell_row_col;
  if (meta.id!==id || row<0 || row>=grid.rows || col<0 || col>=grid.cols) {
    throw Error('Invalid comparison source.');
  }
  const k=row*grid.cols+col;
  const source={lat:grid.lat[k],lon:grid.lon[k],index:k,i:col,j:row};
  const [wrf,emulator]=await Promise.all(['wrf','emulator'].map(async side=>{
    const buffer=await read(base+encodeURIComponent(meta.files[side]),'arrayBuffer');
    return sequence(buffer,meta,grid);
  }));
  return {meta,source,wrf,emulator};
}
