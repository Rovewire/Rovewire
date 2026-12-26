/**
 * The transcript owns its scroll container, active render window and live tail.
 * Detaching it releases the active view. Only reading positions survive a switch.
 */
import { copySourceSelection, el, reducedMotion, reveal, syncChildren, toggleDisclosure } from './dom.js';
import { agentIcon, arrowDownIcon, chevronIcon, diffIcon, sparkIcon, toolIcon } from './icons.js';
import { createStreamingMarkdown, renderMarkdown, shortProse } from './markdown.js';
import {
  buildTimelineSegments, buildTurnIndex, extractLiveDrafts, findTimelineEvent, historyPages,
  isStepActiveOrAttention, stepStatus, toolKind,
} from './timeline-model.js';
import { featureEnabled } from './session-stream.js';
import { canSwitchSessionModel, emptyConversationText, hasPendingInteractions, hasUserEcho, hostLabel } from './state.js';

const diffChunkLines = 80;
const maxStaticDiffRuns = 640;

function diffTone(line) {
  return /^(?:\+\+\+|---)(?:\s|$)/.test(line) ? ' is-meta' : line.startsWith('@@') ? ' is-hunk'
    : line.startsWith('+') ? ' is-add' : line.startsWith('-') ? ' is-del' : '';
}

// Keep real newlines at every boundary, including empty lines and the final
// newline. Text selection and copying must not depend on the current coloring.
function diffRuns(lines, byTone, limit = Infinity) {
  const count = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const runs = [];
  for (let start = 0; start < count;) {
    if (runs.length === limit) return null;
    const tone = byTone ? diffTone(lines[start]) : '';
    let end = Math.min(start + diffChunkLines, count);
    if (byTone) {
      let next = start + 1;
      while (next < end && diffTone(lines[next]) === tone) next++;
      end = next;
    }
    const text = lines.slice(start, end).join('\n') + (end < lines.length ? '\n' : '');
    runs.push({ tone, text, count: end - start });
    start = end;
  }
  return runs;
}

// A replacement on every other line can otherwise create tens of thousands
// of elements. Keep all source text, and color only the current chunk and its
// neighbors. The listener belongs to this scroller and dies with its subtree.
function colorDiffWindow(view, chunks) {
  const colored = new Set();
  function paint(center) {
    const selection = document.getSelection?.();
    const held = node => selection && !selection.isCollapsed &&
      (node.contains(selection.anchorNode) || node.contains(selection.focusNode));
    for (const i of colored) {
      if (Math.abs(i - center) <= 1 || held(chunks[i])) continue;
      chunks[i].replaceChildren(document.createTextNode(chunks[i].textContent));
      colored.delete(i);
    }
    for (let i = Math.max(0, center - 1); i <= center + 1 && i < chunks.length; i++) {
      const chunk = chunks[i];
      if (colored.has(i) || held(chunk)) continue;
      const runs = diffRuns(chunk.textContent.split('\n'), true);
      chunk.replaceChildren(...runs.map(({ tone, text }) =>
        tone ? el('span', { class: 'diff-ink' + tone, text }) : document.createTextNode(text)));
      colored.add(i);
    }
  }

  let current = 0;
  paint(current);
  view.addEventListener('scroll', () => {
    if (!view.isConnected) return;
    // Fixed-height, unwrapped lines make a proportional page estimate
    // sufficient. Read the viewport before changing any spans.
    const fraction = view.scrollTop / Math.max(1, view.scrollHeight);
    const center = Math.max(0, Math.min(chunks.length - 1, Math.floor(fraction * chunks.length)));
    if (center === current) return;
    current = center;
    paint(current);
  }, { passive: true });
}

function renderDiffBlock(diffText) {
  const lines = String(diffText || '').replace(/\r\n?/g, '\n').split('\n');
  const content = el('div', { class: 'diff-code-lines' });
  const view = el('div', { class: 'diff-code-view', oncopy: copySourceSelection }, content);
  const grouped = diffRuns(lines, true, maxStaticDiffRuns);
  for (const { tone, text, count } of grouped ?? diffRuns(lines, false)) {
    const chunk = el('div', { class: 'diff-line' + tone, text });
    if (count > 1) {
      chunk.classList.add('is-chunk');
      chunk.style.setProperty('--line-count', count);
    }
    content.append(chunk);
  }
  if (!grouped) colorDiffWindow(view, content.children);
  return view;
}

function formatHunksAsUnifiedDiff(diffData) {
  if (!diffData || typeof diffData !== 'object') return '';
  if (typeof diffData.diff === 'string' && diffData.diff.trim()) return diffData.diff;
  if (typeof diffData.patch === 'string' && diffData.patch.trim()) return diffData.patch;
  if (Array.isArray(diffData.hunks) && diffData.hunks.length) {
    const out = [];
    for (const h of diffData.hunks) {
      if (typeof h === 'string') {
        out.push(h);
      } else if (h && typeof h === 'object') {
        if (h.header) out.push(String(h.header));
        else if (h.oldStart != null || h.newStart != null) {
          out.push(`@@ -${h.oldStart ?? 1},${h.oldLines ?? 0} +${h.newStart ?? 1},${h.newLines ?? 0} @@`);
        }
        if (Array.isArray(h.lines)) {
          for (const l of h.lines) out.push(typeof l === 'string' ? l : String(l?.text ?? ''));
        } else if (typeof h.content === 'string') {
          out.push(h.content);
        }
      }
    }
    return out.join('\n');
  }
  if (typeof diffData.before === 'string' || typeof diffData.after === 'string') {
    const lines = [];
    if (diffData.before) {
      for (const l of diffData.before.split('\n')) lines.push(`-${l}`);
    }
    if (diffData.after) {
      for (const l of diffData.after.split('\n')) lines.push(`+${l}`);
    }
    return lines.join('\n');
  }
  return '';
}

function changeCounts({ added, deleted }) {
  const known = value => Number.isSafeInteger(value) && value >= 0;
  if (!known(added) && !known(deleted)) return null;
  return el('span', { class: 'file-changes-diff' },
    known(added) && el('span', { class: 'diff-add', text: '+' + added }),
    known(deleted) && el('span', { class: 'diff-del', text: '−' + deleted }));
}

const stepsPerPage = 32;
function defaultCollapsed(group) {
  return group.autoCollapsed || (group.steps.length > 5 && !group.steps.every(isStepActiveOrAttention));
}

// Remember the block near the top of the reading area while the user scrolls.
// A user-turn anchor alone is too coarse for a long reply or an active draft.
// Descend only through vertical stacks and search siblings by position. No
// per-paragraph observers, DOM queries or retained nodes from previous views.
function readingBlock(scroller, column, previous) {
  const top = scroller.getBoundingClientRect().top;
  const line = top + Math.min(64, scroller.clientHeight * .2);
  // Most wheel and touch deltas stay within the current paragraph.
  if (previous?.isConnected && !previous.classList.contains('history-page')) {
    const rect = previous.getBoundingClientRect();
    if (rect.top <= line && rect.bottom > line) return blockOffset(previous, rect, top);
  }
  let node;
  for (const host of column.children) {
    if (!host.childElementCount) continue;
    if (!node || host.getBoundingClientRect().top <= line) node = host;
  }
  if (!node) return null;
  const stacks = '.timeline-history,.history-page,.timeline-live,.turn-assistant,.assistant-prose,' +
    '.md-list,.md-quote,.process-layer,.process-group-steps,.file-changes-list';
  while (node.childElementCount && node.matches(stacks)) {
    let lo = 0, hi = node.childElementCount - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (node.children[mid].getBoundingClientRect().top <= line) lo = mid;
      else hi = mid - 1;
    }
    node = node.children[lo];
  }
  return blockOffset(node, node.getBoundingClientRect(), top);
}

function blockOffset(node, rect, top) {
  const offset = rect.top - top;
  // Inside a single large paragraph, preserve the fraction read as it reflows.
  const fraction = offset < -48 && rect.height ? Math.min(1, -offset / rect.height) : 0;
  return { node, offset, height: rect.height, fraction };
}

