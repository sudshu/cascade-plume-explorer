/** Shared introduction and read-only tour. URL overrides apply to this visit only. */
import {preference, remember} from './preferences.mjs';

export function introSettings(search, saved) {
  const override = new URLSearchParams(search).get('intro');
  const checked = saved !== '0';
  return {checked, show: override === '1' || (override !== '0' && checked)};
}

// A target can list alternatives; the first visible one is used. Scenario is a
// button over the map on small screens and a docked panel on wide ones.
function stepList(staticSite, offline) {
  const imagery = "Switch to satellite imagery, terrain, or NASA's satellite picture of that day to look for real smoke. ";
  return [
    ['#map', 'The map',
      'Click anywhere to place a source and run the tracer. Drag the marker to preview nearby spots.'],
    [['#setup', '#sidebar'], 'Scenario',
      'Choose smoke or methane for one source. LA basin CO adds the contributions from many sources. '+
      (staticSite ? 'Choose one of three CO cases.' : 'Choose a past event or the latest forecast.')],
    ['#tool', 'Source or pin',
      'Set source moves the release point. Pin point charts one location: when the plume arrives, how high it peaks and how long it stays above a threshold.'],
    [['#placeInput','#searchBtn'], 'Search places',
      'Type a town, canyon, peak, venue or facility, or paste coordinates. Then set it as the source or pin it. The place list ships with the app, so search works offline.'],
    ['#basemap', 'Background map',
      (offline ? '' : imagery) + 'Natural Earth and terrain work offline. The wind button draws 10 m wind arrows, and Plume turns the plume off to show only the map.'],
    ['footer .controls', 'Playback',
      'Play the plume, step hour by hour, or drag the timeline. Motion smooths playback between model hours; Off shows model output only.'],
    ['#compareBtn', 'Compare with WRF-Chem',
      'See the emulator beside the full physics simulation on three held-out test days, with a slider and agreement scores.'],
    ['#citiesBtn', 'Communities',
      'Rank nearby cities by when the plume arrives and how high it peaks.'],
    staticSite
      ? ['#dataBtn', 'Weather and offline use',
        "Save the app and a run's weather so it works without internet, for example in the field."]
      : ['#dataBtn', 'Weather data',
        'See which weather hours are stored on this computer.'],
    ['#aboutBtn', 'Details and help',
      'About explains how the model works, its test scores and where to use caution. Press Tour to see this again.']
  ];
}

export const tourTargets = () => stepList().flatMap(([targets]) => [targets].flat());

export function tourSteps({staticSite=false, offline=false, visible=()=>true, beforeHelp}={}) {
  const steps=stepList(staticSite,offline);
  if (beforeHelp && !staticSite) steps.splice(-1,0,beforeHelp);
  return steps
    .map(([targets,title,text]) => ({target:[targets].flat().find(visible),title,text}))
    .filter(step => step.target);
}

// Use the space below or above the control first. Large targets like the map
// can also use the sidebar. On phones, lift the sheet clear of playback.
export function calloutPosition(rect, card, viewport, sheet) {
  const gap = 16, margin = 12;
  const maxX = viewport.width - card.width, maxY = viewport.height - card.height;
  const above = rect.top - gap - card.height, below = rect.bottom + gap;
  if (sheet) {
    const lift = rect.top > viewport.height / 2 && rect.bottom + gap > maxY;
    return {left:0, top:lift ? Math.max(0,above) : maxY};
  }
  const left = Math.max(margin, Math.min(maxX-margin, (rect.left+rect.right-card.width)/2));
  const top = Math.max(margin, Math.min(maxY-margin, (rect.top+rect.bottom-card.height)/2));
  if (below <= maxY-margin) return {left,top:below};
  if (above >= margin) return {left,top:above};
  if (rect.left-gap-card.width >= margin) return {left:rect.left-gap-card.width,top};
  if (rect.right+gap <= maxX-margin) return {left:rect.right+gap,top};
  return {left,top:rect.top > viewport.height/2 ? margin : maxY-margin};
}

const dialogs = `
<dialog id="welcome" aria-labelledby="welcomeTitle" aria-describedby="welcomeLead">
  <div id="welcomeHead">
    <h2 id="welcomeTitle">Cascade Plume Explorer</h2>
    <button id="closeWelcome" class="square" aria-label="Close" autofocus><i data-icon="x"></i></button>
  </div>
  <div class="welcomeBody">
    <p id="welcomeLead">Follow smoke or methane from one source, or see how emissions across the LA basin add CO over two to three days.</p>
    <ol role="list">
      <li><strong>Pick a place and time.</strong> Click the map to place a source. Choose a past date or the latest weather forecast.</li>
      <li><strong>Watch it spread.</strong> CascadeNet, a neural network trained on 3 km simulations from WRF-Chem, a physics-based atmospheric model, maps the plume hour by hour using NOAA's HRRR weather.</li>
      <li><strong>Check it against physics.</strong> Compare shows the emulator beside the full WRF-Chem simulation on three test days.</li>
    </ol>
    <p class="subtle">Research prototype, not an official forecast or air quality index. Smoke is released at ground level with no plume rise or chemistry, so values near a fire are upper limits. Tested for sources in the Los Angeles basin.</p>
    <p class="authorCredit">Created by <strong>Sudhanshu Pandey</strong>, Jet Propulsion Laboratory, California Institute of Technology. Contact: <a href="mailto:sudhanshu.pandey@jpl.nasa.gov">sudhanshu.pandey@jpl.nasa.gov</a></p>
    <div class="welcomeActions">
      <label><input id="showIntro" type="checkbox" checked>Show at start</label>
      <button id="takeTour" class="primary">Take the tour<i data-icon="run"></i></button>
      <button id="explore" class="secondary">Start exploring</button>
    </div>
  </div>
</dialog>
<dialog id="tour" aria-labelledby="tourTitle" aria-describedby="tourText">
  <div id="tourRing" aria-hidden="true"></div>
  <div id="tourCard">
    <div aria-live="polite" aria-atomic="true">
      <p id="tourCount"></p>
      <h2 id="tourTitle"></h2>
      <p id="tourText"></p>
    </div>
    <div class="tourActions">
      <button id="skipTour">Skip tour</button>
      <button id="tourBack" class="secondary">Back</button>
      <button id="tourNext" class="primary" autofocus>Next</button>
    </div>
  </div>
</dialog>`;

