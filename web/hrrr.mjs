/** HRRR-Zarr on S3. The clock inside this module is integer UTC hours. */
import {HOUR,utcTime} from './science.mjs';
import {ladder} from './field.mjs';
import {FIELDS,TILES,decodeChunk,cropTile,newCrops,regrid} from './zarr.mjs';
import {analysisKey,forecastKey} from './cache.mjs';

// Four names of the same public bucket. An hour of weather is 24 small tiles, a
// run needs up to 101 hours and a browser opens only six connections per name.
export const mirrors=['https://hrrrzarr.s3.amazonaws.com/','https://hrrrzarr.s3.us-west-1.amazonaws.com/',
  'https://s3.us-west-1.amazonaws.com/hrrrzarr/','https://hrrrzarr.s3.dualstack.us-west-1.amazonaws.com/'];
const bucket=mirrors[0]+'sfc/';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const stamp=t=>utcTime(t*HOUR);
const utcNow=()=>Math.floor(Date.now()/HOUR);

export function zarrURL(t,fcst,field,key) {
  const iso=new Date(t*HOUR).toISOString();
  const date=iso.slice(0,10).replaceAll('-',''), hour=iso.slice(11,13);
  const group=date+'_'+hour+'z_'+(fcst?'fcst':'anl')+'.zarr';
  return bucket+[date,group,field,field,key].join('/');
}

/** At most `width` jobs at once. Each gets a slot number that no other running job has. */
export class Queue {
  constructor(width=6*mirrors.length) {this.free=Array.from({length:width},(_,k)=>k);this.tasks=[];}
  schedule(job) {
    return new Promise((resolve,reject)=>{
      this.tasks.push({job,resolve,reject});
      this.drain();
    });
  }
  drain() {
    while (this.free.length && this.tasks.length) {
      const {job,resolve,reject}=this.tasks.shift(), slot=this.free.shift();
      Promise.resolve(slot).then(job).then(resolve,reject).finally(()=>{this.free.push(slot);this.drain();});
    }
  }
}

// How long to wait for a tile to start arriving: five times the usual wait.
function usualWait() {
  const waits=[];
  return {
    add(ms) {waits.push(ms);if (waits.length>40) waits.shift();},
    limit() {
      if (waits.length<10) return 4000;
      return Math.min(8000,Math.max(1200,5*[...waits].sort((a,b)=>a-b)[waits.length>>1]));
    }
  };
}

/** Fetch through the name that belongs to a queue slot. Now and then the archive leaves
 * one request unanswered for many seconds. Ask again under another name, once, and use
 * whichever answers first. A slow but arriving tile is never requested twice. */
export function mirrored({load=(...args)=>globalThis.fetch(...args),patience,onPatience=()=>{}}={}) {
  const usual=usualWait();
  return (url,options,slot=0)=>new Promise((resolve,reject)=>{
    const started=performance.now(), tries=[], outer=options.signal;
    let open=0, settled=false, timer;
    const stop=()=>tries.forEach(c=>c.abort());
    const settle=(fn,value)=>{
      settled=true;
      clearTimeout(timer);
      fn(value);
    };
    const start=k=>{
      const c=new AbortController();
      tries.push(c);
      open++;
      load(url.replace(mirrors[0],mirrors[k%mirrors.length]),{...options,signal:c.signal}).then(response=>{
        if (settled) return;
        usual.add(performance.now()-started);
        // Keep the winner abortable: its body is still arriving.
        for (const other of tries) if (other!==c) other.abort();
        settle(resolve,response);
      },error=>{ if (--open===0 && !settled) settle(reject,error); });
    };
    if (outer?.aborted) { reject(new DOMException('Run replaced.','AbortError')); return; }
    outer?.addEventListener('abort',stop,{once:true});
    const ms=patience ? patience() : usual.limit();
    onPatience(ms);
    timer=setTimeout(()=>{ if (!settled) start(slot+2); },ms);
    start(slot);
  });
}

export function check(signal) {
  if (signal?.aborted) throw new DOMException('Run replaced.','AbortError');
}

// Limit a misdirected request before buffering it. A 48-plane f4 Blosc
// memcpy frame is the largest valid response. Do not cache HTTP errors.
async function readBody(response,max) {
  if (+response.headers?.get('content-length')>max) throw Error('Oversized HRRR response.');
  if (!response.body?.getReader) {
    const body=await response.arrayBuffer();
    if (body.byteLength>max) throw Error('Oversized HRRR response.');
    return body;
  }
  const reader=response.body.getReader(), pieces=[];
  let size=0;
  while (true) {
    const {done,value}=await reader.read();
    if (done) break;
    size+=value.length;
    if (size>max) { await reader.cancel(); throw Error('Oversized HRRR response.'); }
    pieces.push(value);
  }
  const bytes=new Uint8Array(size);
  let at=0;
  for (const p of pieces) {bytes.set(p,at);at+=p.length;}
  return bytes.buffer;
}

