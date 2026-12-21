/** Pointer interactions for the shared camera, inspection and source drag. */
import {clamp} from './geo.mjs';

export function gestures(map) {
  const el=map.front, held=new Map();
  const position=e=>{
    const rect=el.getBoundingClientRect();
    return [e.clientX-rect.left,e.clientY-rect.top];
  };
  const measure=()=>{
    const [a,b=a]=held.values();
    return [(a[0]+b[0])/2,(a[1]+b[1])/2,Math.hypot(a[0]-b[0],a[1]-b[1])];
  };
  const localX=x=>map.panels && x>=map.w ? x-map.w : x;
  const marker=(x,y,type)=>{
    if (map.mode!=='source' || !map.source || !map.frame) return false;
    const [u,v]=map.project(map.source.lat,map.source.lon);
    return Math.hypot(x-u,y-v)<=(type==='touch'?25:15);
  };
  let dragged=false, moving=false, start, prev;
  const cancel=()=>{
    if (moving && dragged) map.onDrag('cancel');
    moving=false;
  };
  el.onpointerdown=e=>{
    if (e.button!==0) return;
    map.tip.hidden=true;
    el.setPointerCapture(e.pointerId);
    held.set(e.pointerId,position(e));
    if (held.size>1) cancel();
    dragged=held.size>1;
    start=prev=measure();
    moving=!dragged && marker(start[0],start[1],e.pointerType);
  };
  el.onpointermove=e=>{
    const [x,y]=position(e);
    if (!held.has(e.pointerId)) {
      if (e.pointerType==='mouse') {
        el.style.cursor=marker(x,y,e.pointerType) ? 'grab' : '';
        map.onPoint(map.locate(localX(x),y),x,y,'hover');
      }
      return;
    }
    held.set(e.pointerId,[x,y]);
    const next=measure();
    if (Math.hypot(next[0]-start[0],next[1]-start[1])>5) dragged=true;
    if (!dragged) return;
    if (moving) {
      el.style.cursor='grabbing';
      map.onDrag('move',map.locate(x,y));
      return;
    }
    map.camera.x-=(next[0]-prev[0])/map.scale;
    map.camera.y-=(next[1]-prev[1])/map.scale;
    if (prev[2]>0 && next[2]>0) map.zoom(next[2]/prev[2],localX(next[0]),next[1]);
    prev=next;
    map.queue();
  };
  el.onpointerup=e=>{
    if (!held.delete(e.pointerId)) return;
    if (held.size) {prev=measure();return;}
    const [x,y]=position(e);
    el.style.cursor='';
    if (dragged && moving) map.onDrag('drop',map.locate(x,y));
    else if (!dragged) map.onPoint(map.locate(localX(x),y),x,y,map.mode);
    moving=false;
  };
  el.onpointercancel=()=>{cancel();held.clear();dragged=true;el.style.cursor='';};
  el.onlostpointercapture=e=>{if (held.has(e.pointerId)) el.onpointercancel();};
  el.onpointerleave=e=>{if (e.pointerType==='mouse') map.tip.hidden=true;};
  el.addEventListener('wheel',e=>{
    e.preventDefault();
    if (moving) return;
    const [x,y]=position(e);
    map.zoom(Math.exp(-clamp(e.deltaY,-100,100)*.003),localX(x),y);
  },{passive:false});
}
