/** Presentation components that use decoded frames and California time. */
import {bufferedFraction} from './playback.mjs';
import {noiseMask, formatValue, series, shortTime, units, localTime, utcTime, HOUR} from './science.mjs';

export const byId = id => document.getElementById(id);
const icons = {
  compare: 'M3 4h18v16H3z M12 2v20 M8 9l-3 3 3 3 M16 9l3 3-3 3',
  swipe: 'M8 6l-6 6 6 6 M16 6l6 6-6 6',
  examples: 'M3 5h7v6H3z M14 5h7v6h-7z M3 15h7v5H3z M14 15h7v5h-7z',
  smoke: 'M3 18h16a3 3 0 1 0-1-5 5.5 5.5 0 0 0-11-1 3.5 3.5 0 1 0-4 6 M7 6q5-4 9 0',
  gas: 'M12 2C10 7 5 10 5 15a7 7 0 0 0 14 0c0-5-5-8-7-13Z M9 15q0 3 3 3',
  city: 'M2 21h20M4 20V9h6v11m0-16h9v16M7 12v1m0 3v1m7-9h1m-1 4h1m-1 4h1',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v6m0-10v.4',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 4.5 2.6Q12 12.5 12 14m0 3v.2',
  target: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM12 2v4m0 12v4M2 12h4m12 0h4M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  pin: 'M20 10q0 5-8 12Q4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  eye: 'M2 12Q6 5 12 5t10 7q-4 7-10 7T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  eyeOff: 'M3 3l18 18M9 5.5Q10 5 12 5q6 0 10 7l-3 4M6 7Q4 9 2 12q4 7 10 7 3 0 5-1.5M10 10a3 3 0 0 0 4 4',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  wind: 'M3 8h9a3 3 0 1 0-3-3M2 12h17a3 3 0 1 0-3-3M4 16h9a3 3 0 1 1-3 3',
  plus: 'M4 12h16M12 4v16', minus: 'M4 12h16', x: 'M5 5l14 14M5 19 19 5',
  expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  scale: 'M3 19h18M5 15v-3h3v3zm6 0V8h3v7zm6 0V4h3v11z',
  settings: 'M3 7h5m4 0h9M3 17h10m4 0h4M8 4h4v6H8zM13 14h4v6h-4z',
  run: 'M3 12h17M13 5l7 7-7 7', prev: 'M6 5v14m13-14L9 12l10 7Z',
  next: 'M18 5v14M5 5l10 7-10 7Z', play: 'M7 4l13 8-13 8Z',
  pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  loop: 'M3 11V8a3 3 0 0 1 3-3h14m-4-3 4 3-4 3m5 5v3a3 3 0 0 1-3 3H4m4-3-4 3 4 3'
};

export function icon(name) {
  const fill = ['play','pause','prev','next'].includes(name) ? 'currentColor' : 'none';
  return '<svg viewBox="0 0 24 24" aria-hidden="true" fill="'+fill+
    '" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="'+icons[name]+'"/></svg>';
}

export function selectSwitch(id, value) {
  for (const button of byId(id).querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.value === String(value)));
  }
}

/** Lightweight updates within an interval. Rebuild controls only at model times. */
export function updateClock(active, position, frame, smooth) {
  const t = active.start + Math.round(position*active.step*60)*60000;
  const stamp = localTime(t,smooth);
  byId('local').textContent = stamp;
  byId('utc').textContent = utcTime(t);
  const labels = [];
  if (position !== Math.round(position)) labels.push('Interpolated');
  if (active.mode === 'forecast' && frame) {
    labels.push(frame.origin === 'forecast' ? 'Forecast +'+frame.lead+' h' : 'Analysis');
  }
  if (frame?.gaps?.length) labels.push('Filled weather');
  byId('origin').title=frame?.gaps?.length ? 'Interpolated HRRR analyses · '+frame.gaps.map(utcTime).join(', ') : '';
  byId('origin').hidden = labels.length === 0;
  byId('origin').textContent = labels.join(' · ');
  const slider = byId('scrub');
  slider.value = position;
  slider.setAttribute('aria-valuetext',stamp+' '+labels.join(' '));
  const at = (100*position/(active.total-1))+'%';
  slider.style.setProperty('--at',at);
  byId('buffering').style.setProperty('--at',at);
  return t;
}