export async function discoverCycle(probe,now=utcNow()) {
  const base=Math.floor(now/6)*6;
  for (let cycle=base;cycle>=base-36;cycle-=6) {
    const metadata=await probe(cycle);
    if (metadata?.shape?.[0]>=48 && metadata.chunks?.[0]===48 &&
        metadata.chunks[1]===150 && metadata.chunks[2]===150) return cycle;
  }
  return null;
}

// A newly issued analysis often trails wall time by more than an hour.
// Choose a start whose pre-start history can end on a published analysis.
// Do not splice forecast leads into the history before the selected start.
export async function latestStart(cycle,available,now=utcNow()) {
  if (now>=cycle+48) return cycle;
  for (let t=now-1;t>=cycle;t--) if (await available(t)) return t+1;
  return cycle;
}

export class Archive {
  constructor({cache,transform,request=mirrored(),queue=new Queue(),onCrops,onWarning=()=>{}}) {
    Object.assign(this,{cache,transform,request,queue,onCrops,onWarning});
    this.incomplete=new Map();
  }

  get(url,signal,max) {
    return this.queue.schedule(async slot=>{
      for (let attempt=0;attempt<3;attempt++) {
        check(signal);
        const controller=new AbortController(), stop=()=>controller.abort();
        const timeout=setTimeout(stop,45000);
        signal?.addEventListener('abort',stop,{once:true});
        try {
          const r=await this.request(url,{signal:controller.signal,mode:'cors',credentials:'omit',
            redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'},slot+attempt);
          if (r.status===404) return null;
          if (!r.ok) throw Error('HTTP '+r.status);
          return await readBody(r,max);
        } catch (e) {
          check(signal);
          if (attempt===2 || globalThis.navigator?.onLine===false)
            throw Error('Could not download HRRR weather from '+new URL(url).host+
              ' ('+e.message+'). Check your connection or choose a saved period.');
        } finally {
          clearTimeout(timeout);
          signal?.removeEventListener('abort',stop);
        }
        await wait(300*(attempt+1));
      }
    });
  }

  latest(signal,now) {
    return discoverCycle(async cycle=>{
      // Metadata can precede the final uploaded tile. On refresh, skip
      // a known partial cycle briefly and look for the preceding full one.
      if (this.incomplete.get(cycle)>Date.now()) return null;
      const data=await this.get(zarrURL(cycle,true,FIELDS[0],'.zarray'),signal,65536);
      return data && JSON.parse(new TextDecoder().decode(data));
    },now);
  }

  async save(...args) {
    try { await this.cache.store(...args); }
    catch { this.onWarning('Weather storage failed. Check available browser space before going offline.'); }
  }

  async bundle(t,fcst,signal,onTile,storedOnly=false) {
    check(signal);
    const key=fcst?forecastKey(t):analysisKey(t);
    let record;
    try { record=await this.cache.read(key); }
    catch { this.onWarning('Could not read cached weather.'); }
    check(signal);
    if (record?.bracket) return record;
    if (storedOnly && !record) return null;
    const count=fcst?48:1;
    const crops=newCrops(count);
    let done=0;
    const decode=(chunk,tile)=>{
      cropTile(crops[tile.c],decodeChunk(chunk,count),tile);
      if (fcst) onTile?.(++done);
    };
    if (record) {
      for (const [idx,tile] of TILES.entries()) {
        check(signal);
        decode(record.chunks[idx],tile);
        if (fcst) await wait(0);
      }
    } else {
      // Only publish complete, validated bundles. A missing key cancels
      // the rest of this hour without affecting the other 14 analyses.
      const controller=new AbortController(), cancel=()=>controller.abort();
      signal?.addEventListener('abort',cancel,{once:true});
      let absent=false;
      try {
        const chunks=await Promise.all(TILES.map(async tile=>{
          const path=(fcst?'0.':'')+tile.j+'.'+tile.i;
          const chunk=await this.get(zarrURL(t,fcst,tile.field,path),controller.signal,count*90000+16);
          check(controller.signal);
          if (!chunk) {absent=true;throw Error('Missing HRRR tile.');}
          decode(chunk,tile);
          return chunk;
        }));
        check(signal);
        await this.save(key,t,chunks);
      } catch (error) {
        cancel();
        check(signal);
        if (absent) {
          if (fcst) this.incomplete.set(t,Date.now()+60000);
          return null;
        }
        throw Error(stamp(t)+' · '+error.message);
      } finally { signal?.removeEventListener('abort',cancel); }
    }
    check(signal);
    this.onCrops?.(t,fcst,crops);
    const fields=[];
    for (let i=0;i<count;i++) {
      if (i && i%8===0) { await wait(0); check(signal); }
      fields.push(regrid(crops,this.transform,i));
    }
    return {fields,cached:!!record};
  }
}

// Only direct analyses may bracket a gap. Never extrapolate or recursively
// fill long gaps. The nearest-neighbor map and rotation are linear in time.
export async function fillHour(t,read,known=null) {
  const side=async sign=>{
    for (const d of [1,2]) {
      const h=t+sign*d;
      if (known && !known.includes(h)) continue;
      const data=await read(h);
      if (data) return [h,data];
    }
    throw Error('Missing HRRR analysis at '+stamp(t)+'. Need an analysis on each side within 2 hours. Choose another window.');
  };
  const [[a,left],[b,right]]=await Promise.all([side(-1),side(1)]);
  const weight=(t-a)/(b-a);
  const fields=left.map((values,c)=>{
    const out=new Float32Array(values.length);
    for (let i=0;i<out.length;i++) out[i]=values[i]+weight*(right[c][i]-values[i]);
    return out;
  });
  return {fields,bracket:[a,b]};
}

export function frameHours({start,hours,step}) {
  return Array.from({length:1+hours/step},(_,i)=>start+i*step);
}

export function neededHours(run) {
  // Set insertion order is the first frame's ladder, then the still-missing
  // hours of the second, etc. Odd frames have their own odd-hour history.
  return [...new Set(frameHours(run).flatMap(ladder))];
}

export async function analysisCutoff(run,needed,read,now) {
  const floor=Math.max(run.cycle,run.start-1);
  for (const t of [...needed].sort((a,b)=>b-a)) {
    if (t<=floor) break;
    if (t<=now && await read(t)) return t;
  }
  return floor;
}

export class RunWeather {
  constructor(archive,run,signal,notify=()=>{},now=utcNow()) {
    this.run={...run};
    Object.assign(this,{archive,signal,notify,now});
    this.needed=neededHours(run);
    this.weather=new Map();
    this.raw=new Map();
    this.filled=new Map();
    this.deps=new Set();
    this.origins={cache:0,hrrrzarr:0,forecast:0,filled:0};
    this.pending=new Map();
  }
  direct(t) {
    if (t>this.now) return Promise.resolve(null);
    if (!this.raw.has(t)) {
      const local=this.run.storedOnly || globalThis.navigator?.onLine===false;
      this.raw.set(t,this.archive.bundle(t,false,this.signal,null,local));
    }
    return this.raw.get(t);
  }
  async prepare() {
    const r=this.run;
    if (r.cycle==null) return {};
    if (r.start<r.cycle || r.start+r.hours>r.cycle+48) throw Error('Select a window inside the 48-hour HRRR forecast.');
    if (r.cutoff==null) {
      r.cutoff=await analysisCutoff(r,this.needed,async t=>(await this.direct(t))?.fields,this.now);
    }
    const first=frameHours(r).findIndex(t=>t>r.cutoff);
    return {forecast_from:first<0?null:first,analysis_through:new Date(r.cutoff*HOUR).toISOString()};
  }
  async forecast() {
    const {cycle,storedOnly}=this.run;
    this.fc??=this.archive.bundle(cycle,true,this.signal,
      n=>this.notify({chunks:n}),storedOnly || globalThis.navigator?.onLine===false);
    const bundle=await this.fc;
    if (!bundle) throw Error('The 48-hour forecast issued '+stamp(cycle)+' is incomplete. Refresh Forecast or select saved weather.');
    this.deps.add(forecastKey(cycle));
    return bundle.fields;
  }
  async analysis(t) {
    const item=await this.direct(t);
    this.deps.add(analysisKey(t));
    if (item?.fields) {
      this.origins[item.cached?'cache':'hrrrzarr']++;
      return item.fields[0];
    }
    if (!item && (this.run.storedOnly || globalThis.navigator?.onLine===false))
      throw Error('Missing '+stamp(t)+' offline. Connect to load the required analysis history.');
    const {fields,bracket}=await fillHour(t,async h=>(await this.direct(h))?.fields?.[0],item?.bracket);
    check(this.signal);
    this.filled.set(t,bracket);
    for (const h of bracket) this.deps.add(analysisKey(h));
    this.origins.filled++;
    if (!item) await this.archive.save(analysisKey(t),t,null,bracket);
    return fields;
  }
  async load(t) {
    const {cycle,cutoff}=this.run;
    let fields;
    if (cycle!=null && t>cutoff) {
      fields=(await this.forecast())[t-cycle-1];
      this.origins.forecast++;
    } else fields=await this.analysis(t);
    check(this.signal);
    this.weather.set(t,fields);
    this.notify({loaded:this.weather.size});
  }
  async ensure(times) {
    check(this.signal);
    await Promise.all(times.map(t=>{
      if (!this.pending.has(t)) this.pending.set(t,this.load(t));
      return this.pending.get(t);
    }));
    check(this.signal);
  }
  frame(t) { return this.ensure(ladder(t)); }
  gaps(t) { return ladder(t).filter(h=>this.filled.has(h)); }
  async keep() {
    if (!this.needed.every(t=>this.weather.has(t))) throw Error('Wait for all weather hours to load.');
    await this.archive.cache.keep(this.run,[...this.deps]);
  }
}
