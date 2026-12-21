/** Frozen-time drag preview. A new cell invalidates every older response. */
import {preview} from './client.mjs';
import {DisplayFields} from './playback.mjs';
import {localTime} from './science.mjs';
import {byId as $, coordinates} from './view.mjs';

export class DragPreview {
  constructor(map,frame,runId,release,scale,wasPlaying) {
    Object.assign(this,{map,frame,runId,release,scale,wasPlaying});
    this.fields=new DisplayFields();
    this.source=map.source;
    map.box.classList.toggle('dragging',true);
    $('dragStatus').hidden=false;
  }

  invalidate() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.map.box.classList.toggle('ready',false);
  }

  move(point) {
    const cell=point?.index ?? -1;
    if (cell===this.cell) return;
    this.cell=cell;
    this.invalidate();
    const {map,frame}=this;
    const target=cell<0 ? null : {lat:map.grid.lat[cell],lon:map.grid.lon[cell]};
    map.source=target;
    map.drawFront();
    if (!target) {
      $('dragStatus').textContent='Outside the domain. Release to cancel.';
      return;
    }
    const label=localTime(frame.time)+' · '+coordinates(target);
    $('dragStatus').textContent='Computing preview · '+label;
    const controller=this.controller=new AbortController();
    this.timer=setTimeout(async()=>{
      try {
        const start=performance.now();
        const response=await preview(target,frame.time,this.runId,controller.signal);
        if (controller.signal.aborted || response.time!==frame.time) return;
        const elapsed=Math.round(performance.now()-start);
        $('lastPreview').hidden=false;
        $('lastPreview').textContent='Last source preview · '+elapsed+
          ' ms including assembly and inference. The 80 ms wait before requesting a cell is separate.';
        const field=this.fields.get(response,this.release).field;
        map.paint(response,field,this.scale,this.release.smooth,frame.time);
        map.box.classList.toggle('ready',true);
        $('dragStatus').textContent='Preview · '+label+' · Release to run';
      } catch (error) {
        if (!controller.signal.aborted) $('dragStatus').textContent='Preview unavailable. Release to run.';
      }
    },80);
  }

  stop() {
    this.invalidate();
    this.map.source=this.source;
    this.map.box.classList.toggle('dragging',false);
    $('dragStatus').hidden=true;
    this.map.drawFront();
  }
}
