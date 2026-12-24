/** Legend edits affect map presentation only. Keep drafts separate from valid limits. */
import {aqiBands,displayNoiseFloor,scaleError,scalePosition,units} from './science.mjs';
import {preference,remember,scalePreference,saveScale} from './preferences.mjs';
import {byId as $,icon,selectSwitch} from './view.mjs';

export function plumeShortcut(event) {
  return (event.key==='h' || event.key==='H') && !event.repeat && !event.isComposing &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.defaultPrevented &&
    !['INPUT','SELECT','TEXTAREA'].includes(event.target?.tagName) &&
    !event.target?.isContentEditable && !document.querySelector('dialog[open]');
}

export class ScaleControls {
  constructor(release,redraw,map) {
    this.release=release;
    this.map=map;
    $('plumeToggle').onclick=()=>this.setVisible(!map.plumeVisible);
    $('showPlume').onclick=()=>{ this.setVisible(true); $('plumeToggle').focus(); };
    this.setVisible(true);
    this.opacity(Number(preference('opacity',100)));
    $('opacity').oninput=()=>{
      this.opacity($('opacity').valueAsNumber);
      remember('opacity',$('opacity').value);
    };
    // Like opacity, this applies across point-source types and both Compare maps.
    release.hideNoise=$('hideNoise').checked=preference('hideNoise','true')!=='false';
    $('hideNoise').onchange=()=>{
      release.hideNoise=$('hideNoise').checked;
      remember('hideNoise',release.hideNoise);
      this.redraw();
    };
    this.resize=new ResizeObserver(()=>this.ticks());
    this.resize.observe($('ticks'));
    this.redraw=redraw;
    this.saved={smoke:scalePreference('smoke'),methane:scalePreference('methane'),co:scalePreference('co')};
    $('scaleButton').onclick=()=>this.expand($('scalePanel').hidden);
    $('scalePanel').onkeydown=e=>{
      if (e.key==='Escape') {this.expand(false);$('scaleButton').focus();}
    };
    for (const key of ['limits','spacing']) {
      for (const button of $(key).querySelectorAll('button')) {
        button.onclick=()=>this.edit({[key]:button.dataset.value});
      }
    }
    $('scaleMin').oninput=$('scaleMax').oninput=()=>this.edit({
      min:$('scaleMin').valueAsNumber,max:$('scaleMax').valueAsNumber
    });
    $('scaleReset').onclick=()=>{
      this.draft={limits:'auto',spacing:'log'};
      this.edit({});
    };
  }

  get settings() { return this.saved[this.release.type]; }

  opacity(value) {
    const percent=value>=20 && value<=100 && value%5===0 ? value : 100;
    $('opacity').value=String(percent);
    $('opacity').setAttribute('aria-valuetext',percent+'%');
    $('opacityValue').textContent=percent+'%';
    this.map.box.style.setProperty('--plume-opacity',String(percent/100));
  }

  setVisible(visible) {
    this.map.setPlumeVisible(visible);
    $('plumeToggle').setAttribute('aria-pressed',String(visible));
    $('plumeIcon').innerHTML=icon(visible ? 'eye' : 'eyeOff');
    $('plumeHidden').hidden=visible;
    $('legendContents').hidden=!visible;
    $('legend').hidden=visible && !this.scale;
    if (visible) this.ticks();
    else this.expand(false);
  }

  expand(open) {
    $('scalePanel').hidden=!open;
    $('scaleButton').setAttribute('aria-expanded',String(open));
  }

  ticks() {
    if (!this.scale) return;
    $('ticks').innerHTML=this.scale.aqi ? aqiBands.map(s=>'<span>'+s+'</span>').join('')
      : legendTicks(this.scale,$('ticks').clientWidth);
  }

