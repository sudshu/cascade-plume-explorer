// Keep this entry independent of the module graph it has to diagnose.
const $=id=>document.getElementById(id);
const slow=setTimeout(()=>{$('loadSlow').hidden=false;},20000);
try {
  await import('./app.mjs');
} catch (error) {
  console.error(error);
  $('map').setAttribute('aria-busy','false');
  $('loading').className='startup failed';
  $('loading').hidden=false;
  $('loadTitle').textContent='Could not start Cascade Plume Explorer';
  $('loadReason').textContent='Check access to the app files on '+location.host+'.';
  $('loadMeter').hidden=$('loadSlow').hidden=true;
  $('loadReason').hidden=$('loadActions').hidden=false;
  $('loadRetry').onclick=()=>location.reload();
} finally {
  clearTimeout(slow);
}
