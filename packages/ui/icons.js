/**
 * Refined monochrome UI icons and distinct Agent badges.
 */
import { el, svgEl } from './dom.js';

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
      'stroke-width': size <= 15 ? '1.8' : '1.6',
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
  ['antigravity', { tone: 'antigravity', path: 'M3.8 15Q5.8 14.4 8.6 6.2C9.2 4.4 10.8 4.4 11.4 6.2Q14.2 14.4 16.2 15' }],
  ['claude-code', { tone: 'claude', path: 'M10 3.8v12.4M3.8 10h12.4M5.6 5.6l8.8 8.8M5.6 14.4l8.8-8.8' }],
  ['pi', { tone: 'pi', path: 'M4.3 7Q5 5.7 6.9 5.7H16M8 6Q8 12 6.2 15M13 6v6.8q0 2.4 2.2 2.1' }],
]);

// Simple Icons (CC0), 24-unit silhouettes for session avatars. Keep the
// lighter line marks in compact controls alongside a written Agent name.
const avatarPaths = new Map([
  ['codex', 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'],
  ['deepseek', 'M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45'],
  ['claude', 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'],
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
  // A display variant is not itself a host family or a model provider.
  const family = String(label || '').trim().toLowerCase().replace(/[ _]+/g, '-');
  if (family === 'claude') return 'claude-code';
  if (family === 'deepseek' || family === 'deepseek-harness') return 'dsh';
  return agentMarks.has(family) ? family : null;
}

// Exact labels emitted for additional local installations. Do not infer
// identity from arbitrary trailing digits in a host or model name.
const installationMarks = new Map([['Pi 2', { family: 'pi', number: '2' }]]);

export function agentIcon(label, size = 18, { announce = false, avatar = false } = {}) {
  const installation = installationMarks.get(label);
  const mark = agentMarks.get(installation?.family || agentKind(label));
  const silhouette = avatar && avatarPaths.get(mark?.tone);
  const { initials, hue } = mark || agentMark(label);
  const badge = svgEl('svg', {
    viewBox: silhouette ? '-4 -4 32 32' : '0 0 20 20', width: size, height: size, fill: 'currentColor',
    class: !mark && initials ? 'rw-agent-icon has-initials' : 'rw-agent-icon',
    'data-agent': mark?.tone,
    ...(announce ? { role: 'img', 'aria-label': String(label || 'Agent') } : { 'aria-hidden': 'true' }),
  }, svgEl('title', {}, String(label || 'Agent')));
  if (silhouette) {
    badge.append(svgEl('path', { d: silhouette }));
  } else if (mark) {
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
  // Icon-only controls need a visible distinction as well as the full name.
  if (installation && announce) {
    return el('span', { class: 'rw-agent-instance' }, badge,
      el('span', { class: 'rw-agent-number', 'aria-hidden': 'true', text: installation.number }));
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

export function keyboardIcon(size = 18) {
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: 2, y: 4, width: 16, height: 12, rx: 2.5 }),
    svgEl('path', { d: 'M5.5 8h.1m2.9 0h.1m2.8 0h.1m2.9 0h.1M7 12h6' })
  );
}

export function connectionsIcon(size = 18) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M6.5 10h.7c3.7 0 1.9-5 5.6-5h.7M7.2 10c3.7 0 1.9 5 5.6 5h.7' }),
    ...[[4.3, 10], [15.7, 5], [15.7, 15]].map(([cx, cy]) => svgEl('circle', { cx, cy, r: 2.2 }))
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
    svgEl('path', { d: 'M16.5 10.2a6.5 6.5 0 1 1-1.6-4.5l.6.7M15.5 2.9v3.5H12' })
  );
}

export function wrapTextIcon(size = 17) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M3 4.5h14M3 9.5h11.3a2.8 2.8 0 0 1 0 5.6h-3.8m2.1-2.1-2.1 2.1 2.1 2.1M3 15.1h3.8' })
  );
}

export function attachmentIcon(size = 18) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M15.7 9.4 9.5 15.6a4.15 4.15 0 0 1-5.9-5.9L10 3.3a2.9 2.9 0 0 1 4.1 4.1L7.8 13.7a1.55 1.55 0 0 1-2.2-2.2l5.6-5.6', transform: 'translate(.7 .25)' })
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
    svgEl('path', { d: 'M3.3 5.7L8 10l-4.7 4.3M10.4 14.3h6.3' })
  );
}

