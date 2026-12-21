/** Canvas map and optional online tile background. No dependency on the API. */
import {gestures} from './gestures.mjs';
import {rasterize} from './raster.mjs';
import {Basemaps} from './basemaps.mjs';
import {south, latitude, clamp, contains, nearest, pixelLookup, baseScale, pairCamera} from './geo.mjs';

function path(ctx, points) {
  ctx.beginPath();
  for (const [x,y] of points) ctx.lineTo(x,y);
  ctx.closePath();
}

export class PlumeMap {
  constructor(container, grid, info, terrain, onPoint) {
    this.box = container;
    this.grid = grid;
    this.info = info;
    this.onPoint = onPoint;
    this.terrain = terrain;
    this.base = container.querySelector('#relief');
    this.layer = container.querySelector('#plume');
    this.front = container.querySelector('#labels');
    this.second = container.querySelector('#emuLayer');
    this.maps = new Basemaps(this);
    this.scratch = new Uint32Array(grid.lat.length+1);
    this.tip = container.querySelector('#probe');
    this.source = null;
    this.pin = null;
    this.wind = false;
    this.plumeVisible = true;
    this.mode = 'source';
    this.camera = {x:-118.30, y:south(34.33), zoom:1};
    gestures(this);
    this.resize = new ResizeObserver(() => this.redraw());
    this.resize.observe(container);
    this.terrain.addEventListener('load', () => this.drawBase());
    this.redraw();
  }

  project(lat, lon) {
    return [(lon - this.camera.x)*this.scale + this.w/2,
      (south(lat) - this.camera.y)*this.scale + this.h/2];
  }

  locate(x, y) {
    const lat = latitude(this.camera.y + (y - this.h/2) / this.scale);
    const lon = this.camera.x + (x - this.w/2) / this.scale;
    return this.pointAt(lat,lon);
  }

  pointAt(lat,lon) {
    if (!contains(this.info.domain, lat, lon)) return null;
    return {lat,lon,index:nearest(this.grid, lat, lon)};
  }

  frameExample(source,pin) {
    const point=pin && this.pointAt(pin.lat,pin.lon);
    this.pin=point ? {...point,name:pin.name} : null;
    this.camera=this.pin ? pairCamera(source,this.pin,this.w,this.h)
      : {x:source.lon,y:south(source.lat),zoom:1};
    this.queue();
  }

  setPlumeVisible(visible) {
    if (visible===this.plumeVisible) return;
    this.plumeVisible = visible;
    this.tip.hidden = true;
    this.layer.hidden = !visible;
    this.second.hidden = !visible || !this.comparing;
    if (visible) this.paint();
    if (this.basin) this.drawFront();
  }

  setLayout(comparing, panels) {
    this.comparing = comparing;
    this.panels = comparing && panels;
    this.box.classList.toggle('panels',this.panels);
    this.box.classList.toggle('swipe',comparing && !this.panels);
    this.second.hidden = !comparing || !this.plumeVisible;
    if (!comparing) {
      this.other = null;
      this.second.width = this.second.height = 1;
    }
    this.redraw();
  }

  // The two panels have identical cameras. Copy base and label pixels so
  // place selection, outline geometry and arrows cannot drift apart.
  mirror(ctx) {
    if (!this.panels) return;
    const c = ctx.canvas;
    ctx.save();
    ctx.setTransform(1,0,0,1,0,0);
    ctx.clearRect(c.width/2,0,c.width/2,c.height);
    ctx.drawImage(c,0,0,c.width/2,c.height,c.width/2,0,c.width/2,c.height);
    ctx.restore();
  }

