/** Browser backend for the app's submit / preview / forecast interface. */
import {decodeGrid,HOUR} from './science.mjs';
import {nearest,contains} from './geo.mjs';
import {Archive,RunWeather,frameHours,latestStart,check} from './hrrr.mjs';
import {readTransform} from './zarr.mjs';
import {assembler,averageInPlace,N,turnInputs} from './field.mjs';
import {openWeatherCache} from './cache.mjs';
import {Engine} from './engine.mjs';
import {loadFile} from './loading.mjs';
import {loadBasin} from './basin.mjs';

const iso=h=>new Date(h*HOUR).toISOString();
let data,grid,model,transform,cache,archive,controlled;
let current,seq=0,modelPromise,background,dispatch=Promise.resolve();
let modelBytes,reportModel=()=>{};
const offline=()=>navigator.onLine===false;
export const busy=()=>!!background || !!current?.running;
export const canKeep=()=>!!current?.complete;
export const warning=()=>data.warning;

export async function initialize(isolation,report,onModel=()=>{}) {
  controlled=isolation.controlled;
  reportModel=onModel;
  const resource=(name,json)=>loadFile('assets/'+name,report,json);
  const [metadata,gridBytes,rotation,config,weatherCache]=await Promise.all([
    resource('info.json',true),resource('grid.bin'),resource('transform.bin'),
    resource('model.json',true),openWeatherCache(new URL('./',document.baseURI).href)
  ]);
  model=config;
  grid=decodeGrid(gridBytes);
  transform=readTransform(rotation);
  data=metadata;
  cache=weatherCache;
  archive=new Archive({cache,transform,onWarning:text=>{data.warning=text;}});
  if (!cache.db) data.warning='Browser storage is unavailable. Weather will last only for this run.';
  await info();
  return {info:data,grid};
}

export async function info() {
  data.offline=offline();
  data.storage=await cache.summary().catch(()=>({bytes:0,hours:0,cycles:[],coverage:[],saved:[]}));
  data.coverage=data.storage.coverage;
  return data;
}

export function describeCycle(cycle,message='') {
  const now=Date.now();
  return {cycle_utc:iso(cycle),now_utc:new Date(now).toISOString(),valid_from:iso(cycle+1),
    valid_to:iso(cycle+48),age_hours:now/HOUR-cycle,message};
}

export async function forecast() {
  const {storage}=await info();
  let cycle=null;
  if (!offline()) {
    try { cycle=await archive.latest(); } catch (error) {
      if (!storage.cycles.length) throw error;
    }
  }
  if (cycle!=null) {
    const start=await latestStart(cycle,async t=>(await archive.bundle(t,false))?.fields);
    await info();
    const message=start<Math.floor(Date.now()/HOUR)
      ? 'Start times are limited by the latest published analysis history.' : '';
    return {...describeCycle(cycle,message),latest_start:iso(start)};
  }
  if (storage.cycles.length) return describeCycle(storage.cycles[0],'Using downloaded weather.');
  return {};
}

export function sourceAt(grid,domain,hgt,{lat,lon}) {
  if (!contains(domain,lat,lon)) throw Error('Choose a source inside the 3 km model domain.');
  const index=nearest(grid,lat,lon),j=Math.floor(index/N),i=index%N;
  const lattice=j>=83 && j<=115 && i>=83 && i<=115;
  const basin=j>=60 && j<=96 && i>=68 && i<=120 && hgt[index]>.5 && hgt[index]<=900;
  return {index,j,i,lat:grid.lat[index],lon:grid.lon[index],tested:lattice||basin};
}

const defaultPredictions=engine=>engine.label==='WebGPU' ? 2 : 1;

// One promise for background preparation, overlapping runs and subsequent runs.
// Keep the downloaded bytes available if only runtime initialization failed.
export function prepareModel() {
  modelPromise??=(async()=>{
    const engine=new Engine(model,controlled);
    modelBytes??=await loadFile('assets/spatial_fp32.onnx',(_,loaded,total)=>
      reportModel({stage:'download',loaded,total}));
    reportModel({stage:'runtime'});
    await engine.open(modelBytes);
    reportModel({stage:'ready',predictions:defaultPredictions(engine)});
    return engine;
  })().catch(e=>{
    modelPromise=null;
    reportModel({stage:'error',error:e.message});
    throw e;
  });
  return modelPromise;
}