export function toolIcon(kind, size = 16) {
  if (kind === 'read') return fileTypeIcon('file', size);
  if (kind === 'edit') return diffIcon(size);
  if (kind === 'search') return searchIcon(size);
  return terminalIcon(size);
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

export function subagentIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('circle', { cx: 10, cy: 4.5, r: 2.3 }),
    svgEl('path', { d: 'M10 6.8V10M4.5 13v-1.4A1.6 1.6 0 0 1 6.1 10h7.8a1.6 1.6 0 0 1 1.6 1.6V13' }),
    svgEl('circle', { cx: 4.5, cy: 15.3, r: 2.3 }),
    svgEl('circle', { cx: 15.5, cy: 15.3, r: 2.3 })
  );
}

// Keep the task marker on the same optical centre as the file and tool icons.
export function taskIcon(state, size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('circle', { cx: 10, cy: 10, r: 7.1 }),
    state === 'completed' && svgEl('path', { d: 'M6.6 10l2.3 2.3 4.6-4.7', 'stroke-width': 1.8 }),
    state === 'in_progress' && svgEl('circle', { cx: 10, cy: 10, r: 3.6, stroke: 'none', fill: 'currentColor' })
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

export function downloadIcon(size = 18) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M10 2.6v10m-4-4 4 4 4-4M3 13.5V15a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1.5' })
  );
}

export function backIcon(size = 16) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M12.5 5L7.5 10L12.5 15' })
  );
}

export function draftIcon(size = 16) {
  return icon('0 0 20 20', size, '', svgEl('path', {
    d: 'm3.4 13.1 9.9-9.9a2.45 2.45 0 0 1 3.5 3.5l-9.9 9.9-4.4.9.9-4.4Zm8.2-8.2 3.5 3.5',
  }));
}

export function summaryIcon(size = 20) {
  return icon('0 0 20 20', size, 'rw-summary-icon',
    svgEl('circle', { cx: 4.5, cy: 5.6, r: 2.35 }),
    svgEl('circle', { cx: 4.5, cy: 14.4, r: 2.35 }),
    svgEl('path', { d: 'M10.2 5.6h7.6m-7.6 8.8h7.6' })
  );
}

export function filesIcon(size = 20) {
  return icon('0 0 20 20', size, 'rw-files-icon',
    svgEl('path', { d: 'M1.8 8.1A2.1 2.1 0 0 1 3.9 6h3l1.8 1.7h4.2a2 2 0 0 1 2 2v5.2a2.1 2.1 0 0 1-2.1 2.1H3.9a2.1 2.1 0 0 1-2.1-2.1Z' }),
    svgEl('path', { d: 'M5.3 3.6a2 2 0 0 1 1.6-.8h3.2l1.7 1.5H16a2.2 2.2 0 0 1 2.2 2.2v5.2a2 2 0 0 1-1 1.8' })
  );
}

export function expandPanelIcon(expanded, size = 18) {
  return icon('0 0 20 20', size, '', svgEl('path', {
    d: expanded ? 'M3 8h5V3m9 9h-5v5' : 'M12 3h5v5M8 17H3v-5',
  }));
}

export function sidePanelIcon(size = 20) {
  return icon('0 0 20 20', size, '',
    svgEl('rect', { x: '2.7', y: '3.5', width: '14.6', height: '13', rx: '2.6' }),
    svgEl('path', { d: 'M11.9 3.9v12.2' })
  );
}

export function pulseIcon(size = 15) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M2.5 10H6L8 4.8L11.8 15.2L14 10H17.5' })
  );
}

export function modeIcon(size = 17) {
  return icon('0 0 20 20', size, '',
    svgEl('path', { d: 'M4 4.8v6.4A3.8 3.8 0 0 0 7.8 15h8M12.7 11.7 16 15l-3.3 3.3M4 9.5 8.6 5H16M12.7 1.7 16 5l-3.3 3.3' })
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
    svgEl('path', { d: 'M4 4.6Q4 3 5.6 3h6.6L16 6.8v8.6q0 1.6-1.6 1.6H5.6Q4 17 4 15.4Z' }),
    svgEl('path', { d: 'M7.7 8.4h4.6M10 6.1v4.6M7.7 13.4h4.6', 'stroke-width': '1.45' })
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
