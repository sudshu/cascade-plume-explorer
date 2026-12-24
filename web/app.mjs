/** Interaction state. Weather changes run the emulator, display changes do not. */
import {prepareIsolation,threadCount} from './isolation.mjs';
import {StoragePanel} from './storage.mjs';
import * as api from './client.mjs';
import {basinStatus,clearDisplay,installBasin,syncBasin} from './basin_ui.mjs';
import {PlumeMap} from './map.mjs';
import {DisplayFields, advance} from './playback.mjs';
import {preference, remember} from './preferences.mjs';
import {Loading,loadTerrain} from './loading.mjs';
import {ScaleControls,plumeShortcut} from './scale.mjs';
import {installSearch} from './search.mjs';
import {installTour} from './tour.mjs';
import {WeatherForm} from './weather.mjs';
import {predictionSwitch,submitRun} from './scenario.mjs';
import {DragPreview} from './preview.mjs';
import {comparisonControls,drawScore,fillCase,listCases,listExamples} from './compare.mjs';
import {south, clamp, nearest} from './geo.mjs';
import {
  HOUR, makeScale, presets, units, valueAt, formatValue
} from './science.mjs';
import {
  byId as $, coordinates, drawChart, drawCities, icon, selectSwitch, timeline, updateClock
} from './view.mjs';

let storage, info, map, selection, scale, active, messageTimer, weather;
let compare, explorer, setComparison, drag;
const otherFields = new DisplayFields();
const continuous = preference('scale','stepped') === 'continuous';
const release = {type:'smoke',rate:1,aqi:false,continuous,smooth:continuous};
const fields = new DisplayFields();
let legend, search, predictions;
let pointRate=1, pointThreshold=1, basinThreshold=100;
let position = 0, phase = 0, lastTick, motion = $('motion').value;
let drawStart, drawn = 0;
let sourceKey, sourceIndex = null;

/** Grid cell of the current source, so Wind motion can keep it in place. */
function sourceCell() {
  const s = map?.source;
  if (!s || !map.grid) return null;
  const key = s.lat + ',' + s.lon;
  if (key !== sourceKey) {
    sourceKey = key;
    const k = nearest(map.grid, s.lat, s.lon);
    sourceIndex = k < 0 ? null : {i: k % map.grid.cols, j: Math.floor(k / map.grid.cols)};
  }
  return sourceIndex;
}

function resetMeter() {
  drawStart = null;
  drawn = 0;
}

function measureDisplay(stamp) {
  if (drawStart == null) { drawStart = stamp; return; }
  const elapsed = stamp - drawStart;
  ++drawn;
  if (elapsed < 2000) return;
  const rate = (drawn*1000/elapsed).toFixed(1);
  $('displayRate').textContent = 'Last playback sample · '+rate+' fields/s at '+$('speed').value+
    '× · '+motion+' · '+(release.smooth ? 'smooth cells' : 'exact cells');
  drawStart = stamp;
  drawn = 0;
}
let threshold = 1, frames = [], index = 0, playing = false, loop = true, timer, hoverCell;
const dialog = $('details');
const loading=new Loading(()=>run(true),prefetchModel);

function notice(text, persistent = false) {
  clearTimeout(messageTimer);
  $('message').textContent = text;
  $('message').hidden = !text;
  if (text && !persistent) messageTimer = setTimeout(() => { $('message').hidden = true; }, 4200);
}

function setup(show) {
  $('sidebar').classList.toggle('open',show);
  $('shade').hidden = !show;
}

function setPresets() {
  const choices = presets[release.type];
  $('preset').replaceChildren(new Option('Custom rate',''),
    ...choices.map(([rate,name]) => new Option(rate+' t/h · '+name,rate)));
  $('preset').value = choices.some(([v]) => v === release.rate) ? String(release.rate) : '';
}

function changeThreshold(v) {
  if (!Number.isFinite(v) || v < 0) return;
  threshold = v;
  for (const id of ['cityLimit','limit']) {
    if ($(id) !== document.activeElement) $(id).value = threshold;
  }
  samples();
}

function rescale(mapOnly=false) {
  if (!frames.length) return;
  resetMeter();
  scale = makeScale(frames[0],release,legend.settings);
  legend.draw(scale,!!compare,active.step);
  map.tip.hidden = true;
  draw(!mapOnly);
}

