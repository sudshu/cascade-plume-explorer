/** Pure offline matching. Search strings never participate in a request. */
const words = text => text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

// Keep the sign separate so that e.g. 0°30′ S and -0°30′ agree.
const angle = String.raw`([+-]?)(\d{1,3}(?:\.\d+)?)(?:\s*°(?:\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:\.\d+)?)\s*(?:"|″|”|''))?)?`;
const pair = new RegExp('^'+angle+'(?:\\s*([NS]))?(?:\\s*,\\s*|\\s+)'+angle+'(?:\\s*([EW]))?$','i');

function degrees(sign,d,m,s,dir) {
  if (m!=null && (d.includes('.') || +m>=60 || +s>=60)) return NaN;
  const negative = dir==='S' || dir==='W';
  if (dir && sign && (sign==='-')!==negative) return NaN;
  return (negative || sign==='-' ? -1 : 1)*(Number(d)+(m==null ? 0 : m/60+s/3600));
}

export function parseCoordinates(text) {
  const match=pair.exec(text.trim().toUpperCase().replaceAll('−','-'));
  if (!match) return null;
  const lat=degrees(...match.slice(1,6)), lon=degrees(...match.slice(6));
  if (!(Math.abs(lat)<=90 && Math.abs(lon)<=180)) return null;
  const name=Math.abs(lat).toFixed(4)+'° '+(lat<0?'S':'N')+', '+Math.abs(lon).toFixed(4)+'° '+(lon<0?'W':'E');
  return {lat,lon,name,kind:'Coordinates'};
}

const town = kind => kind==='Populated Place' || kind==='Civil';
export const placeZoom = kind => town(kind) ? 2.5 : 5.5;

/** Index word starts just once. Joining the tokens also matches names with
 * punctuation omitted, such as "Crypto.com", "Crypto com" and "Cryptocom".
 * Each bucket is in row order, best name match before suffixes and aliases. */
export class PlaceIndex {
  constructor(data) {
    this.data=data;
    this.buckets=new Map();
    const add=(i,text,alias)=>{
      const parts=words(text);
      for (let j=0; j<parts.length; ++j) {
        const key=parts.slice(j).join(''), first=key[0];
        if (!this.buckets.has(first)) this.buckets.set(first,[]);
        this.buckets.get(first).push({i,key,rank:alias ? 3 : j ? 2 : 1});
      }
    };
    data.name.forEach((name,i)=>{
      add(i,name,false);
      for (const alias of data.aliases[i] || []) add(i,alias,true);
    });
  }

  search(text,center) {
    const query=words(text).join('');
    const bucket=this.buckets.get(query[0]);
    if (!bucket) return [];
    const {name,kind,kinds,county,counties,lat,lon,counts}=this.data;
    const cos=Math.cos(center.lat*Math.PI/180);
    const best=[];
    let previous=-1;
    for (const {i,key,rank} of bucket) {
      if (i===previous || !key.startsWith(query)) continue;
      previous=i;
      const match=rank===1 && key===query ? 0 : rank;
      const priority=i<counts.curated ? 0 : town(kinds[kind[i]]) ? 1 : 2;
      const score=match*3+priority;
      const distance=(lat[i]-center.lat)**2+((lon[i]-center.lon)*cos)**2;
      // Insert only contenders for the eight visible slots, even for "s".
      let pos=best.length;
      while (pos) {
        const last=best[pos-1];
        const order=score-last.score || name[i].length-name[last.i].length || distance-last.distance;
        if (order>=0) break;
        --pos;
      }
      if (pos<8) {
        best.splice(pos,0,{i,score,distance});
        if (best.length>8) best.pop();
      }
    }
    return best.map(({i})=>({
      name:name[i],kind:kinds[kind[i]],county:counties[county[i]],lat:lat[i],lon:lon[i]
    }));
  }
}
