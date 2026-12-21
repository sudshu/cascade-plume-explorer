/** Keep an in-progress explorer run alive while a comparison is open. */
import * as api from './client.mjs';

export function submitRun(state, grid, refresh, update) {
  const {source,start,step,hours,mode,cycle}=state;
  const request={...(state.basin ? {basin:true} : {lat:source.lat,lon:source.lon}),start_utc:new Date(start).toISOString(),
    hours,frame_step_h:step,mode,cycle_utc:cycle,saved:state.saved};
  api.submit(request, meta=>{
    state.source=meta.source;
    state.id=meta.id;
    if (state.basin && meta.step) {
      state.step=meta.step;
      state.total=meta.total;
    }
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
    state.frames.push(frame);
    update(k ? 'received' : 'first');
  }, message=>{
    state.total=Math.max(2,state.frames.length);
    state.stopped=state.frames.length<2;
    state.error=message;
    update('error');
  });
}