function showProgress() {
  if (!active?.latest || compare) return;
  if (active.basin) return basinStatus(active);
  const e=active.latest, {cache,hrrrzarr,forecast,filled}=e.origins;
  const device=e.device || 'Browser';
  const ready=frames.length;
  $('stage').textContent=e.stage==='complete' ? 'Run complete · '+e.seconds.toFixed(1)+' s'
    : e.stage==='checking' ? 'Checking the latest analysis…'
    : e.chunks && e.chunks<24 ? 'Forecast chunks · '+e.chunks+'/24'
    : !ready && e.loaded<15 ? 'First frame · '+e.loaded+'/15 weather hours'
    : !e.device ? 'Loading the model…'
    : 'Computing plume · '+device;
  const counts=[cache && cache+' cached', hrrrzarr && hrrrzarr+' downloaded',
    forecast && forecast+' forecast', filled && filled+' filled', ready+'/'+active.total+' frames'];
  $('progress').textContent=counts.filter(Boolean).join(' · ');
  if (ready) {
    const mean=frames.reduce((n,f)=>n+f.ms,0)/ready;
    $('performance').textContent=device+' · '+(e.predictions===2 ? 'Two predictions averaged · ' : '')+
      mean.toFixed(0)+' ms per frame on average. '+
      e.seconds.toFixed(1)+' s including weather and model loading.';
  }
}

function samples() {
  if (!map) return;
  if (compare) { drawScore(compare.meta,index); return; }
  drawChart(map.pin,frames,index,release,threshold,active?.total);
  if (dialog.open && !$('cities').hidden) {
    drawCities(info.cities,frames,release,threshold,active?.total,p => {
      dialog.close();
      pin(p);
      map.camera.x = p.lon;
      map.camera.y = south(p.lat);
      map.queue();
    });
  }
}

function clocks() {
  if (!active) return;
  timeline(frames,index,active,playing,release);
  updateClock(active,position,frames[index],playing && motion !== 'off');
}

function draw(modelChanged=true) {
  if (!active) return;
  if (modelChanged) timeline(frames,index,active,playing,release);
  const frame = frames[index];
  const time = updateClock(active,position,frame,playing && motion !== 'off');
  const source=sourceCell();
  const field = frame ? fields.at(frames,position,release,motion,source) : null;
  const other = compare ? otherFields.at(compare.emulator,position,release,motion,source) : null;
  map.paint(frame || null,field,scale,release.smooth,time,other);
  if (!modelChanged) return;
  if (!map.tip.hidden && frame && hoverCell != null) {
    map.tip.textContent = reading(hoverCell);
  }
  samples();
}

function animate(stamp) {
  if (!playing) return;
  const next = advance(phase,stamp-(lastTick ?? stamp),Number($('speed').value),motion,
    frames.length,active.total,loop);
  phase = next.phase;
  lastTick = stamp;
  if (position !== next.position) {
    position = next.position;
    const previous = index;
    index = Math.round(position);
    draw(index !== previous);
    measureDisplay(stamp);
  }
  if (next.buffering) {
    // Stop scheduling animation ticks until a new frame arrives. The Pause
    // button remains live and a manual pause cancels the pending resume.
    loading.buffer(true);
    lastTick=null;
    resetMeter();
  } else if (next.ended) play(false);
  else timer = requestAnimationFrame(animate);
}

function play(toggle) {
  if (drag && toggle) return;
  cancelAnimationFrame(timer);
  loading.buffer(false);
  playing = toggle && !!frames.length && !active.stopped;
  lastTick = null;
  resetMeter();
  if (playing && index === active.total-1) index = 0;
  phase = position = index;
  draw();
  if (playing) timer = requestAnimationFrame(animate);
}

function seek(n) {
  index = clamp(Math.round(n),0,frames.length-1);
  play(false);
}