// The gateway already pages records. Group long, loaded histories into
// separate DOM pages so off-screen Markdown, tool details and media stay cold.
function createHistoryWindow(scroller, host, onLayout, renderPage) {
  let turns = [];
  let pages = [];
  let owners = [];
  let viewKey;
  const initialHeight = 190, eagerTurns = 36, overscan = 700;
  let turnHeight = initialHeight, pageGap = 0, sampleTail = false;
  const observed = new Map();
  const mounted = new Set();
  const retained = new Set();

  function estimate(page) {
    page.box.style.height = Math.max(1, page.count * turnHeight - pageGap) + 'px';
  }

  // Seed untouched pages once, while pinned at the end. The median distance
  // between prompt tops excludes the unfinished reply and limits the impact
  // of one very tall message. Never overwrite a measured offscreen page.
  function calibrate(pinned) {
    if (!sampleTail) return;
    sampleTail = false;
    const tail = pages.at(-1);
    if (!pinned || pages.length < 2 || !tail?.targets || tail.targets.length < 4) return;
    const tops = tail.targets.map(node => node.getBoundingClientRect().top);
    const pitches = tops.slice(1).map((y, i) => y - tops[i]).sort((a, b) => a - b);
    const median = pitches[Math.floor(pitches.length / 2)];
    if (!(median > 0)) return;
    turnHeight = median;
    pageGap = Math.max(0, tail.box.getBoundingClientRect().top - pages.at(-2).box.getBoundingClientRect().bottom);
    for (const page of pages) if (!page.targets && !page.measured) estimate(page);
  }

  function paint(page) {
    const nodes = renderPage(page);
    if (nodes.length === page.nodes?.length && nodes.every((node, i) => node === page.nodes[i])) return false;
    syncChildren(page.box, nodes);
    page.nodes = nodes;
    page.targets = nodes.filter(node => node.classList.contains('turn-user'));
    return true;
  }

  function mount(page) {
    if (!mounted.has(page)) {
      mounted.add(page);
      page.box.style.removeProperty('height');
      paint(page);
    }
    return page;
  }

  function target(index) {
    const page = mount(owners[index]);
    return page.targets[index - page.first];
  }

  function position(index) {
    const page = owners[index];
    const i = index - page.first;
    if (page.targets) return page.targets[i].getBoundingClientRect().top;
    const rect = page.box.getBoundingClientRect();
    return rect.top + rect.height * i / page.count;
  }

  function atViewportTop(top) {
    let lo = 0, hi = pages.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (pages[mid].box.getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    return pages[lo];
  }

  // A page estimated from long replies may shrink to a handful of lines.
  // Keep the same place within that page, including any displacement from
  // earlier pages mounting above it. The native scroll anchor is disabled.
  function alignPage(page, before, top) {
    const after = page.box.getBoundingClientRect();
    const fraction = before.height > 0 ? Math.max(0, Math.min(1, (top - before.top) / before.height)) : 0;
    const delta = after.top - before.top + fraction * (after.height - before.height);
    if (Math.abs(delta) >= .5) scroller.scrollTop += delta;
  }

  // A scrollbar jump can cross the entire observer margin between frames.
  // Resolve the first page before deciding whether the next one is visible.
  function coverJump(distance) {
    if (pages.length < 2 || distance <= overscan) return;
    const { top, bottom } = scroller.getBoundingClientRect();
    let page = atViewportTop(top);
    const first = page;
    while (page) {
      const rect = page.box.getBoundingClientRect();
      if (rect.top >= bottom || rect.bottom <= top) return;
      if (!page.targets) {
        mount(page);
        if (page === first && rect.top < top) alignPage(page, rect, top);
      }
      page = owners[page.first + page.count];
    }
  }

  // The reflow anchor already identifies the page under the reading line.
  // An unloaded page can be indexed proportionally without rendering it.
  function turnAt(line, block) {
    const hint = observed.get(block?.closest('.history-page'));
    const rect = hint?.box.getBoundingClientRect();
    const page = rect && rect.top <= line && rect.bottom > line ? hint : atViewportTop(line);
    let lo = page.first;
    let hi = lo + page.count - 1;
    if (!page.targets) {
      const box = page.box.getBoundingClientRect();
      const i = Math.floor((line - box.top) * page.count / Math.max(1, box.height));
      return Math.max(0, lo - 1, Math.min(hi, lo + i));
    }
    if (lo && position(lo) > line) return lo - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (position(mid) > line) hi = mid - 1;
      else lo = mid;
    }
    return lo;
  }

  // Resolve all heights before changing any page. Keep a focused disclosure
  // or selected text mounted while the rest of the window scrolls past it.
  const observer = new IntersectionObserver(entries => {
    if (!scroller.clientHeight) return;
    const selection = document.getSelection?.();
    const arriving = [], leaving = [];
    for (const entry of entries) {
      const page = observed.get(entry.target);
      if (!page) continue;
      if (entry.isIntersecting) {
        retained.delete(page);
        if (!page.targets) arriving.push(page);
      } else if (page.targets) {
        retained.add(page);
      }
    }
    // An offscreen page that previously held a selection will not get another
    // intersection event until it re-enters. Recheck it as the window moves.
    for (const page of retained) {
      if (page.box.contains(document.activeElement) ||
          (selection && !selection.isCollapsed && selection.containsNode(page.box, true))) continue;
      leaving.push([page, page.box.getBoundingClientRect().height]);
      retained.delete(page);
    }
    if (!arriving.length && !leaving.length) return;
    const atEnd = arriving.length && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
    const top = arriving.length && !atEnd ? scroller.getBoundingClientRect().top : null;
    const anchor = top === null ? null : atViewportTop(top);
    const before = anchor?.box.getBoundingClientRect();
    for (const [page, height] of leaving) {
      page.box.style.height = height + 'px';
      page.measured = true;
      page.box.replaceChildren();
      page.nodes = page.targets = page.items = page.older = null;
      mounted.delete(page);
    }
    for (const page of arriving) mount(page);
    if (!arriving.length) return;
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor && arriving.some(page => page.first <= anchor.first)) alignPage(anchor, before, top);
    onLayout();
  }, { root: scroller, rootMargin: overscan + 'px 0px' });

  function capture() {
    const top = scroller.getBoundingClientRect().top;
    const page = atViewportTop(top);
    if (!page?.targets || !page.count) return { top: scroller.scrollTop };
    let index = page.first;
    while (index + 1 < page.first + page.count && position(index + 1) <= top) index++;
    return { id: turns[index].id, cursor: turns[index].cursor, offset: position(index) - top };
  }

  function restore(saved) {
    if (saved.top != null) {
      scroller.scrollTop = saved.top;
      return true;
    }
    const index = turns.findIndex(t => t.id === saved.id && t.cursor === saved.cursor);
    if (index < 0) return false;
    target(index);
    scroller.scrollTop += position(index) - scroller.getBoundingClientRect().top - saved.offset;
    return true;
  }

  function update(key, segments, next, pinned) {
    const same = key === viewKey;
    const anchor = same && !pinned && scroller.clientHeight ? capture() : null;
    const previous = new Map();
    if (same) {
      for (const page of pages) {
        const id = page.box === host ? host : turns[page.first].cursor || turns[page.first].id;
        previous.set(id, page);
      }
    }
    observer.disconnect();
    observed.clear();
    mounted.clear();
    retained.clear();
    if (!same) {
      turnHeight = initialHeight;
      pageGap = 0;
      sampleTail = pinned && next.length > eagerTurns;
    }
    viewKey = key;
    turns = next;
    if (turns.length <= eagerTurns) {
      const page = previous.get(host) || { box: host, first: 0, start: 0 };
      page.count = turns.length;
      page.end = segments.length;
      pages = [mount(page)];
    } else {
      pages = historyPages(segments);
      for (const [i, spec] of pages.entries()) {
        const id = turns[spec.first].cursor || turns[spec.first].id;
        const old = previous.get(id);
        const page = old ? Object.assign(old, spec) : { ...spec, box: el('div', { class: 'history-page' }) };
        pages[i] = page;
        previous.delete(id);
        if (old?.targets || (pinned && i === pages.length - 1)) mount(page);
        else if (!old) estimate(page);
        observed.set(page.box, page);
        observer.observe(page.box);
      }
      syncChildren(host, [...observed.keys()]);
    }
    owners = pages.flatMap(page => Array(page.count).fill(page));
    if (anchor) restore(anchor);
  }

  function refresh(pinned) {
    const anchor = !pinned && scroller.clientHeight ? capture() : null;
    let changed = false;
    for (const page of mounted) changed = paint(page) || changed;
    if (anchor && changed) restore(anchor);
  }

  function segmentTarget(index) {
    const page = pages.find(p => index >= p.start && index < p.end);
    if (page) return mount(page).items[index - page.start]?.node;
  }

  return { update, refresh, target, turnAt, segmentTarget, capture, restore, calibrate, coverJump,
    get paged() { return pages.length > 1; }, disconnect: () => observer.disconnect() };
}

