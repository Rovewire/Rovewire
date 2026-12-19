/**
 * Safe DOM helpers, restrained micro-ripple feedback, and system/manual theme control.
 */

// Animate the arriving surface only. No layout interpolation or timeouts.
export function reveal(node, from, quick = false, opacity = 0.55) {
  if (!node?.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const timing = getComputedStyle(node);
  const duration = parseFloat(timing.getPropertyValue(quick ? '--dur-tier1-in' : '--dur-tier2'));
  const easing = timing.getPropertyValue(quick ? '--ease-tier1' : '--ease-tier2').trim();
  node.getAnimations().find(a => a.id === 'rw-reveal')?.cancel();
  return node.animate([{ transform: from, opacity },
    { transform: timing.transform, opacity: 1 }], { id: 'rw-reveal', duration, easing });
}

// Keep the trigger in place when rendering a new list, even if the detail
// below it changes the scroll range. The callback updates state synchronously.
export function toggleDisclosure(button, scroller, update) {
  const selector = 'button[aria-expanded]';
  const index = [...scroller.querySelectorAll(selector)].indexOf(button);
  const top = button.getBoundingClientRect().top;
  const focused = document.activeElement === button;
  update();
  const current = scroller.querySelectorAll(selector)[index];
  if (!current) return;
  scroller.scrollTop += current.getBoundingClientRect().top - top;
  if (focused) current.focus({ preventScroll: true });
  const opening = current.getAttribute('aria-expanded') === 'true';
  const icon = current.querySelector('.rw-chevron');
  if (icon) reveal(icon, opening ? 'rotate(0deg)' : 'rotate(90deg)', true);
  if (opening) {
    reveal(current.nextElementSibling, 'translateY(-4px)', true);
  } else {
    reveal(current.closest('.dir-group, .process-layer, .file-changes-card')?.nextElementSibling,
      'translateY(5px)', true, 1);
  }
}

// Popovers are replaced along with their triggers. Keep the outgoing panel
// inert for the exit animation and release it even on interruption.
export function retirePanel(panel, host) {
  if (!panel || !panel.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const rect = panel.getBoundingClientRect();
  if (!rect.width) return;
  const css = getComputedStyle(panel);
  const duration = parseFloat(css.getPropertyValue('--dur-tier1-out'));
  const easing = css.getPropertyValue('--ease-tier1').trim();
  panel.inert = true;
  panel.removeAttribute('id');
  panel.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
  panel.setAttribute('aria-hidden', 'true');
  Object.assign(panel.style, {
    position: 'fixed', inset: 'auto', top: rect.top + 'px', left: rect.left + 'px',
    width: rect.width + 'px', height: rect.height + 'px', margin: '0', pointerEvents: 'none',
  });
  host.append(panel);
  const exit = panel.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(4px)' }], { duration, easing });
  exit.finished.then(() => panel.remove(), () => panel.remove());
}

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
 * Restrained Micro-Ripple interaction:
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

  const hasCoords = event && typeof event.clientX === 'number' && (event.clientX !== 0 || event.clientY !== 0);
  const x = hasCoords ? event.clientX - rect.left : rect.width / 2;
  const y = hasCoords ? event.clientY - rect.top : rect.height / 2;
  const size = 2 * Math.hypot(Math.max(x, rect.width - x), Math.max(y, rect.height - y));

  const wave = document.createElement('span');
  wave.className = 'rw-ripple';
  wave.style.width = `${size}px`;
  wave.style.height = `${size}px`;
  wave.style.left = `${x - size / 2}px`;
  wave.style.top = `${y - size / 2}px`;
  hostEl.append(wave);
  wave.addEventListener('animationcancel', () => wave.remove(), { once: true });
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