function enqueue(job) {
  const done=dispatch.then(job);
  dispatch=done.catch(()=>{});
  return done;
}

async function predict(state,t,assemble,predictions,signal) {
  function checkpoint() {
    check(state.controller.signal);
    check(signal);
  }
  let inputs,assembly;
  let {y,ms}=await enqueue(()=>{
    checkpoint();
    const start=performance.now();
    inputs=assemble(t);
    assembly=performance.now()-start;
    return state.engine.run(inputs);
  });
  checkpoint();
  if (predictions===2) {
    // Enqueue only after the first pass so a pending drag preview goes first.
    const turned=await enqueue(()=>{
      checkpoint();
      const start=performance.now();
      const rotated=turnInputs(model,inputs);
      assembly+=performance.now()-start;
      return state.engine.run(rotated);
    });
    checkpoint();
    averageInPlace(y,turned.y);
    ms+=turned.ms;
  }
  const [u,v,psfc]=state.context.weather.get(t);
  const {cycle,cutoff}=state.context.run;
  const forecast=cycle!=null && t>cutoff;
  return {rows:N,cols:N,y,u,v,psfc,time:t*HOUR,ms,assembly,
    origin:forecast?'forecast':'analysis',lead:forecast?t-cycle:null,
    gaps:state.context.gaps(t).map(iso)};
}

export function validate(scenario,now=Date.now()) {
  const start=Date.parse(scenario.start_utc)/HOUR,step=scenario.frame_step_h,hours=scenario.hours;
  const cycle=scenario.mode==='forecast'?Date.parse(scenario.cycle_utc)/HOUR:null;
  if (!Number.isInteger(start) || start<Date.UTC(2016,8,1)/HOUR+28)
    throw Error('Select a whole hour with 28 hours of HRRR history after September 1, 2016.');
  if (![1,2].includes(step) || !Number.isInteger(hours) || hours<=0 || hours%step)
    throw Error('Choose a duration divisible by the frame interval.');
  if (cycle==null) {
    if (![48,72].includes(hours) || (start+hours)*HOUR>now)
      throw Error('Choose a 48- or 72-hour past window ending by the current hour.');
  } else if (!Number.isInteger(cycle) || cycle%6 || start<cycle || start*HOUR>now || start+hours>cycle+48)
    throw Error('Start between issue time and now, and end by forecast hour 48.');
  const saved=scenario.saved;
  const match=saved && saved.start===start && saved.step===step && saved.hours===hours && saved.cycle===cycle;
  return {start,step,hours,cycle,...(match?{storedOnly:true,cutoff:saved.cutoff}:{})};
}

export function cancel() {
  current?.controller.abort();
  current=null;
}

export function submit(scenario,onStart,onProgress,onFrame,onError) {
  current?.controller.abort();
  const controller=new AbortController(), {signal}=controller;
  const state=current={id:++seq,controller,running:true,frames:[],scenario};
  const started=performance.now();
  async function execute() {
    if (scenario.basin) {
      // A packaged case has no model, weather plan or savable HRRR run.
      const progress=(stage,loaded=0,needed=0)=>onProgress({stage,loaded,needed,origins:{},
        seconds:(performance.now()-started)/1000,device:'Precomputed',done:state.frames.length});
      const result=await loadBasin(grid,data.basin,Date.parse(scenario.start_utc),signal,
        (n,total)=>{ if (!signal.aborted) progress('case',n,total); });
      check(signal);
      onStart({id:state.id,source:null,total:result.frames.length,step:result.step});
      for (const [k,frame] of result.frames.entries()) {
        state.frames.push(frame);
        onFrame(frame,k);
      }
      state.running=false;
      progress('complete');
      return;
    }
    const run=validate(scenario);
    state.predictions=scenario.predictions;
    state.source=sourceAt(grid,data.domain,transform.hgt,scenario);
    onStart({source:state.source,id:state.id});
    let chunks=0;
    const progress=(stage,extra={})=>{
      check(signal);
      const {context,frames,engine}=state;
      onProgress({stage,seconds:(performance.now()-started)/1000,done:frames.length,
        loaded:context.weather.size,needed:context.needed.length,origins:{...context.origins},
        chunks,device:engine?.label,predictions:state.predictions,...extra});
    };
    const ctx=state.context=new RunWeather(archive,run,signal,event=>{
      if (event.chunks) chunks=event.chunks;
      progress('weather');
    });
    progress(run.cycle==null?'loading':'checking');
    const times=frameHours(run);
    const loadFirst=async()=>{
      const plan=await ctx.prepare();
      progress('plan',plan);
      await ctx.frame(times[0]);
    };
    // Load the model while the first 15 analyses are in flight. From then
    // on, keep a small ordered queue so the network can work during inference.
    [state.engine]=await Promise.all([prepareModel(),loadFirst()]);
    check(signal);
    state.predictions??=defaultPredictions(state.engine);
    const assemble=assembler(model,transform,ctx.weather,state.source.index);
    const ready=[];
    for (const [k,t] of times.entries()) {
      if (k) {
        const failure=await ready[k];
        if (failure) throw failure;
      }
      progress('predicting');
      const pending=predict(state,t,assemble,state.predictions);
      for (let i=k+1;i<=Math.min(times.length-1,k+5);i++) {
        ready[i]??=ctx.frame(times[i]).catch(error=>error);
      }
      const frame=await pending;
      check(signal);
      state.frames.push(frame);
      onFrame(frame,k);
      progress('frame');
    }
    check(signal);
    state.complete=true;
    state.running=false;
    progress('complete');
  }
  execute().catch(error=>{
    if (signal.aborted) return;
    state.running=false;
    controller.abort();
    if (state.engine && !state.engine.backend) modelPromise=null;
    onError(error.message || String(error));
  });
}