function createTurnNavigation(scroller, history, onPick) {
  const rail = el('nav', { class: 'turn-index', 'aria-label': '对话记录', hidden: true });
  const prompt = el('strong');
  const reply = el('span');
  const preview = el('div', { class: 'turn-preview', role: 'tooltip', hidden: true }, prompt, reply);
  const marks = new Map();
  let turns = [];
  let current = -1;
  let picked;
  let previewing;
  let sessionKey;
  let pitch = 17;
  let paintedCount = 0;

  function dismiss() {
    if (previewing === undefined) return;
    preview.hidden = true;
    prompt.textContent = reply.textContent = '';
    previewing = undefined;
  }

  function clearMarks() {
    dismiss();
    picked = undefined;
    current = -1;
    marks.clear();
    rail.replaceChildren();
  }

  function show(index) {
    const mark = marks.get(index);
    if (!mark || rail.hidden) return;
    previewing = index;
    prompt.textContent = turns[index].prompt;
    reply.textContent = turns[index].reply || '暂无回复';
    preview.hidden = false;
    const y = mark.getBoundingClientRect().top - rail.parentElement.getBoundingClientRect().top;
    const top = y + (mark.offsetHeight - preview.offsetHeight) / 2;
    preview.style.top = Math.max(6, Math.min(top, rail.parentElement.clientHeight - preview.offsetHeight - 6)) + 'px';
  }

  function describe(mark, index, turn) {
    mark.setAttribute('aria-label', '第 ' + (index + 1) + ' 轮，' + turn.prompt);
    mark.setAttribute('aria-description', turn.reply || '暂无回复');
  }

  // Keep the tab stop and the focused button mounted when the index scrolls.
  function paint() {
    if (rail.hidden) return;
    paintedCount = turns.length;
    const top = rail.scrollTop;
    const first = Math.max(0, Math.floor(top / pitch) - 6);
    const end = Math.min(turns.length, Math.ceil((top + rail.clientHeight) / pitch) + 6);
    const reusable = [];
    for (const [i, mark] of marks) {
      if (i >= turns.length || ((i < first || i >= end) && i !== current && mark !== document.activeElement)) {
        if (previewing === i) dismiss();
        reusable.push(mark);
        marks.delete(i);
      }
    }
    function ensure(i) {
      if (marks.has(i)) return;
      const mark = reusable.pop() || makeMark();
      describe(mark, i, turns[i]);
      marks.set(i, mark);
      mark.style.setProperty('--mark-index', i);
      if (!mark.parentElement) rail.append(mark);
    }
    for (let i = first; i < end; i++) ensure(i);
    if (current >= 0) ensure(current);
    for (const mark of reusable) mark.remove();
  }

  function revealMark(index) {
    const top = index * pitch;
    if (top < rail.scrollTop || top + pitch > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = top - (rail.clientHeight - pitch) / 2;
    }
    paint();
  }

  rail.addEventListener('scroll', () => {
    paint();
    if (previewing !== undefined) {
      const top = previewing * pitch - rail.scrollTop;
      if (top + pitch <= 0 || top >= rail.clientHeight) dismiss();
      else show(previewing);
    }
  });

  function sync(block) {
    const height = scroller.clientHeight;
    const bottom = scroller.scrollHeight - height;
    const top = scroller.scrollTop;
    const hidden = !turns.length || (turns.length === 1 && bottom < 48);
    if (rail.hidden !== hidden) rail.hidden = hidden;
    // A corrected reply can temporarily fit on one screen. Recreate its
    // accessible preview from the current text when the rail returns.
    if (hidden && marks.size) return clearMarks();
    if (hidden || !height) return dismiss();

    if (picked && Math.abs(top - picked.top) > 1) picked = undefined;
    let index = turns.length - 1;
    if (picked) index = picked.index;
    else if (bottom - top > 1) {
      const line = scroller.getBoundingClientRect().top + Math.min(64, height / 5);
      index = history.turnAt(line, block);
    }
    if (current === index && marks.has(index)) {
      if (paintedCount !== turns.length) paint();
      return;
    }
    const previous = marks.get(current);
    current = index;
    if (previewing === undefined && !rail.matches(':hover')) revealMark(index);
    else paint();
    if (previous) {
      previous.removeAttribute('aria-current');
      previous.tabIndex = -1;
    }
    const mark = marks.get(index);
    mark.setAttribute('aria-current', 'location');
    mark.tabIndex = 0;
  }

  function resize() {
    dismiss();
    if (picked) alignTurn(picked.index);
    if (rail.hidden || current < 0) return;
    pitch = parseFloat(getComputedStyle(rail).getPropertyValue('--mark-step'));
    const focused = rail.querySelector(':focus-visible');
    revealMark(focused ? Number(focused.style.getPropertyValue('--mark-index')) : current);
  }

  function alignTurn(index) {
    const target = history.target(index);
    const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    scroller.scrollTo({ top: scroller.scrollTop + offset - 16, behavior: 'instant' });
    picked = { index, top: scroller.scrollTop };
    return target;
  }

  function jump(index) {
    dismiss();
    const target = alignTurn(index);
    sync();
    reveal(target.querySelector('.user-bubble'), 'translateY(5px)', true);
  }

  function locate(cursor, ordinal) {
    const index = cursor ? turns.findIndex(t => t.cursor === cursor) : ordinal - 1;
    if (!turns[index]?.cursor) return null;
    jump(index);
    return turns[index].cursor;
  }

  // Recycled buttons keep their listeners. Read their current logical index
  // at activation so a jump can never select the old occupant of a button.
  function makeMark() {
    const indexOf = event => Number(event.currentTarget.style.getPropertyValue('--mark-index'));
    return el('button', {
      type: 'button', class: 'turn-mark', tabindex: '-1',
      onpointerenter: event => { if (event.pointerType !== 'touch') show(indexOf(event)); },
      onpointerleave: dismiss,
      onfocus: event => {
        if (!event.currentTarget.matches(':focus-visible')) return;
        const index = indexOf(event);
        revealMark(index);
        show(index);
      },
      onblur: dismiss,
      onclick: event => {
        const index = indexOf(event);
        jump(index);
        onPick?.(turns[index].cursor);
      },
      onkeydown: event => {
        if (event.key === 'Escape' && !preview.hidden) {
          event.preventDefault();
          dismiss();
          return;
        }
        const index = indexOf(event);
        const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: turns.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        if (next < 0 || next >= turns.length) return;
        revealMark(next);
        marks.get(next).focus({ preventScroll: true });
      },
    });
  }

  function update(key, next) {
    if (turns.length !== next.length) {
      picked = undefined;
      rail.style.setProperty('--mark-count', next.length);
    }
    if (sessionKey !== key || turns.some((turn, i) => turn.id !== next[i]?.id)) {
      clearMarks();
      sessionKey = key;
    }
    // Refresh public text immediately, but wait until the dock and live
    // reply have mounted before measuring the viewport or painting marks.
    for (const [i, mark] of marks) {
      if (turns[i].prompt === next[i].prompt && turns[i].reply === next[i].reply) continue;
      if (previewing === i) dismiss();
      describe(mark, i, next[i]);
    }
    turns = next;
    if (turns.length > 1 && rail.hidden) rail.hidden = false;
  }

  return { rail, preview, update, sync, dismiss, resize, locate };
}

