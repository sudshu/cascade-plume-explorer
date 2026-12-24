/** Keep an in-progress explorer run alive while a comparison is open. */
import * as api from './client.mjs';
import {farFieldHotSpots} from './science.mjs';
import {preference,remember} from './preferences.mjs';
import {selectSwitch} from './view.mjs';

/** Keep an explicit choice separate from the browser's provisional default. */
export function predictionSwitch(onSwitch,initial,restart) {
  const saved=preference('predictions');
  let choice=saved==='1' || saved==='2' ? +saved : undefined;
  let displayed=choice ?? initial;
  selectSwitch('predictions',displayed);
  onSwitch('predictions',value=>{
    choice=+value;
    remember('predictions',value);
    if (displayed===choice) return;
    displayed=choice;
    restart();
  });
  return {
    get choice() { return choice; },
    setDefault(count) {
      if (choice!=null || displayed===count) return;
      displayed=count;
      selectSwitch('predictions',count);
    }
  };
}

export function submitRun(state, grid, refresh, update, accepted) {
  const {source,start,step,hours,mode,cycle}=state;
  if (!state.basin) state.hotSpots=[];
  const request={...(state.basin ? {basin:true} : {lat:source.lat,lon:source.lon}),start_utc:new Date(start).toISOString(),
    hours,frame_step_h:step,mode,cycle_utc:cycle,saved:state.saved};
  if (!state.basin && state.predictions!=null) request.predictions=state.predictions;
  return api.submit(request, meta=>{
    state.source=meta.source;
    state.id=meta.id;
    if (state.basin && meta.step) {
      state.step=meta.step;
      state.total=meta.total;
    }
    accepted?.();
    if (!state.basin) update('source');
  }, event=>{
    state.latest=event;
    if (event.stage==='plan') state.forecastFrom=event.forecast_from;
    update(event.stage);
    if (event.stage==='complete') refresh();
  }, (frame,k)=>{
    if (k!==state.frames.length || frame.rows!==grid.rows || frame.cols!==grid.cols) {
      throw Error('Unexpected frame geometry or order. Restart this run.');
    }
    if (!state.basin) state.hotSpots.push(farFieldHotSpots(frame,state.source));
    state.frames.push(frame);
    update(k ? 'received' : 'first');
  }, message=>{
    state.total=Math.max(2,state.frames.length);
    state.stopped=state.frames.length<2;
    state.error=message;
    update('error');
  });
}
