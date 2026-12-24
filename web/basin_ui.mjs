/** UI shared by live and packaged basin cases. */
import {byId as $,selectSwitch} from './view.mjs';
import {localTime} from './science.mjs';
import {basinProgress} from './loading.mjs';

export function installBasin(info,release,redraw,choose) {
  const basin=info.basin;
  $('coChoice').hidden=!basin;
  if (!basin) return;
  $('basinSummary').textContent='EDGAR 2022 · '+basin.n+' grouped sources · '+
    Math.round(basin.total_tph)+' t/h · steady emissions';
  $('basinShare').textContent=Math.round(100*basin.share)+'%';
  $('basinMethod').textContent=basin.mode==='footprint'
    ? 'Each plume is shifted to the emitting cells in its group, keeping the group’s total rate.'
    : 'Each group releases at the tested cell nearest its emissions-weighted center.';
  $('inventoryScale').onkeydown=e=>{if (e.key==='Enter') e.preventDefault();};
  $('inventoryScale').oninput=()=>{
    const percent=$('inventoryScale').valueAsNumber;
    if (release.type==='co' && Number.isFinite(percent) && percent>=0) {
      release.rate=percent/100;
      redraw();
    }
  };
  if (basin.ready) {
    for (const event of basin.cases) {
      const button=document.createElement('button');
      button.type='button';
      button.dataset.case=event.id;
      const label=event.name.replace('LA basin CO, ','');
      button.textContent=label.charAt(0).toUpperCase()+label.slice(1);
      const time=document.createElement('small');
      time.textContent=localTime(Date.parse(event.start_utc))+' · '+event.hours+' h';
      button.append(time);
      button.onclick=()=>choose(event);
      $('basinCases').append(button);
    }
  }
}

export function syncBasin(map,release) {
  const co=release.type==='co';
  map.basin=co ? map.info.basin : null;
  $('basinPanel').hidden=$('inventoryScale').disabled=!co;
  $('pointLocation').hidden=$('pointRelease').hidden=$('rate').disabled=co;
  $('predictionSettings').hidden=co;
  $('setSource').hidden=$('placeSource').hidden=co;
  $('locationPanel').hidden=$('weatherSettings').hidden=!!map.basin?.ready;
  $('labels').setAttribute('aria-label',co ? 'Tap to pin a location' : 'Tap to move the source or pin a location');
  if (co) {
    $('inventoryScale').value=String(Number((release.rate*100).toPrecision(12)));
    $('aqiLabel').hidden=true;
    map.source=null;
    map.mode='pin';
    selectSwitch('tool','pin');
  }
}

export function basinStatus(state) {
  const e=state.latest;
  const complete=e.stage==='complete';
  const p=basinProgress(e,state.total);
  $('stage').textContent=complete ? 'CO maps ready' : state.readyCase ? 'Loading CO maps…' : 'Computing basin CO';
  $('progress').textContent=[p.frames,p.sources,p.eta].filter(Boolean).join(' · ');
  $('performance').textContent=(state.readyCase ? 'Precomputed CO maps' : 'Grouped CO sources')+
    ' · '+e.seconds.toFixed(1)+' s elapsed.';
}

export function clearDisplay(map,legend) {
  map.paint(null,null,null,false,null,null);
  map.tip.hidden=true;
  $('warning').hidden=$('chart').hidden=$('forecastBand').hidden=$('origin').hidden=true;
  if ($('gapBand')) $('gapBand').hidden=true;
  $('progress').textContent=$('timeTicks').textContent=$('utc').textContent='';
  $('local').textContent='California time';
  $('play').disabled=$('scrub').disabled=$('prev').disabled=$('next').disabled=true;
  $('scrub').value=0;
  $('scrub').style.setProperty('--ready','0%');
  legend.draw(null);
  map.drawFront();
}
