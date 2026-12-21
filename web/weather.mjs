/** Past and forecast weather selection, always using California wall time. */
import {forecast,describeCycle} from './client.mjs';
import {HOUR, parts, dayHours, localTime, utcTime, missingHours} from './science.mjs';
import {byId as $,selectSwitch} from './view.mjs';

export function forecastWindow(status,step) {
  const cycle = Date.parse(status.cycle_utc);
  const end = Date.parse(status.valid_to);
  const now = Math.floor(Date.parse(status.now_utc)/HOUR)*HOUR;
  // Offline, keep an expired cycle available for replay from its issue time.
  const latest = Math.min(now,end-step*HOUR,status.latest_start?Date.parse(status.latest_start):Infinity);
  const start = now >= end ? cycle : latest;
  return {cycle,end,latest,start};
}

export function durationLimit(start, end, step) {
  return Math.floor((end-start)/(step*HOUR))*step;
}

function issueText(status) {
  const t = Date.parse(status.cycle_utc);
  const day = new Intl.DateTimeFormat('en-US',{timeZone:'UTC',month:'short',day:'numeric'}).format(t);
  const hour = new Date(t).toISOString().slice(11,13);
  const age = status.age_hours < 1 ? 'less than 1 h' : Math.floor(status.age_hours)+' h';
  const expired = Date.parse(status.now_utc) >= Date.parse(status.valid_to);
  return 'HRRR forecast issued '+localTime(t)+' ('+hour+' UTC '+day+') · '+age+' ago. '+
    (expired ? 'Replay only. Ended ' : 'Valid through ')+localTime(Date.parse(status.valid_to))+'.';
}

export class WeatherForm {
  constructor(info) {
    this.info = info;
    this.step = info.defaults.frame_step_h;
    this.past = Date.parse(info.defaults.start_utc);
    this.pastHours = info.defaults.hours;
    this.mode = 'hindcast';
    this.generation = 0;
    $('date').onchange = ()=>this.setHours();
    $('hour').onchange = ()=>this.updateDuration();
    $('forecastDuration').onchange = ()=>this.check();
  }

  get isForecast() { return this.mode === 'forecast'; }
  get start() { return Number($('hour').value); }
  get hours() { return this.isForecast ? Number($('forecastDuration').value) : this.pastHours; }

  async setMode(mode,pastStart,saved=null) {
    this.saved=saved;
    const id = ++this.generation;
    if (!this.isForecast && this.start) this.past = this.start;
    if (pastStart) this.past = pastStart;
    this.mode = mode;
    selectSwitch('weatherMode',mode);
    $('cycle').hidden = !this.isForecast;
    $('duration').hidden = this.isForecast;
    $('forecastDuration').hidden = !this.isForecast;
    this.status = this.window = null;
    if (!this.isForecast) {
      this.configure(this.past);
      return true;
    }
    this.disable('Checking for the latest complete HRRR forecast…');
    try {
      const data=saved ? describeCycle(saved.cycle,'Saved forecast.') : await forecast();
      if (id!==this.generation) return false;
      if (!data.cycle_utc) {
        this.disable(this.info.offline ? 'No complete forecast is stored offline.' :
          'Forecast unavailable. Select Forecast to try again.');
        return;
      }
      this.status = data;
      this.window = forecastWindow(data,this.step);
      $('cycle').textContent = issueText(data)+(data.message ? ' '+data.message : '');
      this.configure(saved ? saved.start*HOUR : this.info.offline ? this.window.cycle : this.window.start);
      if (saved) {
        $('forecastDuration').value=String(saved.hours);
        this.check();
      }
      return true;
    } catch (error) {
      if (this.generation === id) this.disable(error.message+' Select Forecast to try again.');
    }
  }

  disable(message) {
    $('cycle').textContent = message;
    $('run').disabled = $('date').disabled = $('hour').disabled = $('forecastDuration').disabled = true;
    $('coverage').textContent = '';
    $('startUTC').textContent = '';
  }

  configure(t) {
    $('date').disabled = $('hour').disabled = $('forecastDuration').disabled = false;
    $('date').min = this.window ? parts(this.window.cycle).date : '2016-09-02';
    $('date').max = parts(this.window?.latest ?? Date.now()).date;
    $('date').value = parts(t).date;
    this.setHours(t);
  }

  setHours(prefer) {
    const old = this.start || prefer;
    const day = dayHours($('date').value).filter(({t}) =>
      !this.window || (t >= this.window.cycle && t <= this.window.latest));
    $('hour').replaceChildren(...day.map(o => new Option(o.label,o.t)));
    const match = day.find(o => o.t === prefer) ||
      (old && day.find(o => parts(o.t).hour === parts(old).hour));
    if (match) $('hour').value = match.t;
    this.updateDuration();
  }

  setStep(step) {
    this.step = step;
    if (this.status) {
      const old = this.start;
      this.window = forecastWindow(this.status,step);
      this.configure(Math.min(old,this.window.latest));
    } else this.check();
  }

  updateDuration() {
    if (this.window) {
      const max = this.start ? durationLimit(this.start,this.window.end,this.step) : 0;
      const options = [];
      for (let n=max; n>0; n-=this.step) options.push(new Option(n+' h'+(n===max?' · full range':''),n));
      $('forecastDuration').replaceChildren(...options);
    }
    this.check();
  }

  check() {
    if (this.isForecast && !this.window) return false;
    const valid = Boolean($('date').value && $('hour').value && this.hours);
    const missing = valid ? missingHours(this.start,this.hours,this.step,this.info.coverage,this.window?.cycle) : null;
    $('startUTC').textContent = valid ? utcTime(this.start) : 'Choose an available date.';
    const saved=this.saved?.start===this.start/HOUR && this.saved.hours===this.hours && this.saved.step===this.step;
    const analysisOnly=saved && this.saved.cutoff>=this.start/HOUR+this.hours;
    const needCycle=this.isForecast && !analysisOnly && !this.info.storage.cycles.includes(this.window.cycle/HOUR);
    const stored = missing === 0 && !needCycle;
    const future=!this.isForecast && this.start+this.hours*HOUR>Date.now();
    $('coverage').classList.toggle('missing',!stored);
    const noun = this.isForecast ? 'analysis hours' : 'weather hours';
    $('coverage').textContent = !valid ? 'Select a whole hour.' : future ? 'End this window in the past or choose Forecast.'
      : stored ? 'Weather cached · Manage downloads' : needCycle && !missing ? 'Load forecast on demand · about 47 MB'
      : this.info.offline ? 'Missing '+missing+' '+noun+' offline.'+(this.isForecast?' Need 28 hours of history.':'')
      : missing+' '+noun+' to load on demand';
    $('connection').textContent = this.info.offline ? 'Saved weather' : stored ? 'Local weather' : 'On demand';
    $('dataBtn').classList.toggle('remote',!stored);
    $('run').disabled = !valid || future || (this.info.offline && !stored);
    return stored;
  }
}