function run(autoplay,readyCase=null) {
  if (compare || drag || !map || !selection) return;
  const basin=release.type==='co';
  if (basin && info.basin.ready) {
    readyCase??=active?.readyCase;
    if (!readyCase || !$('inventoryScale').reportValidity()) return;
  } else {
    if (!$('config').reportValidity()) return;
    weather.check();
    if ($('run').disabled) {
      notice(weather.isForecast && !weather.window ? $('cycle').textContent : $('coverage').textContent);
      setup(false);
      return;
    }
  }
  const {start,step,hours,mode} = readyCase
    ? {...readyCase,start:Date.parse(readyCase.start_utc),step:1} : weather;
  setup(false);
  notice('');
  play(false);
  frames = [];
  index = position = phase = 0;
  scale = null;
  active = {start,step,hours,total:hours/step+1,mode,basin,readyCase,source:basin ? null : selection,frames,
    saved:weather.saved,cycle:weather.status?.cycle_utc,predictions:predictions.choice};
  map.source = active.source;
  map.drawFront();
  map.tip.hidden = true;
  $('coordinates').textContent = coordinates(selection);
  $('warning').hidden = true;
  $('stage').textContent = basin ? 'Preparing basin CO…' : 'Starting plume…';
  $('performance').textContent = 'Waiting for the first frame.';
  $('progress').textContent = '';
  search.close();
  legend.draw(null);
  draw();
  if (!map.plumeVisible) legend.setVisible(true);
  const state=active;
  loading.run(state);
  submitRun(state,map.grid,refreshWeather,event=>{
    if (event==='error') refreshWeather();
    if (event==='predicting' && !state.basin) predictions.setDefault(state.latest.predictions);
    if (active!==state) return;
    if (event==='source') updateSource(state.source);
    if (event==='plan') clocks();
    if (event==='first') {
      rescale();
      if (autoplay) play(true);
    }
    if (event==='received') {
      clocks();
      samples();
      if (playing && loading.waiting) {
        loading.buffer(false);
        timer=requestAnimationFrame(animate);
      }
    }
    if (event==='error') {
      play(false);
      $('stage').textContent='Run stopped';
    } else showProgress();
    loading.run(state);
  });
  return true;
}

function updateSource(point) {
  map.source=selection=point;
  $('warning').hidden=point.tested!==false;
  $('coordinates').textContent=coordinates(point);
  map.drawFront();
}

function reading(k) {
  const unit=units[release.type];
  const value=frame=>formatValue(valueAt(frame,k,release))+' '+unit;
  return compare ? 'WRF-Chem   '+value(frames[index])+'\nEmulator      '+value(compare.emulator[index])
    : value(frames[index]);
}

function onDrag(action,point) {
  if (compare || map.basin || !active?.id) return;
  if (action==='move') {
    if (!drag) {
      const wasPlaying=playing;
      play(false);
      drag=new DragPreview(map,frames[index],active.id,release,scale,wasPlaying);
    }
    drag.move(point);
    return;
  }
  if (!drag) return;
  const {wasPlaying,source}=drag;
  drag.stop();
  drag=null;
  if (action==='drop' && point) {
    selection=point;
    if (run(true)) return;
    selection=source;
  } else if (action==='drop') notice('Choose a point inside the 3 km model domain.');
  play(wasPlaying);
}

function pin(point) {
  map.pin = point;
  map.drawFront();
  samples();
}

function onPoint(point,x,y,mode) {
  if (drag) return;
  if (mode === 'hover' || compare) {
    hoverCell = point?.index;
    const tip = $('probe');
    tip.hidden = !map.plumeVisible || !point || !frames.length;
    if (!tip.hidden) {
      tip.textContent = reading(point.index);
      tip.style.left = clamp(x+16,5,map.box.clientWidth-tip.offsetWidth-6)+'px';
      tip.style.top = clamp(y-tip.offsetHeight-10,5,map.h-tip.offsetHeight-5)+'px';
    }
    return;
  }
  if (!point) { notice('Choose a point inside the 3 km model domain.'); return; }
  if (map.basin || mode === 'pin') {
    pin(point);
    if (!frames.length) notice('The point chart will appear with the first frame.');
  } else {
    selection = point;
    run(true);
  }
}

function show(id,title) {
  for (const name of ['data','about','cities','choices']) $(name).hidden = id !== name;
  $('title').textContent = title;
  if (id==='data') storage.refresh();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  samples();
}

function cases() {
  show('choices','Compare with WRF-Chem');
  listCases(map.grid,compare?.meta.id,enterCompare);
}