export function createTimelineView(callbacks, mediaView, readingPositions) {
  let projection;
  let liveTail;
  let stickyBottom = true;
  let restorePosition;
  let lastScrollTop = 0;
  let indexFrame;
  let reading, columnWidth;
  const stepPages = new Map();

  const historyHostEl = el('div', { id: 'timeline-history', class: 'timeline-history' });
  const outgoingHostEl = el('div', { class: 'timeline-outgoing' });
  const liveHostEl = el('div', { id: 'timeline-live', class: 'timeline-live' });
  const steeringHostEl = el('div', { class: 'timeline-steering' });
  const column = el('div', { id: 'timeline', class: 'timeline-column' },
    historyHostEl, outgoingHostEl, liveHostEl, steeringHostEl);
  const scrollEl = el(
    'div',
    {
      id: 'timeline-wrap',
      class: 'timeline-scroll',
      onscroll: event => {
        // Browser anchoring can move scrollTop after text rewraps but
        // before ResizeObserver runs. Let it restore a pinned transcript.
        const delta = event.currentTarget.scrollTop - lastScrollTop;
        if (!delta || (stickyBottom && columnWidth > 0 && column.clientWidth !== columnWidth)) return;
        historyWindow.coverJump(Math.abs(delta));
        updateBackToBottomVisibility();
      },
    },
    column
  );
  const historyWindow = createHistoryWindow(scrollEl, historyHostEl, updateBackToBottomVisibility, renderHistoryPage);
  const turnNavigation = createTurnNavigation(scrollEl, historyWindow, callbacks.onPickMessage);
  const backToBottomEl = el(
    'button',
    {
      id: 'back-to-bottom-btn',
      class: 'btn-secondary back-to-bottom-btn',
      type: 'button',
      title: '回到底部', 'aria-label': '回到底部', inert: true,
      onclick: () => {
        scrollToBottom(true);
        callbacks.onPickMessage?.();
      },
    },
    arrowDownIcon(20)
  );
  const timeline = el('div', {
    class: 'timeline-region', id: 'conversation-transcript', role: 'tabpanel',
    'aria-labelledby': 'main-tab-chat',
  }, scrollEl, backToBottomEl, turnNavigation.rail, turnNavigation.preview);

  // The stage gives the transcript exactly the space above the input dock.
  // Its own dimensions cover draft growth, keyboard changes and side panels.
  const timelineObserver = new ResizeObserver(entries => {
    if (entries.every(entry => entry.target === column) && column.clientWidth === columnWidth) return;
    if (!scrollEl.clientHeight) return;
    applyScrollAfterTimelineUpdate();
    turnNavigation.resize();
  });
  timelineObserver.observe(timeline);
  timelineObserver.observe(column);

  function updateBackToBottomVisibility() {
    if (!scrollEl.clientHeight) return;
    const resized = column.clientWidth !== columnWidth;
    columnWidth = column.clientWidth;
    if (resized && reading?.node.isConnected) {
      const rect = reading.node.getBoundingClientRect();
      const delta = rect.top - scrollEl.getBoundingClientRect().top - reading.offset +
        (rect.height - reading.height) * reading.fraction;
      if (Math.abs(delta) >= .5) scrollEl.scrollTop += delta;
    }
    const moved = scrollEl.scrollTop !== lastScrollTop;
    lastScrollTop = scrollEl.scrollTop;
    const distance = scrollEl.scrollHeight - lastScrollTop - scrollEl.clientHeight;
    stickyBottom = distance < 48;
    if (stickyBottom) reading = null;
    else if ((moved && !resized) || !reading?.node.isConnected) reading = readingBlock(scrollEl, column, reading?.node);
    // During a large jump, the scroll event and the page observer can
    // both move the reading line. The rail needs only the final position.
    if (moved && historyWindow.paged && typeof requestAnimationFrame === 'function') {
      indexFrame ??= requestAnimationFrame(() => {
        indexFrame = undefined;
        turnNavigation.sync(reading?.node);
      });
    } else if (indexFrame == null) {
      turnNavigation.sync(reading?.node);
    }
    if (backToBottomEl.inert !== stickyBottom) {
      backToBottomEl.inert = stickyBottom;
      backToBottomEl.classList.toggle('is-visible', !stickyBottom);
    }
  }

  function scrollToBottom(smooth = false) {
    if (!scrollEl.clientHeight || restorePosition) return;
    // A long animated scroll would mount every intervening page and its
    // changing height could interrupt the browser's animation.
    if (historyWindow.paged) smooth = false;
    stickyBottom = true;
    scrollEl.scrollTo({
      top: scrollEl.scrollHeight,
      behavior: smooth && !reducedMotion() ? 'smooth' : 'instant',
    });
    if (!smooth) updateBackToBottomVisibility();
  }

  // These disclosures affect only mounted transcript rows. Avoid disturbing
  // the composer, header, focus or any in-progress picker interaction.
  function disclose(button, commit) {
    toggleDisclosure(button, scrollEl, () => {
      commit();
      historyWindow.refresh(false);
    });
    updateBackToBottomVisibility();
  }

  function renderStepRow(step, store, sessionKey) {
    const stepKey = `${sessionKey}:${step.id}`;
    const isExpanded = Boolean(store.expandedSteps.get(stepKey));

    const stepIcon = step.kind === 'thinking' ? sparkIcon(13) : toolIcon(step.toolKind, 13);

    const statusCls = step.status === 'failed' || step.status === 'error'
      ? 'is-error'
      : isStepActiveOrAttention(step) && step.status !== 'unknown'
        ? 'is-running'
        : step.status === 'completed' ? 'is-done' : 'is-neutral';
    const note = step.status !== 'completed' &&
      el('span', { class: 'process-step-status ' + statusCls, text: step.statusLabel });

    const durationBadge = step.durationMs != null
      ? el('span', { class: 'process-step-duration', text: `${step.durationMs} ms` })
      : null;

    // Three-state honest expandability: ONLY clickable when real available detail exists!
    if (!step.hasDetail) {
      return el(
        'div',
        {
          class: `process-step is-static ${statusCls}`,
          'data-step-kind': step.kind,
          'data-step-id': step.id,
          'data-tool-name': step.name || '',
          'data-call-id': step.callId || '',
        },
        el('span', { class: 'process-step-icon' }, stepIcon),
        el('span', { class: 'process-step-label', text: step.summary, title: step.name || '' }),
        note,
        step.restrictedReason
          ? el('span', { class: 'process-step-note', text: `· ${step.restrictedReason}` })
          : null,
        durationBadge
      );
    }

    const toggleBtn = el(
      'button',
      {
        class: `process-step is-expandable ${statusCls}${isExpanded ? ' is-open' : ''}`,
        type: 'button',
        'aria-expanded': String(isExpanded),
        'data-step-kind': step.kind,
        'data-step-id': step.id,
        'data-tool-name': step.name || '',
        'data-call-id': step.callId || '',
        onclick: e => disclose(e.currentTarget, () => callbacks.onToggleStep?.(stepKey, !isExpanded)),
      },
      chevronIcon(12, isExpanded ? 'is-open' : ''),
      el('span', { class: 'process-step-icon' }, stepIcon),
      el('span', { class: 'process-step-label', text: step.summary }),
      durationBadge,
      note
    );

    if (!isExpanded) return toggleBtn;

    const detailSections = [];

    if (step.kind === 'tool') {
      if (step.commandLine && step.isShell) {
        detailSections.push(
          el('div', { class: 'step-detail-cmd', text: `$ ${step.commandLine}` })
        );
      }
      if (!step.commandOnly && step.argsFormatted) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: '参数' }),
            el('pre', { class: 'step-detail-pre', text: step.argsFormatted })
          )
        );
      } else if (step.argumentsState === 'restricted') {
        detailSections.push(el('div', { class: 'step-detail-note', text: '参数受限' }));
      }

      if (step.piDetails?.diff) {
        const lineNote = step.piDetails.firstChangedLine != null
          ? `（首变更行 L${step.piDetails.firstChangedLine}）`
          : '';
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: `文件差异${lineNote}` }),
            renderDiffBlock(step.piDetails.diff)
          )
        );
      }

      if (step.output) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: '输出' }),
            el('pre', { class: 'step-detail-pre', text: step.output })
          )
        );
      }

      if (step.piDetails?.metaNotes?.length) {
        detailSections.push(
          el('div', { class: 'step-detail-note', text: step.piDetails.metaNotes.join(' · ') })
        );
      } else if (step.truncated) {
        detailSections.push(el('div', { class: 'step-detail-note', text: '仅显示部分输出。' }));
      }

      if (step.errorText) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section is-error-block' },
            el('div', { class: 'step-detail-sublabel is-error', text: '错误' }),
            el('pre', { class: 'step-detail-pre is-error', text: step.errorText })
          )
        );
      }

      if (step.availability === 'restricted') {
        detailSections.push(el('div', { class: 'step-detail-note', text: '输出受限' }));
      }
    } else if (step.detail) {
      detailSections.push(el('pre', { class: 'step-detail-pre', text: step.detail }));
    }

    const boxTitle = step.detailTitle || (step.kind === 'thinking' ? '思考过程'
      : step.isShell ? 'Shell · ' + step.name : step.name || '工具详情');

    return el(
      'div',
      { class: 'process-step-expanded' },
      toggleBtn,
      el(
        'div',
        { class: 'step-detail-box' },
        el(
          'div',
          { class: 'step-detail-head' },
          el('span', { class: 'step-detail-title', text: boxTitle }),
          step.durationMs != null
            ? el('span', { class: 'step-detail-dur', text: `${step.durationMs} ms` })
            : null
        ),
        ...detailSections,
        el(
          'div',
          { class: 'step-detail-foot' },
          el('span', { class: `step-detail-status ${statusCls}`, text: step.statusLabel })
        )
      )
    );
  }

  function stepWindow(group, store, sessionKey) {
    const manual = store.expandedGroups.get(`${sessionKey}:${group.id}`);
    const collapsed = group.steps.length > 1 && !(manual ?? !defaultCollapsed(group));
    const steps = !collapsed ? group.steps
      : manual == null && group.hasAttention ? group.steps.filter(isStepActiveOrAttention) : [];
    const total = steps.length;
    const start = Math.min(stepPages.get(group.id) || 0, Math.max(0, Math.floor((total - 1) / stepsPerPage) * stepsPerPage));
    const visible = total > stepsPerPage ? steps.slice(start, start + stepsPerPage) : steps;
    return { visible, start, total, collapsed };
  }

  function setStepPage(group, start) {
    if ((stepPages.get(group.id) || 0) === start) return false;
    stepPages.delete(group.id);
    if (start) stepPages.set(group.id, start);
    if (stepPages.size > 64) stepPages.delete(stepPages.keys().next().value);
    return true;
  }

  function stepPager(group, start, total) {
    const end = Math.min(total, start + stepsPerPage);
    function go(button, direction) {
      const top = button.getBoundingClientRect().top;
      const focused = document.activeElement === button;
      setStepPage(group, start + direction * stepsPerPage);
      historyWindow.refresh(false);
      const segment = historyWindow.segmentTarget(projection.segments.indexOf(group));
      const buttons = segment?.querySelectorAll('.process-pager button');
      if (!buttons?.length) return;
      const next = buttons[direction > 0 ? 1 : 0];
      scrollEl.scrollTop += next.getBoundingClientRect().top - top;
      if (focused) (next.disabled ? buttons[direction > 0 ? 0 : 1] : next).focus({ preventScroll: true });
      updateBackToBottomVisibility();
    }
    return el('div', { class: 'process-pager' },
      el('button', { class: 'btn-ghost compact', type: 'button', text: '上一页', disabled: !start,
        onclick: e => go(e.currentTarget, -1) }),
      el('span', { role: 'status', text: `${start + 1}–${end} / ${total}` }),
      el('button', { class: 'btn-ghost compact', type: 'button', text: '下一页', disabled: end === total,
        onclick: e => go(e.currentTarget, 1) }));
  }

  function renderProcessGroup(group, store, sessionKey) {
    if (group.steps.length === 1) {
      return el(
        'div',
        { class: 'process-layer' },
        renderStepRow(group.steps[0], store, sessionKey)
      );
    }

    const groupKey = `${sessionKey}:${group.id}`;
    const { visible, start, total, collapsed } = stepWindow(group, store, sessionKey);

    const summaryBtn = el(
      'button',
      {
        class: `process-group-summary${collapsed ? '' : ' is-open'}${group.hasError ? ' is-error' : ''}${group.isActive ? ' is-active' : ''}`,
        type: 'button',
        'aria-expanded': String(!collapsed),
        onclick: e => disclose(e.currentTarget, () => callbacks.onToggleGroupSteps?.(groupKey, collapsed)),
      },
      chevronIcon(12, collapsed ? '' : 'is-open'),
      group.steps.every(step => step.kind === 'thinking') ? sparkIcon(13) :
        toolIcon(group.steps.find(step => step.toolKind)?.toolKind, 13),
      el('span', { class: 'process-group-text', text: group.summary }),
      group.isActive ? el('span', { class: 'status-dot is-running inline' }) : null,
      group.hasError ? el('span', { class: 'process-step-status is-error', text: '含失败步骤' }) : null
    );

    const children = visible.length ? el('div', { class: 'process-group-steps' }) : null;
    if (total > stepsPerPage) children.append(stepPager(group, start, total));
    for (const step of visible) children.append(renderStepRow(step, store, sessionKey));

    return el('div', { class: 'process-layer' }, summaryBtn, children);
  }

  function changeIssue(reason, subject) {
    if (reason === 'oversized') return subject + '过大，无法完整显示。';
    if (reason === 'denied') return '没有权限查看' + subject + '。';
    return '暂时无法显示' + subject + '。';
  }

  function renderTurnChangesSegment(seg, session, store) {
    const changeKey = `${session.key}:${seg.seq}`;
    const entry = store.changesCache.get(changeKey);

    if (!featureEnabled(session, 'changes.summary')) return null;
    if (!entry) {
      queueMicrotask(() => {
        const current = store.sessions.get(session.key);
        if (store.bindingReady && store.activeKey === session.key && !store.changesCache.has(changeKey) &&
            current?.viewId === session.viewId && current?.epoch === session.epoch &&
            current?.rows === session.rows && featureEnabled(current, 'changes.summary')) {
          callbacks.onFetchChangesSummary?.(session.key, seg.seq);
        }
      });
    }

    if (!entry || entry.loading) {
      return el(
        'div',
        { class: 'file-changes-card is-loading', 'data-changes-seq': String(seg.seq) },
        el(
          'div',
          { class: 'file-changes-head-row' },
          diffIcon(13),
          el('span', { text: '正在加载文件变更…' })
        )
      );
    }

    if (!entry.error && entry.availability !== 'available') {
      return el(
        'div',
        { class: 'file-changes-card is-unavailable', 'data-changes-seq': String(seg.seq) },
        el(
          'div',
          { class: 'file-changes-head-row' },
          diffIcon(13),
          el('span', { text: '文件变更摘要不可用' })
        )
      );
    }

    if (entry.error) {
      return el(
        'div',
        { class: 'file-changes-card is-unavailable', 'data-changes-seq': String(seg.seq) },
        el(
          'div',
          { class: 'file-changes-head-row' },
          diffIcon(13),
          el('span', { text: changeIssue(entry.error, '文件变更摘要') })
        )
      );
    }

    const data = entry.data;
    const files = Array.isArray(data?.files) ? data.files : [];
    if (!files.length) return null;

    const isOpen = Boolean(store.expandedChanges.get(changeKey));

    const headBtn = el(
      'button',
      {
        class: `file-changes-toggle${isOpen ? ' is-open' : ''}`,
        type: 'button',
        'aria-expanded': String(isOpen),
        'data-changes-seq': String(seg.seq),
        onclick: e => disclose(e.currentTarget, () => callbacks.onToggleChangesCard?.(changeKey, !isOpen)),
      },
      el(
        'span',
        { class: 'file-changes-title' },
        chevronIcon(12, isOpen ? 'is-open' : ''),
        diffIcon(13),
        el('span', { text: data.has_more ? `已显示 ${files.length} 个文件（部分变更）` : `已修改 ${files.length} 个文件` })
      ),
      changeCounts(data)
    );

    if (!isOpen) {
      return el('div', { class: 'file-changes-card', 'data-changes-seq': String(seg.seq) }, headBtn);
    }

    const fileRows = files.map((f, idx) => {
      const fileKey = `${changeKey}:${idx}`;
      const reason = f.binary ? '二进制文件' : f.oversized ? '文件过大'
        : !featureEnabled(session, 'changes.diff') ? '仅提供摘要' : '';
      const diffEntry = entry.diffs?.get(idx);
      // A refreshed summary can reuse an index for a different file. An
      // expansion preference alone must never start or imply a new request.
      const diffOpen = !reason && !!diffEntry && !!store.expandedChangeFiles.get(fileKey);
      const displayPath = String(f.display || f.path || '未提供路径');
      const shortName = displayPath.split(/[\\/]/).pop() || displayPath;
      const directory = displayPath.slice(0, -shortName.length);

      let diffPanel = null;
      if (diffOpen) {
        if (diffEntry.loading) {
          diffPanel = el('div', { class: 'file-diff-note', text: '正在加载文件差异…' });
        } else if (diffEntry.error) {
          diffPanel = el('div', { class: 'file-diff-note is-error', text: changeIssue(diffEntry.error, '文件差异') });
        } else if (diffEntry.availability !== 'available') {
          diffPanel = el('div', { class: 'file-diff-note', text: '文件差异不可用' });
        } else {
          const unified = diffEntry.data?.diff || formatHunksAsUnifiedDiff(diffEntry.data);
          diffPanel = unified
            ? el('div', { class: 'file-diff-wrap' }, renderDiffBlock(unified),
              diffEntry.data?.truncated && el('div', { class: 'file-diff-note', text: '仅显示部分差异。' }))
            : el('div', { class: 'file-diff-note', text: '没有可显示的文本差异' });
        }
      }

      return el(
        'li',
        { class: 'file-changes-item-wrap' },
        el(
          'button',
          {
            class: `file-changes-item-btn${diffOpen ? ' is-open' : ''}`,
            title: displayPath,
            type: 'button',
            disabled: !!reason,
            'aria-expanded': reason ? null : String(diffOpen),
            'data-change-index': String(idx),
            onclick: e => toggleDisclosure(e.currentTarget, scrollEl, () => callbacks.onToggleChangeFileDiff?.(session.key, seg.seq, idx, !diffOpen)),
          },
          el(
            'span',
            { class: 'file-changes-name-group' },
            !reason && chevronIcon(11, diffOpen ? 'is-open' : ''),
            el('bdi', { class: 'file-changes-short', text: shortName }),
            directory ? el('bdi', { class: 'file-changes-subpath', text: directory }) : null
          ),
          reason ? el('span', { class: 'file-changes-meta', text: reason }) : changeCounts(f)
        ),
        diffPanel
      );
    });

    return el(
      'div',
      { class: 'file-changes-card is-expanded', 'data-changes-seq': String(seg.seq) },
      headBtn,
      el('ul', { class: 'file-changes-list' }, ...fileRows)
    );
  }

  // Keep state dependencies local to each visible node. A change to one file
  // or disclosure must not reparse the neighboring assistant messages.
  const staticState = [];
  function segmentState(seg, session, store) {
    const key = session.key;
    if (seg.type === 'process-group') {
      const { visible, start, collapsed } = stepWindow(seg, store, key);
      const state = [start, collapsed, visible.length];
      for (const step of visible) {
        if (store.expandedSteps.get(`${key}:${step.id}`)) state.push(step.id);
      }
      return state;
    }
    if (seg.type === 'file-changes') {
      const changeKey = `${key}:${seg.seq}`;
      const entry = store.changesCache.get(changeKey);
      const open = !!store.expandedChanges.get(changeKey);
      const state = [entry, open];
      if (open) {
        const files = entry?.data?.files;
        for (let index = 0; index < files?.length; index++) {
          if (store.expandedChangeFiles.get(`${changeKey}:${index}`)) state.push(index, entry.diffs?.get(index));
        }
      }
      return state;
    }
    if (seg.type === 'turn-outcome') return [canSwitchSessionModel(session)];
    // Deliveries replace the inbox array. Invalidate only matching media,
    // otherwise a new upload would stop unrelated playback and reload images.
    if (seg.media?.length) return seg.media.map(item =>
      store.inbox?.find(file => file.resource_id === (item.resourceId ?? item.resource_id)));
    return staticState;
  }

  function canReuse(previous, seg, state) {
    if (!previous || state.length !== previous.state.length || state.some((v, i) => v !== previous.state[i])) {
      return false;
    }
    const old = previous.segment;
    if (old === seg) return true;
    // Across committed snapshots only exact, public text can be reused.
    // Media rights, tool arguments and redactions may change at the same cursor.
    return (seg.type === 'user' || seg.type === 'assistant') && seg.type === old.type &&
      !seg.media.length && !old.media.length && seg.id === old.id && seg.cursor === old.cursor && seg.text === old.text;
  }

  function userBubble(text, attachments, status) {
    return el('div', { class: 'turn-user' },
      attachments,
      text || status || !attachments ? el('div', { class: 'user-bubble' },
        text ? el('div', { class: shortProse(text) ? 'user-bubble-text short-prose' : 'user-bubble-text', text }) : null,
        status ? el('div', { class: 'send-status', role: 'status', text: status }) : null
      ) : null
    );
  }

  function submissionStatus(send, session, store, admitted) {
    if (send.mode === 'command') return send.deliveryUnknown ? '暂时无法确认命令是否执行' : '命令未执行';
    if (send.deliveryUnknown) return '暂时无法确认消息是否送达';
    if (send.unsent) return '未发送';
    if (send.executionFailed) return '消息已送达，但执行失败';
    if (store.pendingRequests[session.key] === send) {
      return store.sending.has(session.key) ? '发送中…' : '正在确认消息是否送达…';
    }
    if (!admitted) return '已发送';
    const outcome = send.attemptId && session.rows?.findLast(row =>
      row.kind === 'turn' && row.attemptId === send.attemptId)?.status;
    if (outcome === 'failed') return '消息已送达，但执行失败';
    if (outcome === 'interrupted') return '执行已中断';
    if (outcome === 'completed') return '本轮已结束';
    return '已发送，暂未收到回复';
  }

  // Keep the original selectable while a delayed history entry arrives.
  // Checking delivery happens in the background and cannot replay the send.
  let recovery = new Map();
  function admissionActions(send, key) {
    const copy = el('button', {
      type: 'button', class: 'btn-ghost compact', text: '复制原文',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(send.text);
          copy.textContent = '已复制';
        } catch {
          if (!copy.isConnected) return;
          const text = row.previousElementSibling?.querySelector('.user-bubble-text');
          if (text) document.getSelection()?.selectAllChildren(text);
          copy.textContent = '请手动复制';
        }
      },
    });
    const row = el('div', { class: 'admission-actions', role: 'group',
      'aria-label': send.unsent ? '未发送的消息副本' : '保留的消息副本' },
      copy, el('button', {
        type: 'button', class: 'btn-ghost compact', text: '移除副本',
        title: send.unsent ? '仅移除此处未发送的消息，不改动当前草稿' : '仅移除此处的消息副本，不会撤回消息',
        onclick: () => callbacks.onDismissAdmission?.(key, send.requestId),
      }));
    return row;
  }

  function renderOutgoing(send, copies, session, store) {
    const nodes = [];
    const next = new Map();
    const items = copies ? [...copies] : [];
    if (send) items.push(send);
    if (items.length > 1) items.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    for (const item of items) {
      const admitted = item.acceptedScope && !session.running && !session.queue?.length &&
        !hasPendingInteractions(session) && !store.pendingRequests[session.key] && store.bindingReady;
      const status = submissionStatus(item, session, store, admitted);
      const media = item.files.map((resourceId, index) => ({
        resourceId, type: item.fileKinds?.[index] || 'file', availability: 'available',
      }));
      const previous = recovery.get(item);
      const bubble = !media.length && previous ? previous.bubble
        : userBubble(item.text, mediaView.row(session, store, media, 'user'), status);
      if (previous?.bubble === bubble && previous.status !== status) {
        bubble.querySelector('.send-status').textContent = status;
      }
      nodes.push(bubble);
      const actions = admitted || ((item.unsent || item.deliveryUnknown) && store.bindingReady);
      const row = actions ? previous?.row || admissionActions(item, session.key) : null;
      next.set(item, { row, bubble, status });
      if (row) nodes.push(row);
    }
    recovery = next;
    syncChildren(outgoingHostEl, nodes);
  }

  function renderSegment(seg, session, store) {
    if (seg.type === 'user') return userBubble(seg.text, mediaView.row(session, store, seg.media, 'user'));
    if (seg.type === 'turn-outcome') {
      const tone = seg.status === 'failed' ? 'error' : seg.status === 'interrupted' ? 'info' : 'warn';
      return el('div', {
        class: 'composer-notice is-' + tone, role: 'status', 'data-turn-status': seg.status, text: seg.text,
      }, seg.switchModel && canSwitchSessionModel(session) && el('button', {
        type: 'button', class: 'btn-secondary compact', text: '切换模型',
        onclick: event => { event.stopPropagation(); callbacks.onSwitchModel?.(session.key); },
      }));
    }
    if (seg.type === 'process-group') return renderProcessGroup(seg, store, session.key);
    if (seg.type === 'file-changes') return renderTurnChangesSegment(seg, session, store);
    if (seg.type === 'assistant') {
      return el('article', { class: 'turn-assistant' },
        seg.text && el('div', { class: 'assistant-prose md-body' }, renderMarkdown(seg.text)),
        mediaView.row(session, store, seg.media, 'assistant'));
    }
    return null;
  }

  function renderHistoryPage(page) {
    const { session, store, segments, occupied } = projection;
    const nodes = [];
    if (page.start === 0 && session.hasMore) {
      const loading = store.loadingHistory?.key === session.key;
      if (!page.older || page.loading !== loading) {
        page.older = el('div', { class: 'older-history-bar' }, el('button', {
          id: 'load-older-btn', class: 'btn-ghost compact', type: 'button',
          disabled: loading, text: loading ? '正在加载更早历史…' : '加载更早历史',
          onclick: () => callbacks.onLoadOlder?.(),
        }));
        page.loading = loading;
      }
      nodes.push(page.older);
    }

    const items = [];
    for (let index = page.start; index < page.end; index++) {
      const segment = segments[index];
      const state = segmentState(segment, session, store);
      const old = page.items?.[index - page.start];
      const reuse = canReuse(old, segment, state);
      const node = reuse ? old.node : renderSegment(segment, session, store);
      items.push(reuse && old.segment === segment ? old : { segment, node, state });
      if (node) nodes.push(node);
    }
    page.items = items;
    if (!nodes.length && !segments.length && !occupied) {
      const message = emptyConversationText(session, store);
      const name = hostLabel(session.host, store.status);
      if (page.message !== message || page.name !== name || !page.empty) {
        page.empty = el('div', { class: 'timeline-empty' },
          agentIcon(name, 28, { announce: true }), el('p', { text: message }));
        page.name = name;
        page.message = message;
      }
      nodes.push(page.empty);
    }
    return nodes;
  }

  function liveToolRows(live) {
    const tools = live.liveTools.length ? live.liveTools : live.toolPlaceholders;
    return tools.map(tool => {
      const failed = tool.status === 'error' || tool.status === 'failed';
      const done = failed || !isStepActiveOrAttention(tool) || tool.status === 'unknown';
      const status = stepStatus(tool.status);
      return el('div', { class: 'process-layer', 'data-live-call-id': tool.callId },
        el('div', { class: 'process-step is-static ' + (failed ? 'is-error' : done ? 'is-done' : 'is-running') },
          el('span', { class: 'process-step-icon' }, toolIcon(toolKind(tool.name), 13)),
          el('span', { class: 'process-step-label', text: status + ' · ' + tool.name }),
          tool.durationMs != null && el('span', { class: 'process-step-duration', text: tool.durationMs + ' ms' }),
          !done && el('span', { class: 'status-dot is-running inline' })));
    });
  }

  function updateLive(live, key) {
    if (!live.visible) {
      if (liveTail) liveHostEl.replaceChildren();
      liveTail = null;
      return;
    }
    if (liveTail?.key !== key) {
      const slot = el('div', { class: 'turn-assistant is-live', id: 'live-slot' });
      liveTail = { key, slot };
      liveHostEl.replaceChildren(slot);
    }
    const tail = liveTail;
    const nodes = [];
    if (live.reasoning) {
      if (!tail.reasoning) {
        tail.reasoning = el('div', { class: 'live-thinking-text' });
        tail.thought = el('div', { class: 'process-layer live-thinking' },
          el('div', { class: 'process-step is-static is-running' },
            el('span', { class: 'process-step-icon' }, sparkIcon(13)),
            el('span', { class: 'process-step-label', text: '正在思考…' })),
          tail.reasoning);
      }
      if (tail.reasoning.textContent !== live.reasoning) tail.reasoning.textContent = live.reasoning;
      nodes.push(tail.thought);
    } else {
      tail.thought = tail.reasoning = null;
    }

    const toolsKey = JSON.stringify([live.liveTools, live.toolPlaceholders]);
    if (toolsKey !== tail.toolsKey) {
      tail.tools = liveToolRows(live);
      tail.toolsKey = toolsKey;
    }
    nodes.push(...tail.tools);
    if (live.text) {
      if (!tail.markdown) {
        tail.prose = el('div', { class: 'assistant-prose md-body is-streaming' });
        tail.markdown = createStreamingMarkdown(tail.prose);
      }
      tail.markdown(live.text);
      nodes.push(tail.prose);
    } else {
      tail.markdown = tail.prose = null;
      if (live.waitingForFirstChunk) {
        tail.waiting ??= el('div', { class: 'live-waiting', role: 'status', text: '等待回复…' });
        nodes.push(tail.waiting);
      }
    }
    if (live.truncated) {
      tail.partial ??= el('div', { class: 'live-waiting', role: 'status', text: '当前仅显示部分实时输出。' });
      nodes.push(tail.partial);
    }
    syncChildren(tail.slot, nodes);
  }

  // The live block belongs to the current step. Once the host commits the
  // interruption it becomes a regular history row, ahead of the next live block.
  function renderSteering(session, store) {
    const nodes = [];
    for (const item of session.queue || []) {
      if (item.placement !== 'next_step') continue;
      const text = item.content?.filter(p => p.type === 'text').map(p => p.text).join(' ') || item.text;
      const bubble = userBubble(text || '引导消息', null, '等待接收');
      if (session.features?.includes('queue.update') && session.mode !== 'read') {
        bubble.querySelector('.send-status').append(el('button', {
          class: 'steer-remove', type: 'button', text: '移除',
          onclick: () => callbacks.onQueueAction?.(session.key, 'remove', item.queue_id),
        }));
      }
      nodes.push(bubble);
    }
    const pending = store.pendingRequests[session.key];
    if (pending?.mode === 'command') {
      nodes.push(userBubble(pending.text, null, store.sending.has(session.key) ? '正在执行…' : '正在确认命令是否执行…'));
    } else if (pending?.mode === 'steer' && !hasUserEcho(session.rows || [], pending)) {
      nodes.push(userBubble(pending.text, null, store.sending.has(session.key) ? '发送中…' : '正在确认消息是否送达…'));
    }
    if (nodes.length || steeringHostEl.firstChild) steeringHostEl.replaceChildren(...nodes);
  }

  function rememberPosition() {
    if (!projection || restorePosition || (!stickyBottom && !scrollEl.clientHeight)) return;
    const key = projection.viewKey;
    readingPositions.delete(key);
    if (!stickyBottom) readingPositions.set(key, historyWindow.capture());
    if (readingPositions.size > 16) readingPositions.delete(readingPositions.keys().next().value);
  }

  function applyScrollAfterTimelineUpdate() {
    if (!scrollEl.clientHeight) return;
    historyWindow.calibrate(stickyBottom && !restorePosition);
    const restored = restorePosition && historyWindow.restore(restorePosition);
    restorePosition = null;
    if (!restored && stickyBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    updateBackToBottomVisibility();
  }

  function updateTimeline(session, store, liveOnly = false) {
    const viewKey = JSON.stringify([store.status?.instance, session.key, session.sessionId, session.viewId,
      session.epoch, session.bindingId, session.host, session.hostRef, session.workspaceId, session.mode]);
    const accessKey = JSON.stringify([viewKey, store.bindingReady, session.permissions, session.features,
      session.capabilities?.changes, session.capabilities?.operations]);
    const changedAccess = accessKey !== projection?.accessKey;
    if (viewKey !== projection?.viewKey) {
      rememberPosition();
      stickyBottom = true;
      restorePosition = readingPositions.get(viewKey);
    } else if (changedAccess && !stickyBottom && scrollEl.clientHeight) {
      restorePosition = historyWindow.capture();
    }
    if (changedAccess) {
      reading = null;
      recovery.clear();
      stepPages.clear();
      mediaView.close();
    }

    const liveTools = session.liveTools ?? [];
    // A snapshot can contain new arrays and large tool payloads even when
    // just the cumulative text has changed. Project only displayed metadata.
    const toolKey = JSON.stringify([session.commands, liveTools.map(tool => [
      tool?.callId ?? tool?.call_id, tool?.name, tool?.status, tool?.phase, tool?.durationMs ?? tool?.duration_ms,
    ])]);
    const rebuild = changedAccess || projection.rows !== session.rows ||
      projection.running !== session.running || projection.toolKey !== toolKey;
    if (rebuild) {
      projection = {
        store, viewKey, accessKey, rows: session.rows, running: session.running, toolKey,
        ...buildTimelineSegments(session.rows, session.commands, { isRunning: session.running, liveTools }),
      };
    }
    projection.session = session;
    const live = extractLiveDrafts(session.drafts, session.running, projection.unmatchedLiveTools, session.rows);
    const send = store.outgoing.get(session.key);
    const copies = store.messageCopies.get(session.key);
    const outgoing = Boolean(send || copies?.length);
    if (!liveOnly || rebuild) renderSteering(session, store);
    const occupied = live.visible || outgoing || steeringHostEl.childElementCount > 0;
    const refresh = !liveOnly || rebuild || projection.occupied !== occupied;
    projection.occupied = occupied;
    if (rebuild) {
      const turns = buildTurnIndex(projection.segments);
      historyWindow.update(accessKey, projection.segments, turns, stickyBottom);
      turnNavigation.update(accessKey, turns);
    } else if (refresh) {
      historyWindow.refresh(stickyBottom);
    }
    if (refresh && outgoing) {
      renderOutgoing(send, copies, session, store);
    } else if (!outgoing && outgoingHostEl.firstChild) {
      recovery.clear();
      outgoingHostEl.replaceChildren();
    }
    updateLive(live, JSON.stringify([accessKey, session.live?.epoch, session.activeAttemptId]));
    if (liveOnly) applyScrollAfterTimelineUpdate();
    return projection.diagnosticsGaps.length;
  }

  function locateMessage(cursor, ordinal) {
    const found = turnNavigation?.locate(cursor, ordinal);
    if (found) updateBackToBottomVisibility();
    return found;
  }

  // Resolve only events from the currently loaded view. IDs are opaque and
  // are compared as values, never interpolated into selectors or routes.
  function locateEvent(target) {
    if (!projection || !target) return false;
    const { session, store, segments } = projection;
    if (!store.bindingReady || store.activeKey !== session.key) return false;
    const { callId, fileIndex } = target;
    if (fileIndex != null && (callId || target.seq == null || !Number.isSafeInteger(fileIndex) || fileIndex < 0)) return false;
    const match = findTimelineEvent(segments, target);
    let node;
    if (match) {
      const { segment, step, index } = match;
      if (step) {
        const groupKey = `${session.key}:${segment.id}`;
        const pageChanged = segment.steps.length > stepsPerPage &&
          setStepPage(segment, Math.floor(segment.steps.indexOf(step) / stepsPerPage) * stepsPerPage);
        const openGroup = segment.steps.length > 1 && !(store.expandedGroups.get(groupKey) ?? !defaultCollapsed(segment));
        if (openGroup) callbacks.onToggleGroupSteps?.(groupKey, true);
        const stepKey = `${session.key}:${step.id}`;
        const openStep = step.hasDetail && !store.expandedSteps.get(stepKey);
        if (openStep) callbacks.onToggleStep?.(stepKey, true);
        if (pageChanged || openGroup || openStep) historyWindow.refresh(false);
      } else if (segment.type === 'file-changes') {
        if (!featureEnabled(session, 'changes.summary')) return false;
        const key = `${session.key}:${segment.seq}`;
        const entry = store.changesCache.get(key);
        if (fileIndex != null && (entry?.availability !== 'available' || !entry.data?.files?.[fileIndex])) return false;
        if (!store.expandedChanges.get(key)) {
          callbacks.onToggleChangesCard?.(key, true);
          historyWindow.refresh(false);
        }
        if (fileIndex != null) {
          const file = entry.data.files[fileIndex];
          if (!file.binary && !file.oversized && featureEnabled(session, 'changes.diff') &&
              (!store.expandedChangeFiles.get(`${key}:${fileIndex}`) || !entry.diffs?.has(fileIndex))) {
            callbacks.onToggleChangeFileDiff?.(session.key, segment.seq, fileIndex, true);
          }
        }
      }
      node = historyWindow.segmentTarget(index);
      if (node && step) node = [...node.querySelectorAll('[data-step-id]')].find(row => row.dataset.stepId === step.id);
      if (node && fileIndex != null) node = node.querySelector(`[data-change-index="${fileIndex}"]`);
    } else if (callId) {
      node = [...liveHostEl.querySelectorAll('[data-live-call-id]')].find(row => row.dataset.liveCallId === callId);
    }
    if (!node) return false;
    const offset = node.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    scrollEl.scrollTo({ top: scrollEl.scrollTop + offset - 24, behavior: 'instant' });
    updateBackToBottomVisibility();
    reveal(node, 'translateY(4px)', true);
    return true;
  }

  function disconnect() {
    rememberPosition();
    if (indexFrame != null) cancelAnimationFrame(indexFrame);
    timelineObserver.disconnect();
    historyWindow.disconnect();
  }

  return {
    element: timeline, update: updateTimeline, disconnect,
    dismiss: turnNavigation.dismiss, scrollToBottom, locateMessage, locateEvent,
    get pinned() { return stickyBottom; },
    get gapCount() { return projection?.diagnosticsGaps.length ?? 0; },
    afterLayout(switchingSession) {
      if (switchingSession) reveal(scrollEl, 'translateY(5px)', true);
      applyScrollAfterTimelineUpdate();
    },
  };
}
