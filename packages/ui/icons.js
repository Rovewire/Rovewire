/**
 * Refined monochrome UI icons and distinct Agent badges.
 */
import { svgEl } from './dom.js';

// The compact view box removes the app-icon margin from the brand mark.
export function rovewireMark(width = 28) {
  return svgEl('svg', {
    viewBox: '24 50 208 157',
    width,
    height: Math.round(width * 157 / 208),
    fill: 'currentColor',
    'aria-hidden': 'true',
  }, svgEl('path', {
    d: 'M24 50C76 56 110 82 134 118C158 92 189 76 232 72C215 123 181 159 137 173L101 207L108 168C66 150 39 111 24 50Z',
  }));
}

function icon(viewBox, size, className, ...paths) {
  return svgEl(
    'svg',
    {
      viewBox,
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.7',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      class: className ? `rw-icon ${className}` : 'rw-icon',
      'aria-hidden': 'true',
    },
    ...paths
  );
}

// All host badges share a 20-unit view box. Unknown adapters get a text
// monogram without loading or interpreting markup from the host.
const agentMarks = new Map([
  ['dsh', { tone: 'deepseek', path: 'M6 4.5h3.4a5.5 5.5 0 0 1 0 11H6Z' }],
  ['codex', { tone: 'codex', path: 'M14.1 6a5.5 5.5 0 1 0 0 8' }],
  ['claude-code', { tone: 'claude', path: 'M10 3.8v12.4M3.8 10h12.4M5.6 5.6l8.8 8.8M5.6 14.4l8.8-8.8' }],
  ['pi', { tone: 'pi', path: 'M4.3 7Q5 5.7 6.9 5.7H16M8 6Q8 12 6.2 15M13 6v6.8q0 2.4 2.2 2.1' }],
]);

export function agentMark(label) {
  const words = String(label || '').normalize().match(/\p{L}[\p{L}\p{M}]*|\p{N}+/gu) || [];
  const initials = words.slice(0, 2).map(word => [...word.toUpperCase()][0]).join('');
  // Use the full label for the tint so similarly named hosts can share initials.
  let hash = 0;
  for (const char of words.join(' ').toLowerCase()) {
    hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  }
  return { initials, hue: (hash + 151) % 360 };
}

export function agentKind(label) {
  // Numbered installations keep distinct initials and tints in compact rows.
  const family = String(label || '').trim().toLowerCase().replace(/[ _]+/g, '-');
  if (family === 'claude') return 'claude-code';
  if (family === 'deepseek' || family === 'deepseek-harness') return 'dsh';
  return agentMarks.has(family) ? family : null;
}

export function agentIcon(label, size = 18, { announce = false } = {}) {
  const mark = agentMarks.get(agentKind(label));
  const { initials, hue } = agentMark(label);
  const badge = svgEl('svg', {
    viewBox: '0 0 20 20', width: size, height: size, fill: 'currentColor',
    class: !mark && initials ? 'rw-agent-icon has-initials' : 'rw-agent-icon',
    'data-agent': mark?.tone,
    ...(announce ? { role: 'img', 'aria-label': String(label || 'Agent') } : { 'aria-hidden': 'true' }),
  }, svgEl('title', {}, String(label || 'Agent')));
  if (mark) {
    badge.append(svgEl('path', { d: mark.path, fill: 'none', stroke: 'currentColor',
      'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  } else if (initials) {
    const pair = [...initials].length === 2;
    badge.style.setProperty('--host-hue', String(hue));
    badge.append(svgEl('text', {
      x: '10', y: '10.25', 'text-anchor': 'middle', 'dominant-baseline': 'central',
      'font-size': pair ? 10.5 : 12, 'font-weight': '700',
      ...(pair ? { textLength: '14.5', lengthAdjust: 'spacingAndGlyphs' } : {}),
    }, initials));
  } else {
    badge.append(svgEl('circle', { cx: '10', cy: '10', r: '3.5' }));
  }
  return badge;
}

export function moreIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    ...[4, 10, 16].map(cx => svgEl('circle', { cx, cy: 10, r: 1.35, fill: 'currentColor', stroke: 'none' }))
  );
}

export function conversationIcon(size = 17) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M6 3.5h8a3.5 3.5 0 0 1 3.5 3.5v4a3.5 3.5 0 0 1-3.5 3.5H9L4.5 17v-2.84A3.5 3.5 0 0 1 2.5 11V7A3.5 3.5 0 0 1 6 3.5Z' })
  );
}

export function settingsIcon(size = 18) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M3 5h3m4 0h7M3 10h8m4 0h2M3 15h2m4 0h8' }),
    ...[[8, 5], [13, 10], [7, 15]].map(([cx, cy]) => svgEl('circle', { cx, cy, r: 1.9 }))
  );
}

export function searchIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('circle', { cx: '9', cy: '9', r: '5.5' }),
    svgEl('path', { d: 'M13.4 13.4L17 17' })
  );
}

export function historyIcon(size = 17) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M2.8 8a7.2 7.2 0 1 1 .6 5M2.8 3.8V8H7M10 6.2V10l2.7 1.6' })
  );
}

export function plusIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 4.5V15.5M4.5 10H15.5' })
  );
}

export function refreshIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M15.8 9.2A5.8 5.8 0 1 1 14 5.2' }),
    svgEl('path', { d: 'M14.2 2.8V5.6H11.4' })
  );
}

export function folderIcon(size = 14) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M2.8 5.6A1.6 1.6 0 0 1 4.4 4H8L9.6 5.8H15.6A1.6 1.6 0 0 1 17.2 7.4V14.4A1.6 1.6 0 0 1 15.6 16H4.4A1.6 1.6 0 0 1 2.8 14.4V5.6Z' })
  );
}

