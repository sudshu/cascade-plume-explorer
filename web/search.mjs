/** Map search, independent of weather and playback. Only the fixed same-origin
 * asset is fetched, once on focus. Coordinates also work without that file. */
import {PlaceIndex,parseCoordinates,placeZoom} from './places.mjs';
import {clamp,contains,latitude,south} from './geo.mjs';
import {byId as $} from './view.mjs';

async function loadPlaces() {
  const response=await fetch('assets/places.json',{mode:'same-origin'});
  if (!response.ok) throw Error('Place list unavailable');
  return new PlaceIndex(await response.json());
}

export function installSearch(map) {
  const box=$('placeSearch'), input=$('placeInput'), toggle=$('searchBtn');
  const menu=$('placeMenu'), list=$('placeOptions'), status=$('placeStatus');
  const popup=$('placePopup'), marker=$('placeMarker');
  let index, loading, results=[], options=[], active=-1, selected, pendingEnter=false;

  function collapse() {
    pendingEnter=false;
    active=-1;
    results=[];
    options=[];
    menu.hidden=true;
    input.setAttribute('aria-expanded','false');
    input.removeAttribute('aria-activedescendant');
  }

  function close() {
    collapse();
    input.value='';
    box.classList.toggle('open',false);
    toggle.setAttribute('aria-expanded','false');
    popup.hidden=marker.hidden=true;
    selected=null;
  }

  function dismiss() {
    close();
    (window.innerWidth<=600 ? toggle : input).focus({preventScroll:true});
  }

  function position() {
    if (!selected) return;
    const [x,y]=map.project(selected.lat,selected.lon);
    marker.style.left=x+'px';
    marker.style.top=y+'px';
    const w=popup.offsetWidth, h=popup.offsetHeight;
    popup.style.left=clamp(x-w/2,6,map.w-w-6)+'px';
    popup.style.top=clamp(y-h-18>=60 ? y-h-18 : y+18,6,map.h-h-6)+'px';
  }
  map.onViewChange=position;

  function choose(place) {
    close();
    selected=place;
    const {lat,lon,name,kind}=place;
    const point=map.pointAt(lat,lon);
    $('placeName').textContent=name;
    $('placeOutside').hidden=!!point;
    $('placeActions').hidden=!point;
    $('placeSource').hidden=!!map.basin;
    function apply(mode) {
      close();
      if (point) map.onPoint({...point,name},0,0,mode);
    }
    $('placeSource').onclick=()=>apply('source');
    $('placePin').onclick=()=>apply('pin');
    popup.hidden=marker.hidden=false;
    map.tip.hidden=true;
    map.camera={x:lon,y:south(lat),zoom:placeZoom(kind)};
    map.redraw();
    $('placeClose').focus({preventScroll:true});
  }

  function highlight(i) {
    if (active>=0) options[active].setAttribute('aria-selected','false');
    active=i;
    const item=options[i];
    input.setAttribute('aria-activedescendant',item.id);
    item.setAttribute('aria-selected','true');
    item.scrollIntoView({block:'nearest'});
  }

  function option(place,i) {
    const item=document.createElement('div');
    item.id='placeOption'+i;
    item.setAttribute('role','option');
    item.setAttribute('aria-selected','false');
    const name=document.createElement('strong'), detail=document.createElement('small');
    name.textContent=place.name;
    detail.textContent=place.kind+(place.county ? ' · '+place.county : '');
    item.append(name,detail);
    if (!contains(map.info.tested,place.lat,place.lon)) {
      const warning=document.createElement('small');
      warning.textContent='Outside tested area';
      item.append(warning);
    }
    // Let touch scroll the list, and keep keyboard focus on the combobox.
    item.onmousedown=e=>e.preventDefault();
    item.onclick=()=>choose(place);
    return item;
  }

  function update() {
    collapse();
    const query=input.value.trim();
    if (!query) return;
    const coords=parseCoordinates(query);
    if (coords) results=[coords];
    else if (index) results=index.search(query,{lat:latitude(map.camera.y),lon:map.camera.x});
    options=results.map(option);
    list.replaceChildren(...options);
    status.textContent=results.length ? '' : index ? 'No places found.' : loading ? 'Loading places…'
      : 'Place list unavailable. Try coordinates or reopen search.';
    menu.hidden=false;
    menu.scrollTop=0;
    input.setAttribute('aria-expanded','true');
  }

  function ensureIndex() {
    if (!index && !loading) loading=loadPlaces().then(data=>{
      index=data;
    }).catch(()=>{
      // Allow a retry on the next focus. Coordinate entry stays available.
      index=null;
    }).finally(()=>{
      loading=null;
      if (menu.hidden || results.length) return;
      const enter=pendingEnter;
      update();
      if (enter && results.length) choose(results[0]);
    });
    return loading;
  }

  async function lookup(query) {
    const point=parseCoordinates(query);
    if (point) return point;
    await ensureIndex();
    return index?.search(query,{lat:latitude(map.camera.y),lon:map.camera.x})[0] || null;
  }

  input.onfocus=()=>{
    popup.hidden=marker.hidden=true;
    selected=null;
    ensureIndex();
    update();
  };
  input.oninput=update;
  input.onkeydown=e=>{
    if (e.isComposing) return;
    if (e.key==='Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!menu.hidden) collapse();
      else dismiss();
    } else if (e.key==='ArrowDown' || e.key==='ArrowUp') {
      e.preventDefault();
      if (menu.hidden) update();
      if (results.length) {
        const n=results.length;
        highlight(e.key==='ArrowDown' ? (active+1)%n : active<=0 ? n-1 : active-1);
      }
    } else if (e.key==='Enter' && !menu.hidden) {
      e.preventDefault();
      if (results.length) choose(results[Math.max(0,active)]);
      else if (loading) pendingEnter=true;
    }
  };
  toggle.onclick=()=>{
    box.classList.toggle('open',true);
    toggle.setAttribute('aria-expanded','true');
    input.focus({preventScroll:true});
  };
  $('searchClose').onclick=$('placeClose').onclick=dismiss;
  window.addEventListener('keydown',e=>{
    if (e.key==='Escape' && !document.querySelector('dialog[open]') &&
        (selected || !menu.hidden || toggle.getAttribute('aria-expanded')==='true')) dismiss();
  });
  function outside(e) {
    if ((selected || input.value || toggle.getAttribute('aria-expanded')==='true') &&
        !box.contains(e.target) && !popup.contains(e.target)) close();
  }
  window.addEventListener('pointerdown',outside);
  window.addEventListener('focusin',outside);
  return {close,lookup,choose};
}