  draw(scale,comparing=false,step=1) {
    this.scale=scale;
    $('legend').hidden=!scale && this.map.plumeVisible;
    if (!scale) return;
    const {type,rate}=this.release;
    const {aqi,continuous,colors,levels,custom,spacing}=scale;
    const label=type==='co' ? 'CO added by LA basin emissions' :
      type==='smoke' ? 'Surface PM₂.₅' : 'Methane enhancement';
    $('quantity').textContent=label+' · '+units[type];
    $('aqiLabel').hidden=type!=='smoke';
    $('hideNoiseLabel').hidden=type==='co';
    $('continuous').disabled=!!aqi;
    $('continuous').checked=!!continuous;
    $('steps').classList.toggle('continuous',!!continuous);
    $('ticks').classList.toggle('numeric',!aqi);
    // A Linear scale from 0 leaves its first step clear (see makeScale).
    const clear=!aqi && scale.clear>levels[0], floor=tickLabel(clear ? scale.clear : levels[0]);
    $('steps').innerHTML=continuous
      ? '<span style="background:linear-gradient(to right,'+(clear ? ['transparent',...colors.slice(1)] : colors).join(',')+
        ');border-left-color:'+colors.at(-1)+'"></span>'
      : colors.map((c,i)=>clear && i===0 ? '<span class="clear" title="Below '+floor+': not drawn"></span>'
        : '<span title="'+(aqi ? aqiBands[i] : '≥ '+levels[i])+
        '" style="background:'+c+';border-left-color:'+c+'"></span>').join('');
    if (comparing) $('sharedScale').textContent=aqi ? 'Both maps use the same AQI thresholds.'
      : custom ? 'Both maps use your custom limits.' : 'The first WRF-Chem frame sets the scale for both maps.';
    const cadence=step===2 ? '2 h samples' : 'Hourly';
    const noise=displayNoiseFloor(this.release);
    const noiseNote='Not drawn below about '+tickLabel(Number(noise.toPrecision(2)))+
      ' '+units[type]+' for this source, nor tiny faint specks (model noise)';
    // When the noise cutoff sits above the legend's own lower limit, it is the
    // only cutoff a reader sees, so name just that one.
    const noiseCuts=noise>(aqi ? .1 : clear ? scale.clear : levels[0]);
    const low=noiseCuts ? noiseNote : aqi ? 'Below 0.1 hidden'
      : continuous && (spacing==='log' || clear) ? 'Fades out below '+floor : 'Below '+floor+' transparent';
    const note=aqi ? 'Fixed EPA breakpoints · '+low+' · Not an official AQI' : low;
    $('scaleNote').textContent=type==='co'
      ? Math.round(100*this.map.info.basin.share)+'% of CO emissions in the model window · '+
        Number((100*rate).toPrecision(6))+'% inventory · '+cadence+' · '+note
      : rate+' t/h · '+cadence+', this source only · '+note+(noise && !noiseCuts ? '\n'+noiseNote : '');
    this.sync(scale);
    this.ticks();
  }

  sync(scale) {
    $('scaleSettings').hidden=!!scale.aqi;
    if (this.type!==this.release.type) {
      this.type=this.release.type;
      this.draft={...this.settings};
      $('minUnit').textContent=$('maxUnit').textContent=units[this.type];
      this.show();
    }
  }

  show() {
    const {limits,spacing,min,max}=this.draft;
    const custom=limits==='custom';
    selectSwitch('limits',limits);
    selectSwitch('spacing',spacing);
    $('scaleInputs').hidden=!custom;
    const error=custom ? scaleError(this.draft) : '';
    $('scaleError').textContent=error;
    for (const [key,value] of [['scaleMin',min],['scaleMax',max]]) {
      const input=$(key);
      if (custom && input!==document.activeElement && Number.isFinite(value)) input.value=value;
      input.setAttribute('aria-invalid',String(!!error));
    }
    return !error;
  }

  edit(change) {
    if (change.limits==='auto' && scaleError(this.draft)) {
      this.draft={...this.settings,spacing:this.draft.spacing};
    }
    Object.assign(this.draft,change);
    if (change.limits==='custom' && this.draft.min==null) {
      this.draft.min=this.scale.min;
      this.draft.max=this.scale.max;
    }
    if (!this.show()) return;
    this.saved[this.type]={...this.draft};
    saveScale(this.type,this.settings);
    this.redraw(true); // Only the colors changed. Keep the point readouts.
  }
}

function tickLabel(v) {
  if (v===0) return '0';
  if (v>=1000 && v<1e6) return Number((v/1000).toPrecision(5))+'k';
  if (v<.001 || v>=1e6) return Number(v.toPrecision(4)).toExponential().replace('e+','e').replace('e-','e−');
  return String(Number(v.toPrecision(6)));
}

/** Keep both endpoints legible on phones. Skip crowded intermediate labels. */
export function legendTicks(scale,width) {
  const {levels,continuous}=scale;
  const ticks=levels.map((v,i)=>{
    const fraction=continuous ? scalePosition(scale,v) : i/levels.length;
    const text=tickLabel(v), size=text.length*6.5;
    const x=fraction*width;
    const offset=Math.max(0,Math.min(size/2,x),x+size-width);
    return {text,v,fraction,left:x-offset,right:x-offset+size,offset};
  });
  const last=ticks.at(-1);
  let end=-Infinity;
  return ticks.filter((t,i)=>{
    if (i && t!==last && (t.left<end+5 || t.right>last.left-5)) return false;
    end=t.right;
    return true;
  }).map(t=>'<span title="'+t.v+'" style="left:'+(100*t.fraction)+'%;transform:translateX(-'+
    t.offset+'px)">'+t.text+'</span>').join('');
}
