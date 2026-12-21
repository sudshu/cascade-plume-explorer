// Offline resources are separate from the IDB weather store. Cache the real
// CDN CORS URLs so the worker can serve both scripts and nested pthreads.
import {cdn,runtimeFiles} from './engine.mjs';
import {caseIndex} from './showcase.mjs';

const modules=['app','basemaps','basin','basin_ui','boot','cache','client','compare','engine','field','geo','gestures',
  'hrrr','isolation','loading','map','naturalearth','offline','playback','preferences','preview','raster','scale',
  'places','scenario','science','search','showcase','storage','tour','view','weather','zarr'];

export const shell=['index.html','web/style.css','web/compare.css','web/static.css','web/wasm.js',
  'favicon.ico','favicon.svg','apple-touch-icon.png',
  ...modules.map(name=>'web/'+name+'.mjs'),
  ...['grid.bin','transform.bin','terrain.png','info.json','places.json','basin_co_sources.json','model.json','spatial_fp32.onnx',
    'naturalearth/naturalearth.json','naturalearth/ne_vectors.json','naturalearth/ne2_relief.jpg']
    .map(name=>'assets/'+name)];

export function offlineAssets(scope,local) {
  const dir=local ? scope+'ort/' : cdn;
  return [...shell.map(file=>scope+file),...runtimeFiles.map(file=>dir+file)];
}

export async function comparisonAssets() {
  const index=await caseIndex();
  const root='assets/showcase/';
  return [root+'index.json',...index.flatMap(({id})=>
    ['case.json','wrf.plm','emu.plm'].map(name=>root+encodeURIComponent(id)+'/'+name))];
}

export class Offline {
  constructor(controlled,basin) {
    this.scope=new URL('./',document.baseURI).href;
    this.key='plume-static-v1@'+this.scope;
    this.assets=offlineAssets(this.scope,new URLSearchParams(location.search).get('runtime')==='local');
    for (const path of basin?.offline || []) this.assets.push(this.scope+path);
    this.enabled=controlled && !!globalThis.caches;
  }
  async status() {
    if (!this.enabled) return 'Offline use requires an active service worker on HTTPS or localhost.';
    const cache=await caches.open(this.key);
    const keys=new Set((await cache.keys()).map(r=>r.url));
    const saved=this.assets.every(url=>keys.has(url));
    const cases=keys.has(this.scope+'assets/showcase/index.json');
    return (saved?'App and runtime saved.':'Save the app before you go offline.')+
      (cases?' Compare saved.':'');
  }
  async save(compare=false) {
    if (!this.enabled) throw Error('Offline storage is unavailable in this browser.');
    const list=compare ? (await comparisonAssets()).map(path=>this.scope+path) : this.assets;
    const cache=await caches.open(this.key);
    await cache.addAll(list.map(url=>new Request(url,{mode:'cors',credentials:'omit',
      headers:url.startsWith(this.scope) ? {'X-Plume-Refresh':'1'} : {},
      cache:'reload',referrerPolicy:'no-referrer'})));
    return this.status();
  }
}