export function timeline(frames, index, active, playing, release) {
  const {total,start,step,forecastFrom} = active;
  byId('hotSpot').hidden = !active.hotSpots?.[index]?.[release.type];
  const slider = byId('scrub');
  slider.step = playing ? 'any' : '1';
  slider.max = total - 1;
  slider.style.setProperty('--ready', (100 * bufferedFraction(frames.length,total))+'%');
  const band = byId('forecastBand');
  band.hidden = forecastFrom == null;
  if (!band.hidden) {
    band.style.left = (100*forecastFrom/(total-1))+'%';
    band.title = 'Forecast weather from '+localTime(start+forecastFrom*step*HOUR);
  }
  const gaps=byId('gapBand');
  if (active.mode==='compare') gaps.hidden=true;
  else {
    const markers=[];
    frames.forEach((f,i)=>{
      if (!f.gaps?.length) return;
      const marker=document.createElement('span');
      marker.style.left=(100*i/(total-1))+'%';
      markers.push(marker);
    });
    gaps.hidden=!markers.length;
    gaps.replaceChildren(...markers);
  }
  slider.disabled = frames.length < 2;
  byId('play').disabled = !frames.length || !!active.stopped;
  byId('play').innerHTML = '<i data-icon="control">'+icon(playing ? 'pause' : 'play')+'</i>';
  byId('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  byId('prev').disabled = !index;
  byId('next').disabled = index >= frames.length-1;
  const tickCount = Math.min(total-1,slider.clientWidth < 340 ? 2 : 4);
  const ticks = Array.from({length:tickCount+1}, (_, i) => {
    const offset = Math.round((total-1)*i/tickCount)*step;
    const time = start + offset*HOUR;
    return '<span title="'+localTime(time)+'">'+(i ? '+'+offset+' h' : 'Start')+'</span>';
  });
  byId('timeTicks').innerHTML = ticks.join('');
}

export function drawChart(point, frames, index, release, threshold, total) {
  byId('chart').hidden = !point || !frames.length;
  if (byId('chart').hidden) return;
  const {values,arrival,peak,peakTime,above} = series(frames,point.index,release,threshold);
  byId('pointName').textContent = point.name || coordinates(point);
  byId('pointNow').textContent = formatValue(values[index])+' '+units[release.type];
  byId('pointNoise').hidden = !noiseMask(frames[index],release)?.[point.index];
  byId('arrival').textContent = shortTime(arrival);
  byId('peak').textContent = formatValue(peak);
  byId('above').textContent = above.toFixed(1)+' h';
  byId('seriesNote').textContent = 'Peak at '+shortTime(peakTime)+' · '+frames.length+'/'+total+' samples';
  const max = Math.max(peak*1.1, .001);
  const x = i => 4 + 312*i/(total-1);
  const y = v => 75 - 60*v/max;
  const trace = values.map((v,i) => x(i)+','+y(v)).join(' ');
  const cut = y(threshold);
  // Keep a continuous curve between observed frames. Blank space is pending.
  byId('trace').innerHTML = '<path d="M4 75H316M4 45H316M4 15H316" stroke="#dfebea"/>'+
    '<polygon points="4,75 '+trace+' '+x(values.length-1)+',75" fill="#97d4c74d"/>'+
    '<polyline points="'+trace+'" fill="none" stroke="#006f69" stroke-width="2" stroke-linejoin="round"/>'+
    (cut >= 12 ? '<path d="M4 '+cut+'H316" stroke="#c67828" stroke-dasharray="4 3"/>' : '')+
    '<path stroke="#486d75" d="M'+x(index)+' 10V76"/>'+
    '<circle r="4" cx="'+x(index)+'" cy="'+y(values[index])+'" stroke="white" fill="#006f69"/>'+
    '<g font-size="10" fill="#486376"><text x="4" y="10">'+formatValue(max).replace('<','&lt;')+'</text>'+
    '<text x="4" y="90">Start</text><text x="316" y="90" text-anchor="end">End</text></g>';
}

export function drawCities(cities, frames, release, threshold, total, pin) {
  const label = units[release.type];
  byId('cityUnit').textContent = label;
  byId('cityNote').textContent = frames.length
    ? 'By peak enhancement in '+label+' · '+frames.length+' of '+total+' frames ready'
    : 'Start a run to see community estimates.';
  const ranking = byId('ranking');
  ranking.replaceChildren();
  byId('cityNoise').hidden = true;
  if (!frames.length) return;
  const entries = cities.map(city => ({city,...series(frames,city.index,release,threshold)}));
  entries.sort((a,b) => b.peak-a.peak || a.city.name.localeCompare(b.city.name));
  for (const {city,arrival,peak,peakTime} of entries) {
    const row = ranking.insertRow();
    const choose = document.createElement('button');
    choose.textContent = city.name;
    choose.onclick = () => pin(city);
    row.insertCell().append(choose);
    row.insertCell().textContent = shortTime(arrival);
    const peakFrame = frames.find(frame => frame.time === peakTime);
    const below = noiseMask(peakFrame,release)?.[city.index];
    row.insertCell().textContent = formatValue(peak)+(below ? ' *' : '');
    if (below) byId('cityNoise').hidden = false;
    row.insertCell().textContent = peak > 0 ? shortTime(peakTime) : '—';
  }
}

export function coordinates(point) {
  return point.lat.toFixed(3)+'° N, '+Math.abs(point.lon).toFixed(3)+'° W';
}
