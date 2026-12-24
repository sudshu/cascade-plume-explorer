/** Storage controls and saved weather windows. A saved period can be reused
 * for any steady source, tracer and rate. */
import * as api from './client.mjs';
import {Offline} from './offline.mjs';
import {HOUR,utcTime,localTime} from './science.mjs';
import {byId as $} from './view.mjs';

export class StoragePanel {
  constructor(controlled,weather,replay) {
    this.offline=new Offline(controlled,weather.info.basin,api.prepareModel);
    this.weather=weather;
    this.replay=replay;
    this.pending=false;
    $('save').onclick=()=>this.action('Saving the app and model…',()=>this.offline.save());
    $('saveCases').onclick=()=>this.action('Saving three comparison cases…',()=>this.offline.save(true));
    $('keep').onclick=()=>this.action('Verifying the weather for this run…',async()=>{
      await api.keep();
      return 'Weather saved. Open the period below to replay it.';
    });
    $('download').onclick=()=>this.action('Finding the latest 48-hour forecast…',async()=>{
      const cycle=await api.downloadForecast(text=>{$('storageNote').textContent=text;});
      return 'Saved all 48 leads and the analysis history for '+utcTime(cycle*HOUR)+'.';
    });
    $('clear').onclick=()=>{
      if (!confirm('Clear all downloaded weather and saved periods for this site? The app and comparison files will stay.')) return;
      this.action('Clearing downloaded weather…',async()=>{
        await api.clearWeather();
        this.weather.saved=null;
        return 'Weather cleared.';
      });
    };
    this.buttons();
  }
  buttons() {
    $('save').disabled=$('saveCases').disabled=this.pending || !this.offline.enabled;
    $('keep').disabled=this.pending || !api.canKeep();
    $('clear').disabled=this.pending || api.busy();
    $('download').disabled=this.pending || navigator.onLine===false;
    $('keepHint').textContent=api.canKeep()?'Any source can use this weather.':'Available after a run finishes.';
  }
  async action(text,work) {
    if (this.pending) return;
    this.pending=true;
    this.buttons();
    $('storageNote').textContent=text;
    try {
      const done=await work();
      $('storageNote').textContent=done;
      // Persistence is an optional browser hint. Quotas still apply.
      if (navigator.storage?.persist && !this.weather.info.offline) navigator.storage.persist().catch(()=>{});
    } catch (e) {
      $('storageNote').textContent='Could not finish. '+e.message;
    } finally {
      this.pending=false;
      await this.refresh();
    }
  }
  async refresh() {
    this.buttons();
    const {storage}=await api.info();
    this.weather.check();
    const {hours,cycles,bytes,coverage,saved,filled}=storage;
    $('cacheSize').textContent=(bytes/1e6).toFixed(1)+' MB · '+hours+(hours===1?' analysis hour':' analysis hours')+
      (filled?' ('+filled+' filled)':'')+' · '+cycles.length+(cycles.length===1?' forecast cycle':' forecast cycles');
    $('storageWarning').textContent=api.warning() || '';
    $('savedPeriods').replaceChildren(...saved.map(record=>{
      const button=document.createElement('button');
      const type=record.cycle==null?'Past event':'Forecast';
      const start=record.start*HOUR;
      const year=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric'}).format(start);
      button.textContent=type+' · '+localTime(start)+', '+year+
        ' · '+record.hours+' h every '+record.step+' h';
      button.title='Replay from '+utcTime(start)+(record.cycle==null?'':' · issued '+utcTime(record.cycle*HOUR));
      button.onclick=()=>this.replay(record);
      return button;
    }));
    if (!saved.length) $('savedPeriods').textContent='No saved periods yet.';
    $('ranges').replaceChildren(...coverage.map(([a,b])=>{
      const item=document.createElement('li');
      item.textContent=a===b?utcTime(a):utcTime(a).slice(0,-4)+' – '+utcTime(b);
      return item;
    }));
    if (!coverage.length) $('ranges').textContent='No hours stored yet.';
    $('shellStatus').textContent=await this.offline.status().catch(()=>'Could not verify the saved app.');
    this.buttons();
  }
}