export function preview(point,time,id,signal) {
  const state=current;
  if (!state?.engine || state.id!==id || !state.frames.some(f=>f.time===time))
    throw Error('Choose a ready frame.');
  const source=sourceAt(grid,data.domain,transform.hgt,point);
  return predict(state,time/HOUR,assembler(model,transform,state.context.weather,source.index),1,signal);
}

export function frameStats(frame) {
  if (!frame) return null;
  const {y,cols,time}=frame;
  let sum=0,peak=-Infinity,index=0;
  for (let i=0;i<y.length;i++) {
    sum+=y[i];
    if (y[i]>peak) {peak=y[i];index=i;}
  }
  return {time_utc:new Date(time).toISOString(),peak,sum,argmax:[Math.floor(index/cols),index%cols]};
}

export function debug(release) {
  return {
    stats:k=>frameStats(current?.frames[k]),
    get params() {
      if (!current?.context) return null;
      const {source,scenario,context,engine,frames}=current;
      const {saved,...settings}=scenario;
      const {type,rate}=release();
      return {...settings,predictions:current.predictions,type,rate_t_h:rate,source:{...source},row:source.j,col:source.i,
        cadence:'train2h',device:engine?.label,frames:frames.length,
        analysis_through:context.run.cutoff==null?null:iso(context.run.cutoff),
        filled_utc:[...context.filled.keys()].map(iso),
        brackets_utc:Object.fromEntries([...context.filled].map(([t,pair])=>[iso(t),pair.map(iso)]))};
    },
    get timings() {return current?.frames.map(({ms,assembly})=>({inference_ms:ms,assembly_ms:assembly}))||[];},
    get fallback() {return [...(current?.engine?.failures || [])];}
  };
}

export async function keep() {
  if (!current?.complete) throw Error('Finish a run first.');
  await current.context.keep();
}

export async function downloadForecast(report) {
  if (background) throw Error('A download is in progress.');
  background=new AbortController();
  try {
    const cycle=await archive.latest(background.signal);
    if (cycle==null) throw Error('No 48-hour cycle was found in the last 36 hours.');
    // Save issue-time through lead 48 at 1 h resolution. All 29 historical
    // analyses are necessary to allow either interval, including odd hours.
    const run={start:cycle,cycle,hours:48,step:1,cutoff:cycle};
    const ctx=new RunWeather(archive,run,background.signal,({chunks,loaded})=>{
      if (chunks) report('Saving forecast chunks · '+chunks+'/24');
      else report('Checking weather · '+loaded+'/77 hours');
    });
    await ctx.prepare();
    await ctx.forecast();
    for (const t of frameHours(run)) await ctx.frame(t);
    await ctx.keep();
    return cycle;
  } finally {background.abort();background=null;}
}

export async function clearWeather() {
  if (busy()) throw Error('Wait for the active run or download to finish.');
  if (current) current.complete=false;
  await cache.clear();
  data.warning='';
}
