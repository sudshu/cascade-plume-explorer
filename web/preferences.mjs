import {scaleError} from './science.mjs';

/** Private browsing and disabled storage must still support the controls. */
export function preference(key, fallback) {
  try { return localStorage.getItem('plume.'+key) ?? fallback; }
  catch { return fallback; }
}

export function remember(key, value) {
  try { localStorage.setItem('plume.'+key,String(value)); }
  catch { /* Keep this session's selection in memory. */ }
}

export function scalePreference(type) {
  const defaults = {limits:'auto',spacing:'log'};
  try {
    const {limits,spacing,min,max} = JSON.parse(preference('scale.'+type,'{}'));
    if (!['auto','custom'].includes(limits) || !['log','linear'].includes(spacing)) return defaults;
    if (!scaleError({min,max,spacing})) return {limits,spacing,min,max};
    if (limits==='auto') return {limits,spacing};
  } catch { /* Ignore damaged storage. */ }
  return defaults;
}

export function saveScale(type,settings) {
  remember('scale.'+type,JSON.stringify(settings));
}
