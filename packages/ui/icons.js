/**
 * Refined monochrome UI icons and distinct Agent badges (DSH / Pi / Pi 2 / generic).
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

/**
 * Distinct Agent icon for sidebar rows, chat header, and new-session picker.
 * - DSH: crisp diamond-node emblem in brand teal family
 * - Pi: clean geometric Pi (π) emblem in muted violet-indigo
 * - Pi 2: geometric Pi emblem with crisp corner "2" indicator
 * - Other dynamic hosts: clean neutral hexagon-node emblem
 */
export function agentIcon(host, size = 18) {
  const key = String(host || 'dsh').toLowerCase();
  if (key === 'dsh') {
    return svgEl(
      'svg',
      {
        viewBox: '0 0 20 20',
        width: size,
        height: size,
        fill: 'none',
        class: 'rw-agent-icon agent-dsh',
        'aria-label': 'DSH',
      },
      svgEl('rect', { x: '1.5', y: '1.5', width: '17', height: '17', rx: '5', fill: 'currentColor', 'fill-opacity': '0.14', stroke: 'currentColor', 'stroke-opacity': '0.35', 'stroke-width': '1.1' }),
      svgEl('path', { d: 'M10 4.8L14.8 10L10 15.2L5.2 10L10 4.8Z', stroke: 'currentColor', 'stroke-width': '1.55', 'stroke-linejoin': 'round' }),
      svgEl('circle', { cx: '10', cy: '10', r: '1.7', fill: 'currentColor' })
    );
  }
  if (key === 'pi2') {
    return svgEl(
      'svg',
      {
        viewBox: '0 0 20 20',
        width: size,
        height: size,
        fill: 'none',
        class: 'rw-agent-icon agent-pi2',
        'aria-label': 'Pi 2',
      },
      svgEl('rect', { x: '1.5', y: '1.5', width: '17', height: '17', rx: '5', fill: 'currentColor', 'fill-opacity': '0.14', stroke: 'currentColor', 'stroke-opacity': '0.35', 'stroke-width': '1.1' }),
      svgEl('path', { d: 'M5.2 7.2H13.4M7.6 7.2V13.8M11.2 7.2V12.8C11.2 13.4 11.6 13.8 12.2 13.8', stroke: 'currentColor', 'stroke-width': '1.55', 'stroke-linecap': 'round' }),
      svgEl('path', { d: 'M13.5 11.5C13.5 10.9 14 10.5 14.6 10.5C15.2 10.5 15.7 10.9 15.7 11.4C15.7 12 15.1 12.4 14.4 13L13.5 13.8H15.8', stroke: 'currentColor', 'stroke-width': '1.25', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })
    );
  }
  if (key === 'pi') {
    return svgEl(
      'svg',
      {
        viewBox: '0 0 20 20',
        width: size,
        height: size,
        fill: 'none',
        class: 'rw-agent-icon agent-pi',
        'aria-label': 'Pi',
      },
      svgEl('rect', { x: '1.5', y: '1.5', width: '17', height: '17', rx: '5', fill: 'currentColor', 'fill-opacity': '0.14', stroke: 'currentColor', 'stroke-opacity': '0.35', 'stroke-width': '1.1' }),
      svgEl('path', { d: 'M5.5 7.2H14.5M8.2 7.2V13.8M12 7.2V12.8C12 13.5 12.4 13.9 13.1 13.9', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round' })
    );
  }
  // Generic dynamic agent host emblem
  return svgEl(
    'svg',
    {
      viewBox: '0 0 20 20',
      width: size,
      height: size,
      fill: 'none',
      class: 'rw-agent-icon agent-generic',
      'aria-label': String(host || 'Agent'),
    },
    svgEl('rect', { x: '1.5', y: '1.5', width: '17', height: '17', rx: '5', fill: 'currentColor', 'fill-opacity': '0.14', stroke: 'currentColor', 'stroke-opacity': '0.35', 'stroke-width': '1.1' }),
    svgEl('circle', { cx: '10', cy: '10', r: '3.6', stroke: 'currentColor', 'stroke-width': '1.55' }),
    svgEl('circle', { cx: '10', cy: '10', r: '1.3', fill: 'currentColor' })
  );
}

export function searchIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('circle', { cx: '9', cy: '9', r: '5.5' }),
    svgEl('path', { d: 'M13.4 13.4L17 17' })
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
    svgEl('path', { d: 'M10 15.5V4.8M5.2 9.4L10 4.5L14.8 9.4', 'stroke-width': '2' })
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
    svgEl('path', { d: 'M10 4.5V15.2M5.5 10.8L10 15.5L14.5 10.8' })
  );
}

export function backIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M12.5 5L7.5 10L12.5 15' })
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
