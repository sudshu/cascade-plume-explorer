// Offline resources are separate from the IDB weather store. Cache the real
// CDN CORS URLs so the worker can serve both scripts and nested pthreads.
import {cdn,runtimeFiles} from './engine.mjs';
import {caseIndex} from './showcase.mjs';

const modules=['app','basemaps','basin','basin_ui','boot','cache','client','compare','engine','field','geo','gestures',
  'gpu-check',
  'hrrr','isolation','loading','map','naturalearth','offline','playback','preferences','preview','raster','scale',
  'places','scenario','science','search','showcase','storage','tour','view','weather','zarr'];

const gpuFiles=['gpu-weather','plume-gpu','kernels','plan','winograd'].map(name=>'web/'+name+'.mjs');
const common=['index.html','web/style.css','web/compare.css','web/static.css',
  'favicon.ico','favicon.svg','apple-touch-icon.png',
  ...modules.map(name=>'web/'+name+'.mjs'),
  ...['grid.bin','transform.bin','terrain.png','info.json','places.json','basin_co_sources.json','model.json','gpu_check.json',
    'naturalearth/naturalearth.json','naturalearth/ne_vectors.json','naturalearth/ne2_relief.jpg']
    .map(name=>'assets/'+name)];
export const shell=[...common,...gpuFiles,'web/wasm.js'];

export function offlineAssets(scope,local,gpu=false) {
  const dir=local ? scope+'ort/' : cdn;
  const engine=gpu ? [...gpuFiles,'assets/surface_fp16.json','assets/surface_fp16.bin'] :
    ['web/wasm.js','assets/spatial_fp32.onnx'];
  const list=[...common,...engine].map(file=>scope+file);
  if (!gpu) list.push(...runtimeFiles.map(file=>dir+file));
  return list;
}

export async function comparisonAssets() {
  const index=await caseIndex();
  const root='assets/showcase/';
  return [root+'index.json',...index.flatMap(({id})=>
    ['case.json','wrf.plm','emu.plm'].map(name=>root+encodeURIComponent(id)+'/'+name))];
}

export class Offline {
  constructor(controlled,basin,prepare) {
    this.scope=new URL('./',document.baseURI).href;
    this.key='plume-static-v1@'+this.scope;
    this.prepare=prepare;
    const query=new URLSearchParams(location.search);
    this.local=query.get('runtime')==='local';
    this.forceORT=['onnx','wasm'].includes(query.get('ep'));
    this.extra=(basin?.offline || []).map(path=>this.scope+path);
    this.enabled=controlled && !!globalThis.caches;
  }
  assets(gpu) { return [...offlineAssets(this.scope,this.local,gpu),...this.extra]; }
  async status() {
    if (!this.enabled) return 'Offline use requires an active service worker on HTTPS or localhost.';
    const cache=await caches.open(this.key);
    const keys=new Set((await cache.keys()).map(r=>r.url));
    const kinds=this.engine ? [this.engine.kind==='plume'] : this.forceORT ? [false] : [true,false];
    const saved=kinds.some(gpu=>this.assets(gpu).every(url=>keys.has(url)));
    const cases=keys.has(this.scope+'assets/showcase/index.json');
    return (saved?'App and model saved.':'Save the app before you go offline.')+
      (cases?' Compare saved.':'');
  }
  async save(compare=false) {
    if (!this.enabled) throw Error('Offline storage is unavailable in this browser.');
    if (!compare) {
      this.engine=await this.prepare();
      if (this.engine.changing) await this.engine.changing;
    }
    const list=compare ? (await comparisonAssets()).map(path=>this.scope+path) :
      this.assets(this.engine.kind==='plume');
    const cache=await caches.open(this.key);
    await cache.addAll(list.map(url=>new Request(url,{mode:'cors',credentials:'omit',
      headers:url.startsWith(this.scope) ? {'X-Plume-Refresh':'1'} : {},
      cache:'reload',referrerPolicy:'no-referrer'})));
    return this.status();
  }
}