function visible(selector) {
  const el = document.querySelector(selector);
  if (!el || !el.getClientRects().length) return false;
  // A settings drawer left open on a phone covers the workspace.
  if (document.querySelector('#sidebar.open') && el.closest('main')) return false;
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  return style.visibility === 'visible' && style.opacity !== '0' && rect.width > 0 && rect.height > 0 &&
    rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
}

function dialogKeys(event) {
  // Escape belongs to the native dialog, not the app's sidebar shortcut.
  if (event.key === 'Escape') event.stopPropagation();
  if (event.key !== 'Tab') return;
  const controls = event.currentTarget.querySelectorAll('button:enabled,input:enabled');
  const first = controls[0], last = controls[controls.length-1];
  if (document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function installTour({staticSite=false,beforeHelp}={}) {
  document.body.insertAdjacentHTML('beforeend',dialogs);
  const welcome = document.getElementById('welcome'), tour = document.getElementById('tour');
  const checkbox = welcome.querySelector('#showIntro');
  const card = tour.querySelector('#tourCard'), ring = tour.querySelector('#tourRing');
  const back = tour.querySelector('#tourBack'), next = tour.querySelector('#tourNext');
  let target, index;

  welcome.querySelector('#welcomeHead').prepend(document.querySelector('.brand svg').cloneNode(true));
  const intro = introSettings(location.search, preference('intro','1'));
  checkbox.checked = intro.checked;
  checkbox.onchange = () => remember('intro',checkbox.checked ? '1' : '0');
  function openWelcome() {
    welcome.showModal();
    welcome.scrollTop = 0;
  }
  document.getElementById('tourBtn').onclick = openWelcome;
  welcome.querySelector('#closeWelcome').onclick = welcome.querySelector('#explore').onclick = () => welcome.close();
  welcome.addEventListener('keydown',dialogKeys);
  tour.addEventListener('keydown',dialogKeys);

  function position() {
    const rect = document.querySelector(target).getBoundingClientRect();
    const width = tour.clientWidth, height = tour.clientHeight;
    const left = Math.max(0,rect.left-5), top = Math.max(0,rect.top-5);
    Object.assign(ring.style, {
      left:left+'px', top:top+'px',
      width:Math.min(width-left,rect.right+5-left)+'px',
      height:Math.min(height-top,rect.bottom+5-top)+'px'
    });
    const pos = calloutPosition(rect,card.getBoundingClientRect(),{width,height},card.offsetWidth === width);
    card.style.left = pos.left+'px';
    card.style.top = pos.top+'px';
  }

  function setText(selector, text) {
    const el = tour.querySelector(selector);
    // Resizing the window shouldn't repeat announcements in the live region.
    if (el.textContent !== text) el.textContent = text;
  }

  function showStep(direction=0) {
    const basemap = document.getElementById('basemap');
    const offline = basemap?.querySelector('[value="terrain"]') && !basemap.querySelector('[value="nasa"]');
    const steps = tourSteps({staticSite,offline,visible,beforeHelp});
    if (!steps.length) return tour.close();
    const same = steps.findIndex(step => step.target === target);
    index = same < 0 ? Math.min(index,steps.length-1) : Math.max(0,same+direction);
    if (index === steps.length) return tour.close();

    const step = steps[index];
    if (target !== step.target) card.scrollTop = 0;
    target = step.target;
    setText('#tourCount',(index+1)+' of '+steps.length);
    setText('#tourTitle',step.title);
    setText('#tourText',step.text);
    card.classList.toggle('mapStep',target === '#map');
    if (!index && document.activeElement === back) next.focus({preventScroll:true});
    back.disabled = !index;
    setText('#tourNext',index === steps.length-1 ? 'Done' : 'Next');
    if (!tour.open) tour.showModal();
    position();
  }

  // Weather loading can resize a control even when the viewport stays still.
  const refresh = () => { if (tour.open) showStep(); };
  const observer = new ResizeObserver(refresh);
  function start() {
    if (welcome.open) welcome.close();
    target = null;
    index = 0;
    showStep();
    if (!tour.open) return;
    for (const selector of [...tourTargets(),...(beforeHelp ? [beforeHelp[0]] : [])]) {
      const el = document.querySelector(selector);
      if (el) observer.observe(el);
    }
  }
  welcome.querySelector('#takeTour').onclick = start;
  tour.onclose = () => observer.disconnect();
  window.addEventListener('resize',refresh);
  window.addEventListener('orientationchange',refresh);
  tour.querySelector('#skipTour').onclick = () => tour.close();
  back.onclick = () => showStep(-1);
  next.onclick = () => showStep(1);
  tour.addEventListener('keydown',event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      (event.key === 'ArrowLeft' ? back : next).click();
    }
  });
  if (intro.show) openWelcome();
  return start;
}