function enterCompare(data) {
  if (drag) onDrag('cancel');
  if (!compare) {
    explorer={active,index,playing,selection,camera:map.camera,pin:map.pin,mode:map.mode,
      release:{...release},wind:map.wind,loop,motion,speed:$('speed').value,
      stage:$('stage').textContent,progress:$('progress').textContent};
  }
  play(false);
  notice('');
  setup(false);
  search.close();
  compare=data;
  $('coChoice').hidden=true;
  if (release.type==='co') setRelease('methane',1);
  loading.run(null);
  const {meta,source,wrf}=data;
  index=position=phase=0;
  frames=wrf;
  active={start:Date.parse(meta.times_utc[0]),step:meta.frame_step_h,total:meta.n_frames,mode:'compare'};
  map.mode='compare';
  map.camera={x:source.lon-.12,y:south(source.lat),zoom:1.55};
  map.source=source;
  map.pin=null;
  $('chart').hidden=$('warning').hidden=true;
  fillCase(data);
  setComparison(true);
  rescale();
}

function setRelease(type,rate) {
  Object.assign(release,{type,rate});
  selectSwitch('release',type);
  syncBasin(map,release);
  if (type!=='co') {
    $('rate').value=rate;
    setPresets();
  }
}

function clearRun() {
  if (active && !active.error && active.latest?.stage!=='complete') api.cancel();
  play(false);
  active=null;
  frames=[];
  index=position=phase=0;
  scale=null;
  loading.run(null);
  clearDisplay(map,legend);
}

// A point frame can be rescaled between smoke and methane. Basin CO has
// different inputs, so never reinterpret a previous run across that boundary.
function chooseRelease(type,rate) {
  const co=type==='co', wasCO=release.type==='co';
  if (co!==wasCO) {
    if (drag) onDrag('cancel');
    search.close();
    clearRun();
    if (co) {
      pointRate=release.rate;
      pointThreshold=threshold;
    } else {
      basinThreshold=threshold;
      map.mode='source';
      selectSwitch('tool','source');
      updateSource(selection);
    }
    changeThreshold(co ? basinThreshold : pointThreshold);
    $('stage').textContent=co ? (info.basin.ready ? 'Choose a CO case.' : 'Run tracer to compute basin CO.')
      : 'Set a source and choose a weather window.';
    $('performance').textContent='';
    notice('');
  }
  setRelease(type,rate ?? (co ? 1 : wasCO ? pointRate : release.rate));
  map.drawFront();
}

function leaveCompare() {
  play(false);
  compare=null;
  const saved=explorer;
  explorer=null;
  ({active,index,motion,loop}=saved);
  frames=active?.frames || [];
  position=phase=index;
  Object.assign(map,{camera:saved.camera,mode:saved.mode,pin:saved.pin,wind:saved.wind});
  $('wind').setAttribute('aria-pressed',String(map.wind));
  $('loop').setAttribute('aria-pressed',String(loop));
  $('speed').value=saved.speed;
  $('motion').value=motion;
  setRelease(saved.release.type,saved.release.rate);
  $('aqi').checked=release.aqi=saved.release.aqi;
  $('coChoice').hidden=!info.basin;
  setComparison(false);
  if (!map.basin) updateSource(active?.source || saved.selection);
  $('stage').textContent=saved.stage;
  $('progress').textContent=saved.progress;
  $('performance').textContent='Waiting for the first frame.';
  if (frames.length) {
    rescale();
    if (saved.playing) play(true);
  } else {
    legend.draw(null);
    map.paint(null,null,null,false,active?.start,null);
    if (active) clocks();
    else {
      $('local').textContent='California time';
      $('utc').textContent='';
      $('play').disabled=$('scrub').disabled=$('prev').disabled=$('next').disabled=true;
      $('timeTicks').textContent='';
      $('gapBand').hidden=$('forecastBand').hidden=$('origin').hidden=true;
    }
  }
  loading.run(active);
  if (active?.error) $('stage').textContent='Run stopped';
  else showProgress();
  setup(false);
}

