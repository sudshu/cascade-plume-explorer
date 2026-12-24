/** Shared map downloads, first-frame progress and buffering feedback. */
const STALL_MS = 20_000;
const ratio = ({loaded,total}) => total>0 ? Math.min(1,loaded/total) : null;
const mb = bytes => Math.round(bytes/1e6);
const $ = id => document.getElementById(id);

export function fileError(name,status) {
  const host=globalThis.location?.host;
  return Error('Could not load '+name+(host ? ' from '+host : '')+
    (status ? ' (HTTP '+status+')' : '')+'. Check the connection or the saved app files.');
}

// Content-Length describes the encoded body. Only compare it with the bytes
// returned by fetch when no decompression took place.
export async function readBytes(response,report) {
  const headers=response.headers;
  const length=Number(headers?.get('content-length'));
  const total=!headers?.get('content-encoding') && length>0 && Number.isSafeInteger(length) ? length : 0;
  report(0,total);
  if (!response.body?.getReader) {
    const bytes=await response.arrayBuffer();
    report(bytes.byteLength,total);
    return bytes;
  }
  const reader=response.body.getReader();
  const bytes=total ? new Uint8Array(total) : null, parts=[];
  let loaded=0;
  for (;;) {
    const {done,value}=await reader.read();
    if (done) break;
    if (bytes) bytes.set(value,loaded);
    else parts.push(value);
    loaded+=value.byteLength;
    report(loaded,total);
  }
  if (bytes && loaded!==total) throw Error('Incomplete download.');
  return bytes ? bytes.buffer : new Blob(parts).arrayBuffer();
}

export async function loadFile(path,report=()=>{},json=false) {
  const name=path.split('/').at(-1);
  report(path,0,0);
  let response;
  try {
    response=await fetch(path);
    if (!response.ok) throw fileError(name,response.status);
    if (json && !response.body?.getReader) return await response.json();
    const bytes=await readBytes(response,(loaded,total)=>report(path,loaded,total));
    return json ? JSON.parse(new TextDecoder().decode(bytes)) : bytes;
  } catch (error) {
    if (response && !response.ok) throw error;
    throw fileError(name);
  }
}

export async function loadTerrain(path,report) {
  const bytes=await loadFile(path,report);
  const url=URL.createObjectURL(new Blob([bytes],{type:'image/png'}));
  const image=new Image();
  try {
    await new Promise((resolve,reject)=>{
      image.onload=resolve;
      image.onerror=()=>reject(fileError('the terrain image'));
      image.src=url;
    });
    return image;
  } finally { URL.revokeObjectURL(url); }
}

/** No timers or DOM here. A server model is already open at startup. The
 * event's needed count spans the full run, but frame zero needs just 15 hours. */
export function basinProgress(event,total) {
  const {done=0,sources_done:count=0,sources_total:n=0,seconds=0}=event;
  const ready=done+(n ? count/n : 0);
  const remaining=ready ? Math.ceil(seconds*(total-ready)/ready) : 0;
  const eta=remaining>=90 ? Math.ceil(remaining/60)+' min' : remaining+' s';
  return {fraction:ready/total,frames:done+'/'+total+' frames',sources:n ? count+'/'+n+' sources' : '',
    eta:done && remaining>0 ? 'About '+eta+' left' : ''};
}

