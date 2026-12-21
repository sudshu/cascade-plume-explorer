/** Offline Natural Earth II raster and clipped Natural Earth 1:10m vectors. */
export async function loadEarth() {
  const root = 'assets/naturalearth/';
  async function json(name) {
    const response = await fetch(root+name);
    if (!response.ok) throw Error('Natural Earth data unavailable.');
    return response.json();
  }
  const meta = await json('naturalearth.json');
  const image = new Image();
  const loaded = new Promise((resolve,reject) => {
    image.onload = resolve;
    image.onerror = reject;
    image.src = root + meta.raster.file;
  });
  const [layers] = await Promise.all([json(meta.vectors.file),loaded]);
  return {image,bounds:meta.raster.bounds,layers};
}

export function earthPlaces(layers, zoom) {
  const maxRank = zoom < 7 ? 4 : zoom < 8 ? 6 : zoom < 9 ? 7 : 8;
  return layers.places.features.map(({geometry,properties:p}) => ({
    lon:geometry.coordinates[0], lat:geometry.coordinates[1], name:p.name,
    rank:p.scalerank, population:p.pop_max || 0
  })).filter(p => p.rank <= maxRank || (zoom >= 7 && p.population >= 300000))
    .sort((a,b) => a.rank-b.rank || b.population-a.population);
}

function trace(ctx, geometry, project) {
  const {type,coordinates} = geometry;
  const lines = type === 'LineString' ? [coordinates] : coordinates;
  for (const line of lines) {
    if (!line.length) continue;
    ctx.moveTo(...project(line[0][1],line[0][0]));
    for (let i=1; i<line.length; i++) ctx.lineTo(...project(line[i][1],line[i][0]));
    if (type === 'Polygon') ctx.closePath();
  }
}

export function drawEarth(ctx, earth, project, zoom, drawRaster) {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  drawRaster(earth.image,earth.bounds);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const layer = (name, stroke, width, fill, show=()=>true) => {
    ctx.beginPath();
    for (const f of earth.layers[name].features) {
      if (show(f.properties)) trace(ctx,f.geometry,project);
    }
    if (fill) { ctx.fillStyle = fill; ctx.fill('evenodd'); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
  };
  layer('urban',null,0,'rgba(216,163,125,.24)');
  const rivers = p => p.scalerank <= (zoom < 7 ? 6 : zoom < 8 ? 9 : zoom < 9 ? 10 : zoom < 10 ? 11 : 12);
  layer('rivers','#709ebbc4',.9,null,rivers);
  layer('rivers_na','#709ebb9e',.75,null,rivers);
  layer('lakes','#54869f',.85,'#aecfdd');
  layer('coastline','#4e788cb0',1.05);
  ctx.setLineDash([6,5]);
  layer('states','#59636caa',1.25);
  ctx.setLineDash([]);
  const rank = zoom < 7 ? 3 : zoom < 8 ? 5 : zoom < 9 ? 6 : zoom < 10 ? 7 : 8;
  const major = p => p.type === 'Major Highway' || p.type === 'Beltway';
  layer('roads','#967d6666',.65,null,p=>!major(p) && p.scalerank<=rank);
  layer('roads','#fff6e1b8',1.9,null,p=>major(p) && p.scalerank<=rank);
  layer('roads','#ae795988',.85,null,p=>major(p) && p.scalerank<=rank);
  ctx.restore();
}