async function runExample(event) {
  setup(false);
  play(false);
  if (event.type==='co') {
    chooseRelease('co',release.type==='co' ? release.rate : 1);
    for (const button of $('basinCases').querySelectorAll('button')) {
      button.setAttribute('aria-pressed',String(button.dataset.case===event.id));
    }
    map.camera={x:-118.16,y:south(34.03),zoom:1};
    map.queue();
    run(true,event);
    return;
  }
  weather.step=1;
  selectSwitch('interval',1);
  if (event.mode==='hindcast') {
    weather.pastHours=event.hours;
    selectSwitch('duration',event.hours);
  } else notice('Checking the latest HRRR forecast…',true);
  const ready=await weather.setMode(event.mode,Date.parse(event.start_utc));
  if (compare || ready===false) return;
  if (!ready || $('run').disabled) {
    notice((!ready ? $('cycle') : $('coverage')).textContent+' Previous map retained.',true);
    return;
  }
  if (weather.status && Date.parse(weather.status.now_utc)>=weather.window.end) {
    notice('The stored forecast has expired. Choose Forecast to replay it.',true);
    return;
  }
  chooseRelease(event.type,event.rate);
  selection={lat:event.lat,lon:event.lon};
  map.mode='source';
  selectSwitch('tool','source');
  if (event.pin) legend.expand(false);
  map.frameExample(selection,event.pin);
  run(true);
}

function onSwitch(id, change) {
  for (const button of $(id).querySelectorAll('button')) {
    button.onclick = () => { selectSwitch(id,button.dataset.value); change(button.dataset.value); };
  }
}

function bind() {
  legend=new ScaleControls(release,rescale,map);
  search=installSearch(map);
  setComparison=comparisonControls(map);
  map.onDrag=onDrag;
  $('compareBtn').onclick=()=>compare ? leaveCompare() : cases();
  $('caseBtn').onclick=cases;
  $('examplesBtn').onclick=()=>{
    show('choices','Example events');
    listExamples(info,runExample);
  };
  installBasin(info,release,()=>rescale(),runExample);
  $('cancelRun').onclick=()=>{
    if (!active?.basin || compare) return;
    clearRun();
    $('stage').textContent='CO run canceled.';
    $('performance').textContent='';
  };
  onSwitch('release', type => {
    if (type===release.type || (type==='co' && (compare || !info.basin))) return;
    chooseRelease(type);
    rescale();
  });
  onSwitch('weatherMode', mode => weather.setMode(mode));
  onSwitch('duration', value => { weather.pastHours = +value; weather.check(); });
  onSwitch('interval', value => weather.setStep(+value));
  predictions=predictionSwitch(onSwitch,navigator.gpu ? 2 : 1,()=>{
    if (active && !active.basin && !active.error && !compare) run(true);
  });
  onSwitch('tool', mode => { map.mode = map.basin ? 'pin' : mode; });
  $('aqi').onchange = () => { release.aqi = $('aqi').checked; rescale(); };
  $('continuous').checked = $('smooth').checked = release.continuous;
  $('continuous').onchange = () => {
    release.continuous = $('continuous').checked;
    release.smooth = $('smooth').checked = release.continuous;
    remember('scale',release.continuous ? 'continuous' : 'stepped');
    rescale();
  };
  $('smooth').onchange = () => { release.smooth = $('smooth').checked; resetMeter(); draw(); };
  $('rate').oninput = () => {
    if ($('rate').validity.valid) {
      release.rate = $('rate').valueAsNumber;
      setPresets();
      rescale();
    }
  };
  $('preset').onchange = () => {
    if (!$('preset').value) { $('rate').select(); return; }
    $('rate').value = $('preset').value;
    release.rate = Number($('rate').value);
    rescale();
  };
  $('config').onsubmit = e => { e.preventDefault(); if (!map.basin) run(true); };
  $('unpin').onclick = () => pin(null);
  for (const id of ['cityLimit','limit']) $(id).oninput = () => changeThreshold($(id).valueAsNumber);
  $('play').onclick = () => play(!playing);
  $('prev').onclick = () => seek(index-1);
  $('next').onclick = () => seek(index+1);
  $('scrub').oninput = () => seek(Number($('scrub').value));
  $('loop').onclick = () => { loop = !loop; $('loop').setAttribute('aria-pressed',String(loop)); };
  $('speed').onchange = resetMeter;
  $('motion').onchange = () => {
    resetMeter();
    motion = $('motion').value;
    if (motion === 'off') phase = position = index;
    draw();
  };
  $('zoomIn').onclick = () => map.zoom(1.45);
  $('zoomOut').onclick = () => map.zoom(1/1.45);
  $('fit').onclick = () => map.fit();
  $('home').onclick = () => {
    map.camera = map.basin ? {x:-118.16,y:south(34.03),zoom:1}
      : {x:map.source.lon,y:south(map.source.lat),zoom:compare?1.55:1};
    map.queue();
  };
  $('wind').onclick = () => {
    map.wind = !map.wind;
    $('wind').setAttribute('aria-pressed',String(map.wind));
    map.drawFront();
  };
  $('setup').onclick = () => setup(true);
  $('closeSetup').onclick = $('shade').onclick = () => setup(false);
  $('citiesBtn').onclick = () => show('cities','Communities');
  $('offlineBtn').onclick = $('dataBtn').onclick = $('coverage').onclick = () => show('data','Weather & offline use');
  window.addEventListener('online',refreshWeather);
  window.addEventListener('offline',refreshWeather);
  $('example').onclick = () => { dialog.close(); example(true); };
  window.addEventListener('resize', () => { if (window.innerWidth>960) setup(false); clocks(); });
  window.addEventListener('keydown',e => {
    if (e.key === 'Escape') setup(false);
    if (plumeShortcut(e)) legend.setVisible(!map.plumeVisible);
    if (e.code === 'Space' && e.target === document.body && frames.length && !dialog.open) {
      e.preventDefault(); play(!playing);
    }
  });
}