export function loadingState({phase,event={},transfer={},model,frames=0,total,buffering,error,idleMs=0,basin=false,readyCase=false}) {
  const slow=idleMs>=STALL_MS;
  if (event.stage==='error') error ||= event.message || 'Could not finish the run.';
  if (phase==='prefetch') error ||= model?.error;
  if (error) {
    const title=phase==='startup' ? 'Could not load the map' :
      phase==='prefetch' ? 'Could not prepare the model' : 'Run stopped';
    return {title,error,slow:false};
  }
  if (phase==='startup') return {title:'Loading the map…',fraction:ratio(transfer),slow};
  if (basin) {
    if (event.stage==='complete') return null;
    if (readyCase) return {title:'Loading CO maps…',fraction:ratio({loaded:event.loaded,total:event.needed}),slow};
    const p=basinProgress(event,total);
    if (frames) return {title:[p.frames,p.sources,p.eta].filter(Boolean).join(' · '),pill:true,fraction:p.fraction,slow};
    return {title:'Preparing the first CO map',fraction:p.fraction,slow,
      weather:event.stage==='checking' ? 'Checking forecast…' : 'Weather · '+(event.loaded||0)+'/'+(event.needed||'…')+' hours',
      model:p.sources || 'Waiting for weather',first:p.frames,weatherReady:event.loaded>=15,modelReady:!!event.done};
  }
  const ready=!model || model.stage==='ready' || !!event.device;
  const runtime=model?.stage==='runtime';
  const bytes=model?.total ? mb(model.loaded)+' of '+mb(model.total)+' MB' :
    mb(model?.loaded || 0)>0 ? mb(model.loaded)+' MB' : '';
  if (phase==='prefetch') {
    if (ready || model.stage==='waiting') return null;
    const suffix=runtime ? 'starting runtime…' : bytes;
    return {title:'Preparing the model'+(suffix ? ' · '+suffix : '…'),
      fraction:runtime ? null : ratio(model),slow};
  }
  if (event.stage==='complete') return null;
  if (frames) {
    if (!slow || buffering) return null;
    return {title:'Computing plume…',fraction:ratio({loaded:frames,total}),slow,pill:true};
  }
  const hours=Math.min(15,event.loaded || 0), chunks=event.chunks || 0;
  const forecast=chunks>0 && hours<15;
  const weather=forecast ? chunks+' of 24 forecast chunks' :
    event.stage==='checking' ? 'checking latest analysis…' : hours+' of 15 hours';
  const status=ready ? 'ready' : runtime ? 'starting runtime…' : 'loading'+(bytes ? ' '+bytes : '…');
  const first=event.done || event.stage==='frame' ? 'drawing' :
    event.stage==='predicting' || (ready && hours===15) ? 'computing' : 'waiting';
  // Reserve the final portion for inference and drawing. Only a painted frame
  // ends the wait, even if the server has already sent the frame event.
  const weatherPart=(hours+(forecast ? chunks/24 : 0))/15;
  const modelPart=ready ? 1 : runtime ? .85 : .8*(ratio(model) || 0);
  const fraction=.55*weatherPart+.3*modelPart+(first==='drawing' ? .12 : first==='computing' ? .06 : 0);
  return {title:'Preparing the first map',slow,fraction,
    weather:'Weather · '+weather,model:'Model · '+status,first:'First map · '+first,
    weatherReady:hours===15,modelReady:ready};
}

function text(id,value) {
  const el=$(id);
  if (el.textContent!==value) el.textContent=value;
}

export class Loading {
  constructor(retryRun,retryModel) {
    this.retryRun=retryRun;
    this.retryModel=retryModel;
    this.model=retryModel ? {stage:'waiting'} : null;
    this.startup=true;
    this.files=new Map();
    this.render();
  }

  // About is available immediately. Fill the data-dependent dialogs once
  // the grid is ready, provided the user hasn't already closed them.
  header(show) {
    const dialog=$('details');
    $('dismiss').onclick=()=>dialog.close();
    dialog.onclick=e=>{if (e.target===dialog) dialog.close();};
    $('aboutBtn').onclick=()=>{
      this.pending=null;
      show('about','About the model');
    };
    for (const [id,title] of [['dataBtn','Weather data'],['citiesBtn','Communities'],['compareBtn','Compare with WRF-Chem']]) {
      $(id).onclick=()=>{
        this.pending=id;
        $('choiceStatus').textContent=this.error || 'Loading the map…';
        show('choices',title);
      };
    }
  }

