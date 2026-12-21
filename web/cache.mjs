/** One atomic IndexedDB record per analysis hour or 48-lead cycle. Only the
 * small catalog needs to be scanned to count bytes, show coverage or replay. */
import {HOUR} from './science.mjs';

export const analysisKey=t=>'a:'+t;
export const forecastKey=t=>'f:'+t;
const iso=h=>new Date(h*HOUR).toISOString();

export function summarize(records) {
  const catalog=new Map(records.map(item=>[item.key,item]));
  const available=item=>!item.deps || item.deps.every(k=>catalog.has(k));
  const hours=[], cycles=[], saved=[];
  let bytes=0, filled=0;
  for (const item of catalog.values()) {
    if (!available(item)) continue;
    bytes+=item.bytes||0;
    if (item.key.startsWith('a:')) {
      hours.push(item.time);
      if (item.bracket) filled++;
    } else if (item.key.startsWith('f:')) cycles.push(item.time);
    else if (item.run) saved.push(item.run);
  }
  const spans=[];
  for (const h of hours.sort((a,b)=>a-b)) {
    const last=spans.at(-1);
    if (last && last[1]+1===h) last[1]=h;
    else spans.push([h,h]);
  }
  return {bytes,hours:hours.length,filled,coverage:spans.map(pair=>pair.map(iso)),
    cycles:cycles.sort((a,b)=>b-a),saved:saved.sort((a,b)=>b.start-a.start)};
}

export class WeatherCache {
  constructor(db) { this.db=db; }
  async transaction(mode, work) {
    if (!this.db) throw Error('Browser weather storage is unavailable.');
    const tx=this.db.transaction(['tiles','catalog'],mode);
    return new Promise((resolve,reject)=>{
      tx.onabort=()=>reject(tx.error || Error('Weather storage was interrupted.'));
      tx.oncomplete=()=>resolve(request?.result);
      const request=work(tx.objectStore('tiles'),tx.objectStore('catalog'));
    });
  }
  async read(key) {
    if (!this.db) return;
    return this.transaction('readonly',tiles=>tiles.get(key));
  }
  async records() {
    if (!this.db) return [];
    return this.transaction('readonly',(_,list)=>list.getAll());
  }
  async summary() { return summarize(await this.records()); }
  async store(key,time,chunks,bracket) {
    const item={key,time,bytes:chunks?.reduce((n,c)=>n+c.byteLength,0)||0};
    if (bracket) Object.assign(item,{bracket,deps:bracket.map(analysisKey)});
    await this.transaction('readwrite',(tiles,list)=>{
      tiles.put(bracket ? {bracket} : {chunks},key);
      list.put(item);
    });
  }
  async keep(run,deps) {
    // Verify all compressed payloads, including interpolation endpoints,
    // in the same transaction that publishes the replay.
    const key=['run',run.start,run.hours,run.step,run.cycle,run.cutoff].join(':');
    let missing=false;
    await this.transaction('readwrite',(tiles,list)=>{
      const keys=tiles.getAllKeys();
      keys.onsuccess=()=>{
        const found=new Set(keys.result);
        missing=deps.some(k=>!found.has(k));
        if (!missing) list.put({key,run,deps});
      };
    });
    if (missing) throw Error('Some weather could not be saved. Check storage space, then run again.');
  }
  clear() {
    return this.transaction('readwrite',(tiles,list)=>{tiles.clear();list.clear();});
  }
}

export async function openWeatherCache(scope) {
  try {
    const db=await new Promise((resolve,reject)=>{
      const open=indexedDB.open('plume-hrrr-v1@'+scope,1);
      open.onupgradeneeded=()=>{
        open.result.createObjectStore('tiles');
        open.result.createObjectStore('catalog',{keyPath:'key'});
      };
      open.onsuccess=()=>resolve(open.result);
      open.onerror=()=>reject(open.error);
      open.onblocked=()=>reject(Error('Close other tabs to enable storage.'));
    });
    db.onversionchange=()=>db.close();
    return new WeatherCache(db);
  } catch { return new WeatherCache(null); }
}
