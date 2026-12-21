/** Optional Web Mercator tile layers over a local Natural Earth or terrain background. */
import {loadEarth, drawEarth, earthPlaces} from './naturalearth.mjs';
import {preference, remember} from './preferences.mjs';
import {parts} from './science.mjs';

const options = [
  ['map','USGS map'], ['satellite','USGS imagery'], ['earth','Natural Earth'],
  ['terrain','Terrain'], ['nasa','NASA satellite of the day']
];
const local = key => key === 'earth' || key === 'terrain';

export function tileSource(key, date) {
  if (key === 'nasa') {
    return {maxNativeZoom:9, url:'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/'+
      'VIIRS_SNPP_CorrectedReflectance_TrueColor/default/'+date+
      '/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg'};
  }
  const service = key === 'satellite' ? 'USGSImageryOnly' : 'USGSTopo';
  return {maxNativeZoom:16, url:'https://basemap.nationalmap.gov/arcgis/rest/services/'+
    service+'/MapServer/tile/{z}/{y}/{x}'};
}

export function basemapChoices(online, preferred) {
  const choices = options.filter(([key]) => online || local(key));
  const selected = choices.some(([key]) => key === preferred) ? preferred : online ? 'map' : 'earth';
  return {choices,selected};
}

// Project XYZ tile boundaries with exactly the camera used by the WRF mesh.
// Round shared edges once to prevent fine seams at fractional zoom levels.
export function tileLayout({scale,camera,w,h},source) {
  const z=Math.max(0,Math.min(source.maxNativeZoom,Math.round(Math.log2(scale*360/256))));
  const n=2**z, side=360*scale/n;
  const x0=w/2-(180+camera.x)*scale, y0=h/2-(180+camera.y)*scale;
  const tiles=[];
  for (let y=Math.max(0,Math.floor(-y0/side));y<n && y*side+y0<h;y++)
    for (let x=Math.max(0,Math.floor(-x0/side));x<n && x*side+x0<w;x++) {
      const left=Math.round(x*side+x0),top=Math.round(y*side+y0);
      const width=Math.round((x+1)*side+x0)-left,height=Math.round((y+1)*side+y0)-top;
      const url=source.url.replace('{z}',z).replace('{x}',x).replace('{y}',y);
      tiles.push({url,left,top,width,height});
    }
  return tiles;
}

export class Basemaps {
  constructor(map) {
    this.map = map;
    this.tiles = map.box.querySelector('#tiles');
    this.twinTiles = map.box.querySelector('#tilesTwin');
    this.select = map.box.querySelector('#basemap');
    this.credit = map.box.querySelector('#credit');
    this.preferred = preference('basemap','map');
    this.visible = 'terrain';
    this.images = new Map();
    this.date = parts(Date.parse(map.info.defaults.start_utc)).date;
    this.select.onchange = () => {
      this.preferred = this.select.value;
      remember('basemap',this.preferred);
      this.choose(this.preferred);
    };
  }

  start() {
    loadEarth().then(earth => {
      this.earth = earth;
      if (this.visible === 'terrain' && this.wanted !== 'terrain') this.show('earth');
    }).catch(() => {
      this.select.querySelector('option[value="earth"]')?.setAttribute('disabled','');
      if (this.wanted === 'earth') this.choose('terrain');
    });
    this.connect(!this.map.info.offline && navigator.onLine !== false);
    window.addEventListener('offline',()=>this.connect(false));
    window.addEventListener('online',()=>this.connect(true));
  }

  connect(online) {
    this.online = online;
    const {choices,selected} = basemapChoices(online,this.preferred);
    this.select.replaceChildren(...choices.map(([key,name]) => new Option(name,key)));
    this.choose(selected);
  }

  revealTiles() {
    // Leave the local backdrop intact until the incoming layer covers it.
    if (!this.images.size || this.visible===this.wanted) return;
    for (const img of this.images.values()) if (!img.complete || !img.naturalWidth) return;
    this.show(this.wanted);
  }

  sync() {
    const key=this.wanted;
    if (!key || local(key)) return;
    const wanted=new Set();
    const tiles=tileLayout(this.map,tileSource(key,this.date));
    for (const [side,parent] of (this.map.panels?[this.tiles,this.twinTiles]:[this.tiles]).entries()) {
      for (const {url,left,top,width,height} of tiles) {
        const id=side+url;
        wanted.add(id);
        let img=this.images.get(id);
        if (!img) {
          img=new Image();
          img.alt='';
          img.crossOrigin='anonymous';
          img.referrerPolicy='no-referrer';
          img.onload=()=>{
            if (this.images.get(id)===img) this.revealTiles();
          };
          img.onerror=()=>{
            if (this.images.get(id)!==img) return;
            this.choose(key==='nasa' ? 'map' : this.earth ? 'earth' : 'terrain');
          };
          this.images.set(id,img);
          parent.append(img);
          img.src=url;
        }
        Object.assign(img.style,{left:left+'px',top:top+'px',width:width+'px',height:height+'px'});
      }
    }
    for (const [id,img] of this.images) if (!wanted.has(id)) {
      img.remove();
      this.images.delete(id);
    }
    this.revealTiles();
  }

  setTime(t) {
    const hour = Math.floor(t/3600000);
    if (this.hour === hour) return;
    this.hour = hour;
    const date = parts(t).date;
    if (date === this.date) return;
    this.date = date;
    if (this.online && this.preferred === 'nasa') this.choose('nasa');
  }

  show(key) {
    this.visible = key;
    this.tiles.style.opacity = local(key) ? 0 : 1;
    this.twinTiles.style.opacity = this.tiles.style.opacity;
    this.credit.hidden = false;
    if (key === 'nasa') {
      this.credit.textContent = 'VIIRS true color, '+this.date+', early-afternoon overpass · NASA GIBS / EOSDIS';
    } else if (key === 'earth') this.credit.textContent = 'Natural Earth, public domain';
    else if (key === 'terrain') this.credit.textContent = 'WRF terrain · 3 km';
    else this.credit.textContent = 'USGS · The National Map';
    this.map.drawBase();
    this.map.drawFront();
  }

  choose(key) {
    this.wanted=this.select.value=key;
    this.select.classList.toggle('daily',key==='nasa');
    this.images.clear();
    this.tiles.replaceChildren();
    this.twinTiles.replaceChildren();
    this.show(key==='terrain' || !this.earth ? 'terrain':'earth');
    this.sync();
  }

  drawBase(ctx,drawRaster) {
    if (!this.earth || this.visible !== 'earth') return false;
    const zoom = Math.log2(this.map.scale*360/256);
    drawEarth(ctx,this.earth,this.map.project.bind(this.map),zoom,drawRaster);
    this.places = earthPlaces(this.earth.layers,zoom);
    return true;
  }
}