  redraw() {
    this.tip.hidden = true;
    this.w = this.box.clientWidth/(this.panels ? 2 : 1);
    this.h = this.box.clientHeight;
    if (!this.w || !this.h) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const c of [this.base,this.front,this.layer,this.second]) {
      if (c===this.second && !this.comparing) continue;
      const wide = this.panels && (c===this.front || c===this.base);
      const w = Math.round(this.w * dpr)*(wide ? 2 : 1), h = Math.round(this.h * dpr);
      if (c.width !== w) c.width = w;
      if (c.height !== h) c.height = h;
      c.getContext('2d').setTransform(w/this.w/(wide?2:1),0,0,h/this.h,0,0);
    }
    this.scale = baseScale(this.w,this.h) * this.camera.zoom;
    this.maps.sync();
    this.drawBase();
    this.lookups = [];
    if (this.image?.width !== this.layer.width || this.image.height !== this.layer.height) {
      this.image = this.layer.getContext('2d').createImageData(this.layer.width,this.layer.height);
      this.pixels = new Uint32Array(this.image.data.buffer);
    }
    this.paint();
    this.drawFront();
    this.distance();
    this.onViewChange?.();
  }

  drawBase() {
    const ctx = this.base.getContext('2d');
    ctx.fillStyle = '#e3e9e7';
    ctx.fillRect(0,0,this.w,this.h);
    const drawRaster = (image,[x,y,right,bottom]) => {
      if (image.naturalWidth) ctx.drawImage(image,
        (x-this.camera.x)*this.scale + this.w/2, (y-this.camera.y)*this.scale + this.h/2,
        (right-x)*this.scale, (bottom-y)*this.scale);
    };
    if (this.maps.drawBase(ctx,drawRaster)) {this.mirror(ctx);return;}
    ctx.save();
    path(ctx, this.info.domain.map(([a,b]) => this.project(a,b)));
    ctx.clip();
    drawRaster(this.terrain,this.info.terrain_bounds);
    ctx.restore();
    this.mirror(ctx);
  }

  paint(frame=this.frame, field=this.field, scale=this.color, smooth=this.smooth, time=this.time, other=this.other) {
    this.other = other;
    const changed = frame !== this.frame;
    this.frame = frame;
    this.field = field;
    this.color = scale;
    this.smooth = !!smooth;
    this.time = time;
    if (time != null) this.maps.setTime(time);
    // Retain both current fields while hidden. Wind and the dated basemap
    // still advance, but no raster lookup or canvas upload is needed.
    if (changed && this.wind) this.drawFront();
    if (!this.plumeVisible) return;
    if (!this.image) return;
    const ctx = this.layer.getContext('2d');
    if (frame && field && scale) {
      // The same legend covers both layers, including interpolated fields.
      const top=scale.levels.at(-1);
      let overflow=false;
      for (let i=0; i<field.length; i++) {
        if (field[i]>top || (other && other[i]>top)) {overflow=true; break;}
      }
      this.box.querySelector('#steps').classList.toggle('overflow',overflow);
      const {width,height} = this.layer;
      const lookup = this.lookups[+this.smooth] ??= pixelLookup(this.grid,(lat,lon) => {
        const [x,y] = this.project(lat,lon);
        return [x*width/this.w, y*height/this.h];
      },width,height,this.smooth);
      rasterize(field,scale,lookup,this.pixels,this.grid.cols,this.scratch);
      ctx.putImageData(this.image,0,0);
      if (this.comparing && other) {
        rasterize(other,scale,lookup,this.pixels,this.grid.cols,this.scratch);
        this.second.getContext('2d').putImageData(this.image,0,0);
      }
    } else ctx.clearRect(0,0,this.w,this.h);
  }

  drawFront() {
    const ctx = this.front.getContext('2d');
    ctx.clearRect(0,0,this.w,this.h);
    ctx.save();
    path(ctx, this.info.domain.map(([a,b]) => this.project(a,b)));
    ctx.strokeStyle = '#294e60';
    ctx.lineWidth = 2;
    ctx.stroke();
    path(ctx, this.info.tested.map(([a,b]) => this.project(a,b)));
    ctx.setLineDash([6,5]);
    ctx.lineWidth = 2.8;
    ctx.strokeStyle = '#ffffffa8';
    ctx.stroke();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = '#224d57';
    ctx.stroke();
    ctx.restore();
    if (this.frame && this.wind) this.winds(ctx);
    if (this.basin && this.plumeVisible) {
      ctx.save();
      ctx.fillStyle='#122f41a8';
      ctx.strokeStyle='#ffffffbd';
      ctx.lineWidth=.8;
      for (const [lat,lon] of this.basin.dots) {
        const [x,y]=this.project(lat,lon);
        ctx.beginPath();
        ctx.arc(x,y,2,0,2*Math.PI);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
    if (this.maps.visible === 'earth') this.cityNames(ctx,this.maps.places);
    else if (['terrain','satellite','nasa'].includes(this.maps.visible)) this.cityNames(ctx,this.info.cities);
    for (const point of [this.source,this.pin]) {
      if (!point) continue;
      const [x,y] = this.project(point.lat,point.lon);
      const isPin = point === this.pin;
      ctx.save();
      ctx.translate(x,y);
      ctx.fillStyle = isPin ? '#04776f' : '#132e42';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.shadowColor = '#0c233d80';
      ctx.shadowBlur = 6;
      ctx.beginPath();
      if (isPin) {
        ctx.moveTo(0,0); ctx.lineTo(-8,-13); ctx.arc(0,-17,9,2.68,6.74); ctx.closePath();
      } else ctx.arc(0,0,9,0,Math.PI*2);
      ctx.fill(); ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.arc(0,isPin ? -17 : 0,3.5,0,Math.PI*2);
      ctx.fillStyle = isPin ? 'white' : '#ffb445'; ctx.fill();
      ctx.restore();
    }
    this.mirror(ctx);
  }

  cityNames(ctx,places) {
    const occupied = [this.source,this.pin].filter(Boolean).map(p => {
      const [x,y] = this.project(p.lat,p.lon);
      return [x-14,y-18,x+14,y+15];
    });
    ctx.save();
    ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
    if (this.scale > 140 && ['terrain','earth'].includes(this.maps.visible)) {
      const [x,y] = this.project(33.75,-119.32);
      ctx.fillStyle = '#4f7a90'; ctx.font = 'italic 14px Georgia, serif';
      ctx.fillText('Pacific Ocean', x-40,y);
    }
    places.forEach(({lat,lon,name,rank},i) => {
      const [x,y] = this.project(lat,lon);
      if (x < 0 || y < 0 || x > this.w || y > this.h) return;
      const large = rank == null ? i < 2 : rank <= 2;
      ctx.font = (large ? 'bold 16px' : i < 10 ? '600 13px' : '500 12px') + ' system-ui, sans-serif';
      const width = ctx.measureText(name).width;
      const offsets = [[x+6,y],[x-width-6,y],[x-width/2,y+14],[x-width/2,y-14]];
      const spot = offsets.find(([a,b]) => a>1 && b>10 && b<this.h-10 && a+width < this.w && !occupied.some(
        ([l,t,r,d]) => a < r+4 && a+width+4 > l && b-10 < d && b+10 > t));
      if (!spot) return;
      const [a,b] = spot;
      occupied.push([a,b-8,a+width,b+8]);
      ctx.lineWidth = 3; ctx.strokeStyle = '#fffcf1ed'; ctx.fillStyle = '#283f48';
      ctx.strokeText(name,a,b); ctx.fillText(name,a,b);
      ctx.beginPath(); ctx.arc(x,y,large?3:2,0,2*Math.PI);
      ctx.lineWidth = 2; ctx.stroke(); ctx.fill();
    });
    ctx.restore();
  }

  winds(ctx) {
    const {rows,cols,lat,lon} = this.grid;
    const stride = Math.max(1, Math.round(46 / (this.scale * .033)));
    ctx.save();
    ctx.beginPath();
    for (let j=0; j<rows; j+=stride) for (let i=0; i<cols; i+=stride) {
      const k = j*cols+i;
      const [x,y] = this.project(lat[k],lon[k]);
      if (x < 0 || y < 0 || x > this.w || y > this.h) continue;
      const u = this.frame.u[k], v = this.frame.v[k], speed = Math.hypot(u,v);
      if (speed < .25) continue;
      // Project both grid basis vectors. Positive V points up-grid, not due north.
      const a = i === cols-1 ? k-1 : k, b = j === rows-1 ? k-cols : k;
      const dx = u*(lon[a+1]-lon[a])+v*(lon[b+cols]-lon[b]);
      const dy = u*(south(lat[a+1])-south(lat[a]))+v*(south(lat[b+cols])-south(lat[b]));
      const len = 8 + Math.min(19,speed*1.7);
      ctx.save(); ctx.translate(x,y); ctx.rotate(Math.atan2(dy,dx));
      ctx.moveTo(-len/2,0); ctx.lineTo(len/2,0);
      ctx.moveTo(len/2-4,-3); ctx.lineTo(len/2,0); ctx.lineTo(len/2-4,3);
      ctx.restore();
    }
    ctx.lineWidth = 3; ctx.strokeStyle = '#ffffffb0'; ctx.stroke();
    ctx.lineWidth = 1.4; ctx.strokeStyle = '#153b50ce'; ctx.stroke();
    ctx.restore();
  }

  distance() {
    const perKm = this.scale / (111.195 * Math.cos(latitude(this.camera.y)*Math.PI/180));
    const km = [100,50,20,10,5,2,1].find(n => n*perKm <= 95) || 1;
    const bar = this.box.querySelector('#distance');
    bar.style.width = km*perKm+'px';
    bar.textContent = km+' km';
  }

  zoom(factor, x = this.w/2, y = this.h/2) {
    const z = this.camera.zoom, next = clamp(z*factor,.26,7);
    const adjust = (1-z/next)/this.scale;
    this.camera.x += (x-this.w/2)*adjust;
    this.camera.y += (y-this.h/2)*adjust;
    this.camera.zoom = next;
    this.queue();
  }

  fit() {
    const [x,y,r,b] = this.info.terrain_bounds;
    const scale = Math.min((this.w-55)/(r-x),(this.h-120)/(b-y));
    this.camera = {x:(x+r)/2,y:(y+b)/2,zoom:scale/baseScale(this.w,this.h)};
    this.queue();
  }

  queue() {
    if (this.queued) return;
    this.queued = requestAnimationFrame(() => { this.queued = null; this.redraw(); });
  }

}