export function filterIcon(size = 14) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M3.5 5H16.5M6 10H14M8.5 15H11.5' })
  );
}

export function chevronIcon(size = 13, className = '') {
  return icon('0 0 20 20', size, `rw-chevron ${className}`,
    svgEl('path', { d: 'M7.2 5.5L12.2 10L7.2 14.5' })
  );
}

export function sendIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 17V3M3.7 9.3L10 3L16.3 9.3', 'stroke-width': '1.75' })
  );
}

export function stopIcon(size = 14) {
  return svgEl(
    'svg',
    { viewBox: '0 0 20 20', width: size, height: size, fill: 'currentColor', class: 'rw-icon', 'aria-hidden': 'true' },
    svgEl('rect', { x: '5', y: '5', width: '10', height: '10', rx: '2.2' })
  );
}

export function terminalIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M4.5 6.5L8.5 10L4.5 13.5M10.5 13.5H15.5' })
  );
}

export function sparkIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 3.2L11.6 8.4L16.8 10L11.6 11.6L10 16.8L8.4 11.6L3.2 10L8.4 8.4L10 3.2Z' })
  );
}

export function copyIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '7', y: '7', width: '9.5', height: '9.5', rx: '1.8' }),
    svgEl('path', { d: 'M13 7V4.8A1.8 1.8 0 0 0 11.2 3H4.8A1.8 1.8 0 0 0 3 4.8V11.2A1.8 1.8 0 0 0 4.8 13H7' })
  );
}

export function checkIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M4.5 10.4L8.2 14L15.6 6.2', 'stroke-width': '2' })
  );
}

export function closeIcon(size = 14) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5' })
  );
}

export function arrowDownIcon(size = 14) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 3V17M3.7 10.7L10 17L16.3 10.7', 'stroke-width': '1.75' })
  );
}

export function backIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M12.5 5L7.5 10L12.5 15' })
  );
}

export function sidePanelIcon(size = 20) {
  // Match the refresh icon's painted bounds and stroke, including its arrow.
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '4.2', y: '2.8', width: '11.6', height: '12.4', rx: '2' }),
    svgEl('path', { d: 'M11.4 3.2v11.6' })
  );
}

export function pulseIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M2.5 10H6L8 4.8L11.8 15.2L14 10H17.5' })
  );
}

export function modelIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '4.5', y: '4.5', width: '11', height: '11', rx: '2.5' }),
    svgEl('path', { d: 'M8 2V4.5M12 2V4.5M8 15.5V18M12 15.5V18M2 8H4.5M2 12H4.5M15.5 8H18M15.5 12H18' })
  );
}

export function shieldIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 2.6L16 5.1V9.6C16 13.4 13.5 16.3 10 17.6C6.5 16.3 4 13.4 4 9.6V5.1L10 2.6Z' })
  );
}

export function diffIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M6 4.5H12L15.5 8V15.5H6V4.5Z' }),
    svgEl('path', { d: 'M9 10.5H12.5M10.75 8.75V12.25M9 13.5H12.5' })
  );
}

export function alertIcon(size = 13) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 3.2L17 15.8H3L10 3.2Z' }),
    svgEl('path', { d: 'M10 8.2V11.6M10 13.9H10.01' })
  );
}

export function themeIcon(pref, size = 14) {
  if (pref === 'dark') {
    return icon('0 0 20 20', size, '',
      svgEl('path', { d: 'M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2A6.5 6.5 0 1 0 15.8 12.6Z' })
    );
  }
  if (pref === 'light') {
    return icon('0 0 20 20', size, '',
      svgEl('circle', { cx: '10', cy: '10', r: '3.6' }),
      svgEl('path', { d: 'M10 2.5V4.2M10 15.8V17.5M2.5 10H4.2M15.8 10H17.5M4.7 4.7L5.9 5.9M14.1 14.1L15.3 15.3M15.3 4.7L14.1 5.9M5.9 14.1L4.7 15.3' })
    );
  }
  // system
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '2.8', y: '3.8', width: '14.4', height: '10', rx: '1.8' }),
    svgEl('path', { d: 'M7 16.5H13M10 13.8V16.5' })
  );
}

export function fileTypeIcon(kind = 'generic', size = 13) {
  if (kind === 'image') return icon('0 0 20 20', size, 'rw-file-icon',
    svgEl('rect', { x: '2.5', y: '3', width: '15', height: '14', rx: '2.5' }),
    svgEl('circle', { cx: '7', cy: '7.5', r: '1.35' }),
    svgEl('path', { d: 'M3 14.5L6.7 11l2.4 2.3 4.1-4 4.2 4.1' })
  );
  if (kind === 'video') return icon('0 0 20 20', size, 'rw-file-icon',
    svgEl('rect', { x: '2', y: '3.5', width: '16', height: '13', rx: '3' }),
    svgEl('path', { d: 'M8.3 7.2l4.4 2.8-4.4 2.8Z' })
  );
  if (kind === 'audio') return icon('0 0 20 20', size, 'rw-file-icon',
    svgEl('path', { d: 'M3 8v4m3-8v12m4-10v8m4-11v14m3-9v4' })
  );
  return icon('0 0 20 20', size, `rw-file-icon file-kind-${kind}`,
    svgEl('path', { d: 'M5 3.2H11.6L15.2 6.8V16.8H5V3.2Z' }),
    svgEl('path', { d: 'M11.4 3.4V7H15' })
  );
}

export function lockIcon(size = 12) {
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '4.5', y: '9', width: '11', height: '7.5', rx: '1.8' }),
    svgEl('path', { d: 'M7 9V6.8A3 3 0 0 1 13 6.8V9' })
  );
}
