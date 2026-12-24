/** Case / example lists, score chart, and comparison layout controls. */
import {byId as $, coordinates, selectSwitch} from './view.mjs';
import {caseIndex,loadCase} from './showcase.mjs';
import {localTime, missingHours} from './science.mjs';
import {clamp} from './geo.mjs';

function option(name,badge,note,details) {
  const button=document.createElement('button');
  for (const [tag,text] of [['strong',name],['small',badge],['span',note],['span',details]]) {
    const part=document.createElement(tag);
    part.textContent=text;
    if (text===details) part.className='eventDetails';
    button.append(part);
  }
  $('choiceList').append(button);
  return button;
}

export function listExamples(info, choose) {
  ++generation;
  $('choiceIntro').textContent='Choose an example. Point sources use illustrative rates. Basin CO uses steady EDGAR emissions. Releases are already underway at the first frame.';
  $('choiceStatus').textContent='';
  $('choiceList').replaceChildren();
  for (const event of [...info.examples,...(info.basin?.cases || [])]) {
    const {name,description,type,rate,start_utc,hours}=event;
    const t=Date.parse(start_utc);
    const missing=start_utc && missingHours(t,hours,1,info.coverage);
    const coverage=type==='co' && info.basin.ready ? 'Precomputed' : !start_utc ? 'Forecast' : !missing ? 'Cached' :
      info.offline ? 'Missing '+missing+' hours offline' : 'On demand';
    const when=start_utc ? localTime(t)+' · '+hours+' h' : 'Latest supported start · up to 48 h';
    const label=type==='methane' ? 'Methane' : 'Smoke PM₂.₅';
    const details=type==='co' ? 'CO · '+info.basin.n+' grouped sources · '+when :
      label+' · '+rate+' t/h · '+when+' · '+coordinates(event);
    option(name,coverage,description,details).onclick=()=>{
      $('details').close();
      choose(event);
    };
  }
}

let generation=0;
export async function listCases(grid,current,choose) {
  // Without a picker callback, return the same indexed choices without touching the dialog.
  const choices=caseIndex().then(rows=>rows.map(item=>({...item,load:()=>loadCase(item.id,grid)})));
  if (!choose) return choices;
  const id=++generation;
  $('choiceIntro').textContent='Held-out days and source CH4_003. Both maps use the same WRF weather. The mass ratio is emulator / WRF-Chem.';
  $('choiceList').replaceChildren();
  $('choiceStatus').textContent='Reading cases…';
  try {
    const cases=await choices;
    if (generation!==id || !$('details').open) return;
    $('choiceStatus').textContent=cases.length ? '' : 'No comparison cases stored.';
    for (const item of cases) {
      const {pooled_r2,mass_ratio}=item.metrics;
      const button=option(item.title,'2 h · '+item.n_frames+' frames',item.note,
        'Pooled R² '+pooled_r2.toFixed(3)+'    ·    Mass ratio '+mass_ratio.toFixed(2));
      button.setAttribute('aria-current',String(current===item.id));
      button.onclick=async()=>{
        const token=++generation;
        $('choiceStatus').textContent='Loading both fields…';
        try {
          const data=await item.load();
          if (generation!==token || !$('details').open || $('choices').hidden) return;
          $('details').close();
          choose(data);
        } catch (err) {
          if (generation===token) $('choiceStatus').textContent=err.message;
        }
      };
    }
  } catch (err) {
    if (generation===id) $('choiceStatus').textContent=err.message;
  }
}

export function fillCase({meta,source}) {
  const m=meta.metrics;
  $('caseBtn').textContent=meta.title;
  $('caseNote').textContent=meta.note;
  $('pooled').textContent=m.pooled_r2.toFixed(3);
  $('mass').textContent=m.mass_ratio.toFixed(2);
  $('caseSource').textContent=meta.tracer+' · '+coordinates(source)+' · steady source';
  $('stage').textContent=meta.title.split(',')[0]+' · WRF weather · '+meta.frame_step_h+' h';
  $('performance').textContent='Precomputed comparison with WRF weather. '+
    (meta.predictions===2 ? 'The emulator map averages two predictions. ' : '')+
    'Scores use the original unit source.';
}

export function drawScore(meta,index) {
  const r=meta.metrics.frame_r2;
  const low=Math.min(.7, Math.floor(Math.min(...r)*10)/10);
  const x=i=>31+228*i/(r.length-1);
  const y=v=>9+52*(1-v)/(1-low);
  const now=r[index].toFixed(3);
  $('frameScore').textContent=now;
  $('progress').textContent='Pooled R² '+meta.metrics.pooled_r2.toFixed(3)+' · Frame R² '+now;
  const ticks=[1,(1+low)/2,low].map(v=>
    '<path d="M31 '+y(v)+'H259" stroke="#e1e9ed"/><text x="1" y="'+(y(v)+3)+'">'+v.toFixed(2)+'</text>').join('');
  $('scoreLine').innerHTML='<g fill="#50697a" font-size="10">'+ticks+
    '<text x="31" y="78">Start</text><text text-anchor="end" x="259" y="78">+'+
    (r.length-1)*meta.frame_step_h+' h</text></g>'+
    '<polyline points="'+r.map((v,i)=>x(i)+','+y(v)).join(' ')+
    '" stroke="#006e67" stroke-width="1.9" stroke-linejoin="round" fill="none"/>'+
    '<path d="M'+x(index)+' 5V65" stroke="#23465a"/><circle cx="'+x(index)+'" cy="'+
    y(r[index])+'" r="4.3" stroke="#17394c" stroke-width="1.5" fill="#ffbf57"/>';
}

export function comparisonControls(map) {
  const bar=$('divider');
  let pct=50, layout='swipe';
  function set(value) {
    pct=clamp(value,2,98);
    map.box.style.setProperty('--cut',pct+'%');
    bar.setAttribute('aria-valuenow',Math.round(pct));
  }
  function move(e) {
    const rect=map.box.getBoundingClientRect();
    set(100*(e.clientX-rect.left)/rect.width);
  }
  bar.onpointerdown=e=>{bar.setPointerCapture(e.pointerId);move(e);};
  bar.onpointermove=e=>{if (bar.hasPointerCapture(e.pointerId)) move(e);};
  bar.onkeydown=e=>{
    const value={Home:2,End:98,ArrowLeft:pct-2,ArrowRight:pct+2}[e.key];
    if (value!=null) {e.preventDefault();set(value);}
  };
  const apply=()=>{
    const panels=layout==='panels' && window.innerWidth>=1100;
    selectSwitch('layout',panels?'panels':'swipe');
    map.setLayout(map.mode==='compare',panels);
  };
  for (const button of $('layout').querySelectorAll('button')) {
    button.onclick=()=>{layout=button.dataset.value;apply();};
  }
  window.addEventListener('resize',()=>{if (map.mode==='compare') apply();});
  return enabled=>{
    $('comparison').hidden=$('compareOverlay').hidden=$('layout').hidden=!enabled;
    $('compareBtn').setAttribute('aria-pressed',String(enabled));
    $('compareBtn').title=enabled ? 'Back to Explorer' : 'Compare with WRF-Chem';
    $('compareLabel').textContent=enabled ? 'Back to Explorer' : 'Compare';
    $('panelTitle').textContent=enabled ? 'Comparison' : 'Scenario';
    $('setupText').textContent=enabled ? 'Case & scores' : 'Scenario';
    document.body.classList.toggle('comparing',enabled);
    set(50);
    apply();
  };
}