function example(explicit) {
  if (map.basin) chooseRelease('smoke',1);
  const d = info.defaults;
  selection = {lat:d.lat,lon:d.lon};
  weather.pastHours = d.hours;
  weather.step = d.frame_step_h;
  selectSwitch('duration',weather.pastHours);
  selectSwitch('interval',weather.step);
  weather.setMode('hindcast');
  weather.configure(Date.parse(d.start_utc));
  if (weather.check() || explicit) run(false);
  else {
    $('stage').textContent = 'Tap the map to run a tracer, or choose an example in Scenario.';
    map.source = selection;
    map.drawFront();
    $('coordinates').textContent = coordinates(selection);
  }
}

async function refreshWeather() {
  if (dialog.open && !$('data').hidden) await storage.refresh();
  else {
    await api.info();
    weather.check();
    storage.buttons();
  }
}

async function replay(record) {
  if (map.basin) chooseRelease('smoke',pointRate);
  dialog.close();
  play(false);
  weather.step=record.step;
  selectSwitch('interval',record.step);
  if (record.cycle==null) {
    weather.pastHours=record.hours;
    selectSwitch('duration',record.hours);
  }
  await weather.setMode(record.cycle==null?'hindcast':'forecast',record.start*HOUR,record);
  run(true);
}

function prefetchModel() {
  // Failures are displayed by modelProgress, including a retry action.
  api.prepareModel().catch(()=>{});
}

async function initialize() {
  installTour({staticSite:true});
  loading.header(show);
  document.querySelectorAll('i[data-icon]').forEach(i => { i.innerHTML = icon(i.dataset.icon); });
  const isolation=await prepareIsolation(message=>console.info(message));
  if (isolation.reloading) return;
  $('runtimeInfo').textContent='Fallback runtime version 1.22.0 · '+(globalThis.crossOriginIsolated?'Cross-origin isolated':'No cross-origin isolation')+
    ' · WASM thread limit '+threadCount(new URLSearchParams(location.search).get('threads')==='1'?1:8)+'.';
  window.plumeDebug=api.debug(()=>explorer?.release || release);
  const [{info:metadata,grid},terrain]=await Promise.all([
    api.initialize(isolation,loading.download,event=>{
      loading.modelProgress(event);
      if (event.stage==='ready') predictions.setDefault(event.predictions);
    }),
    loadTerrain('assets/terrain.png',loading.download)
  ]);
  info = metadata;
  map = new PlumeMap($('map'),grid,info,terrain,onPoint);
  for (const [test,skill,mass] of info.skill) {
    const row = $('skill').insertRow();
    for (const cell of [test,skill.toFixed(3),mass.toFixed(2)]) row.insertCell().textContent = cell;
  }
  weather = new WeatherForm(info);
  storage = new StoragePanel(isolation.controlled,weather,replay);
  setPresets();
  bind();
  map.maps.start();
  loading.started();
  // Point runs prepare the model on demand. CO cases never need the runtime.
  example(false);
}

initialize().catch(e => {
  $('stage').textContent = 'Could not load Cascade Plume Explorer';
  loading.failed(e);
});