  // Register all concurrent requests before the first response arrives.
  download=(path,loaded,total)=>{
    if (!this.startup || this.error) return;
    this.files.set(path,{loaded,total});
    const parts=[...this.files.values()];
    this.transfer={loaded:parts.reduce((n,f)=>n+f.loaded,0),
      total:parts.every(f=>f.total) ? parts.reduce((n,f)=>n+f.total,0) : 0};
    this.render();
  };

  started() {
    this.startup=false;
    this.render();
    if (this.pending && $('details').open) $(this.pending).click();
  }

  failed(error) {
    this.startup=true;
    this.error=error.message;
    if (this.pending) text('choiceStatus',this.error);
    this.render();
  }

  modelProgress=progress=>{
    this.model=progress;
    this.render();
  };

  run(state) {
    if (this.state!==state) {this.key=null;this.dismissed=null;}
    this.state=state;
    const running=!!state && !state.error && state.latest?.stage!=='complete';
    if (this.running!==running) {
      this.running=running;
      $('run').setAttribute('aria-busy',String(running));
      text('runLabel',running ? 'Running…' : 'Run tracer');
    }
    this.render();
  }

  buffer(waiting) {
    if (this.waiting===waiting) return;
    this.waiting=waiting;
    $('buffering').hidden=!waiting;
    this.render();
  }

  render() {
    const {state,model,transfer}=this;
    const phase=this.startup ? 'startup' : state ? 'run' : 'prefetch';
    const error=this.error || (state ? state.error : model?.error);
    const event=state?.latest || {};
    const key=[phase,event.stage,event.loaded,event.chunks,event.done,event.sources_done,event.device,state?.frames.length,
      model?.stage,model?.loaded,model?.total,transfer?.loaded,transfer?.total,this.waiting,error].join('|');
    const changed=key!==this.key;
    const now=performance.now();
    if (changed) {
      this.key=key;
      this.changedAt=now;
      clearTimeout(this.timer);
    }
    const idleMs=now-this.changedAt;
    const view=loadingState({phase,event,transfer,model,frames:state?.frames.length,total:state?.total,
      buffering:this.waiting,error,idleMs,basin:state?.basin,readyCase:state?.readyCase});
    if (changed && !error && (view || this.running)) {
      this.timer=setTimeout(()=>this.render(),STALL_MS+1);
    }
    $('bufferSlow').hidden=!this.waiting || idleMs<STALL_MS;
    const layer=$('loading');
    $('cancelRun').hidden=!(state?.basin || state?.cancelable) || !this.running;
    layer.hidden=!view || !!error && this.dismissed===error;
    const pill=view?.pill || phase==='prefetch';
    $('map').setAttribute('aria-busy',String(!!view && !error && !pill));
    if (!view) return;
    layer.className=(pill ? 'prefetch' : phase)+(error ? ' failed' : '');
    text('loadTitle',view.title);
    $('loadList').hidden=!view.weather;
    if (view.weather) {
      text('loadWeather',view.weather);
      text('loadModel',view.model);
      text('loadFirst',view.first);
      $('loadWeather').classList.toggle('done',view.weatherReady);
      $('loadModel').classList.toggle('done',view.modelReady);
    }
    $('loadSlow').hidden=!view.slow;
    $('loadReason').hidden=$('loadActions').hidden=!error;
    $('loadMeter').hidden=!!error;
    if (error) {
      text('loadReason',error);
      $('loadDismiss').hidden=this.startup;
      $('loadDismiss').onclick=()=>{this.dismissed=error;layer.hidden=true;};
      $('loadRetry').onclick=this.startup ? ()=>location.reload() : state ? this.retryRun : this.retryModel;
    } else if (view.fraction==null) {
      $('loadMeter').removeAttribute('aria-valuenow');
    } else {
      const pct=Math.round(100*view.fraction);
      $('loadMeter').setAttribute('aria-valuenow',String(pct));
      $('loadFill').style.width=pct+'%';
    }
  }
}
