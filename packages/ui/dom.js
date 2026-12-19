/**
 * Safe DOM helpers, restrained micro-ripple feedback, and system/manual theme control.
 */

const STORAGE_THEME = 'rw_local_theme_v1';

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === undefined || val === null || val === false) continue;
    if (key === 'class') node.className = val;
    else if (key === 'text') node.textContent = String(val);
    else if (key === 'dataset' && typeof val === 'object') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2), val);
    } else if (val === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, val] of Object.entries(attrs || {})) {
    if (val === undefined || val === null || val === false) continue;
    node.setAttribute(key, String(val));
  }
  for (const child of children) {
    if (child) node.append(child);
  }
  return node;
}

/**
 * Restrained Micro-Ripple per `.docs/guide/ui-design-guide.md` §4.2:
 * - Only attached to Primary, Secondary buttons, and clickable session rows.
 * - Originates from actual pointer coordinates, clipped inside `overflow: hidden`.
 * - Respects `prefers-reduced-motion: reduce`.
 */
export function triggerRipple(hostEl, event) {
  if (!hostEl || hostEl.disabled) return;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return;
  }
  const rect = hostEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const size = Math.max(rect.width, rect.height) * 1.45;
  const hasCoords = event && typeof event.clientX === 'number' && (event.clientX !== 0 || event.clientY !== 0);
  const x = hasCoords ? event.clientX - rect.left - size / 2 : rect.width / 2 - size / 2;
  const y = hasCoords ? event.clientY - rect.top - size / 2 : rect.height / 2 - size / 2;

  const wave = document.createElement('span');
  wave.className = 'rw-ripple';
  wave.style.width = `${size}px`;
  wave.style.height = `${size}px`;
  wave.style.left = `${x}px`;
  wave.style.top = `${y}px`;
  hostEl.append(wave);
  wave.addEventListener('animationend', () => wave.remove(), { once: true });
}

export function bindGlobalRipple(root = document) {
  root.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const target = event.target?.closest?.('.btn-primary, .btn-secondary, .session-row');
    if (target && !target.disabled && !target.classList.contains('is-disabled')) {
      triggerRipple(target, event);
    }
  });
}

export function getThemePreference() {
  try {
    const val = localStorage.getItem(STORAGE_THEME);
    if (val === 'dark' || val === 'light' || val === 'system') return val;
  } catch {
    // Ignore storage issues.
  }
  return 'system';
}

export function setThemePreference(pref) {
  const safe = pref === 'dark' || pref === 'light' ? pref : 'system';
  try {
    localStorage.setItem(STORAGE_THEME, safe);
  } catch {
    // Ignore storage issues.
  }
  applyTheme(safe);
  return safe;
}

export function cycleThemePreference(current) {
  const order = ['system', 'dark', 'light'];
  const idx = order.indexOf(current);
  return setThemePreference(order[(idx + 1) % order.length]);
}

export function applyTheme(pref = getThemePreference()) {
  const root = document.documentElement;
  if (pref === 'dark' || pref === 'light') {
    root.dataset.theme = pref;
  } else {
    delete root.dataset.theme;
  }
}

export function getEffectiveTheme(pref = getThemePreference()) {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function loadStorageJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function saveStorageJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota issues.
  }
}
