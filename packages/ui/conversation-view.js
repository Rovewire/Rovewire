import { sendMode, occupancyLabels, occupancyNotice, occupancyHint, occupancyCompactHint } from './session-stream.js';
import { attachmentDetails, IMAGE_INPUT_DISABLED } from './attachments.js';
/**
 * Decoupled Conversation Detail & Floating Composer View (R3).
 *
 * Strictly decoupled from `sidebar-view.js` so narrow/mobile viewports can drill
 * down from full-screen list <-> full-screen conversation via `onBackToList`.
 */
import { el, reveal, toggleDisclosure, retirePanel } from './dom.js';
import {
  agentIcon,
  agentKind,
  alertIcon,
  arrowDownIcon,
  backIcon,
  checkIcon,
  chevronIcon,
  closeIcon,
  diffIcon,
  lockIcon,
  modelIcon,
  plusIcon,
  refreshIcon,
  rovewireMark,
  sendIcon,
  shieldIcon,
  sidePanelIcon,
  sparkIcon,
  stopIcon,
  terminalIcon,
} from './icons.js';
import { createMessageMedia, renderMarkdown } from './markdown.js';
import { buildTimelineSegments, buildTurnIndex, extractLiveDrafts, historyPages } from './timeline-model.js';
import { createSessionLauncher } from './session-launcher.js';
import { createConversationTabs, diagnosticsView } from './diagnostics-drawer.js';
import {
  activeSessionHint, canListSessionModels, canSwitchSessionModel, emptyConversationText,
  forkOriginLabel, hasUserEcho, hostLabel, modelPickerState, resolveModelDisplay,
  resolveWorkspaceName, sessionTitle,
} from './state.js';

/**
 * Renders unified diff text with subtle color-coded added/removed/hunk lines.
 */
function renderDiffBlock(diffText) {
  const lines = String(diffText || '').replace(/\r\n?/g, '\n').split('\n');
  return el(
    'div',
    { class: 'diff-code-view' },
    ...lines.map((line) => {
      let cls = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---')) cls += ' is-meta';
      else if (line.startsWith('@@')) cls += ' is-hunk';
      else if (line.startsWith('+')) cls += ' is-add';
      else if (line.startsWith('-')) cls += ' is-del';
      return el('div', { class: cls, text: line || ' ' });
    })
  );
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

// The gateway already pages records. Group long, loaded histories into
// separate DOM pages so off-screen Markdown, tool details and media stay cold.
function createHistoryWindow(scroller, host, onLayout) {
  let turns = [];
  let pages = [];
  let owners = [];
  let sessionKey;
  let renderPage;
  const observed = new Map();

  function mount(page) {
    if (!page.targets) {
      page.box.style.removeProperty('height');
      page.box.replaceChildren(...renderPage(page));
      page.targets = page.box.querySelectorAll(':scope > .turn-user');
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

  // Materializing an earlier page can change its estimated height. Keep
  // the page touching the top of the viewport at the same screen position.
  const observer = new IntersectionObserver(entries => {
    const top = scroller.getBoundingClientRect().top;
    const anchor = pages.find(p => p.box.getBoundingClientRect().bottom > top);
    const before = anchor?.box.getBoundingClientRect().top;
    const atEnd = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
    let changed = false;
    for (const entry of entries) {
      const page = observed.get(entry.target);
      if (!page) continue;
      if (entry.isIntersecting && !page.targets) {
        mount(page);
        changed = true;
      } else if (!entry.isIntersecting && page.targets && !page.box.contains(document.activeElement)) {
        page.box.style.height = page.box.getBoundingClientRect().height + 'px';
        page.box.replaceChildren();
        page.targets = null;
      }
    }
    if (!changed) return;
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor) scroller.scrollTop += anchor.box.getBoundingClientRect().top - before;
    onLayout();
  }, { root: scroller, rootMargin: '700px 0px' });

  function update(key, segments, next, pinned, render) {
    const same = key === sessionKey;
    const heights = new Map();
    const visible = new Set();
    let anchor;
    const top = scroller.getBoundingClientRect().top;
    if (same) {
      for (const page of pages) {
        const id = turns[page.first]?.id;
        if (page.box !== host) heights.set(id, page.box.getBoundingClientRect().height);
        if (!page.targets || pinned) continue;
        visible.add(id);
        if (anchor || page.box.getBoundingClientRect().bottom < top) continue;
        let i = 0;
        while (i + 1 < page.count && position(page.first + i + 1) <= top) i++;
        if (page.count) anchor = { id: turns[page.first + i].id, y: position(page.first + i) };
      }
    }
    observer.disconnect();
    observed.clear();
    sessionKey = key;
    turns = next;
    renderPage = p => render(segments.slice(p.start, p.end), p.first === 0);
    const index = anchor ? turns.findIndex(t => t.id === anchor.id) : -1;
    if (turns.length <= 36) {
      host.replaceChildren(...render(segments, true));
      pages = [{ first: 0, count: turns.length, box: host, targets: host.querySelectorAll(':scope > .turn-user') }];
    } else {
      pages = historyPages(segments);
      for (const page of pages) {
        const id = turns[page.first].id;
        page.box = el('div', { class: 'history-page' });
        if ((pinned && page === pages.at(-1)) || visible.has(id) ||
            (index >= page.first && index < page.first + page.count)) {
          mount(page);
        } else {
          page.box.style.height = (heights.get(id) || page.count * 190) + 'px';
        }
        observed.set(page.box, page);
        observer.observe(page.box);
      }
      host.replaceChildren(...observed.keys());
    }
    owners = pages.flatMap(page => Array(page.count).fill(page));
    if (index >= 0) scroller.scrollTop += position(index) - anchor.y;
  }

  return { update, target, position, get paged() { return pages.length > 1; }, disconnect: () => observer.disconnect() };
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

  function dismiss() {
    preview.hidden = true;
    previewing = undefined;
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

  // Keep the tab stop and the focused button mounted when the index scrolls.
  function paint(refresh = false) {
    if (rail.hidden) return;
    const first = Math.max(0, Math.floor(rail.scrollTop / pitch) - 6);
    const end = Math.min(turns.length, Math.ceil((rail.scrollTop + rail.clientHeight) / pitch) + 6);
    for (const [i, mark] of marks) {
      if (i >= turns.length || ((i < first || i >= end) && i !== current && mark !== document.activeElement)) {
        if (previewing === i) dismiss();
        mark.remove();
        marks.delete(i);
      }
    }
    function ensure(i) {
      const existed = marks.has(i);
      const mark = marks.get(i) || makeMark(i);
      if (!existed || refresh) {
        mark.setAttribute('aria-label', '第 ' + (i + 1) + ' 轮，' + turns[i].prompt);
        mark.setAttribute('aria-description', turns[i].reply || '暂无回复');
      }
      if (!existed) {
        marks.set(i, mark);
        mark.style.setProperty('--mark-index', i);
        rail.append(mark);
      }
    }
    for (let i = first; i < end; i++) ensure(i);
    if (current >= 0) ensure(current);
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

  function sync() {
    const height = rail.parentElement.clientHeight;
    const bottom = scroller.scrollHeight - scroller.clientHeight;
    rail.hidden = !turns.length || (turns.length === 1 && bottom < 48);
    if (rail.hidden || !height) return dismiss();

    if (picked && Math.abs(scroller.scrollTop - picked.top) > 1) picked = undefined;
    let index = turns.length - 1;
    if (picked) index = picked.index;
    else if (bottom - scroller.scrollTop > 1) {
      const anchor = scroller.getBoundingClientRect().top + Math.min(72, height / 5);
      let lo = 0;
      let hi = index;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (history.position(mid) > anchor) hi = mid - 1;
        else lo = mid;
      }
      index = lo;
    }
    if (current === index && marks.has(index)) return;
    const previous = marks.get(current);
    if (previous) {
      previous.removeAttribute('aria-current');
      previous.tabIndex = -1;
    }
    current = index;
    if (previewing === undefined && !rail.matches(':hover')) revealMark(index);
    else paint();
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
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.querySelector('.user-bubble')?.animate?.([
        { backgroundColor: 'var(--accent-soft)' },
        { backgroundColor: 'var(--surface-user-bubble)' },
      ], 700);
    }
  }

  function locate(cursor, ordinal) {
    const index = cursor ? turns.findIndex(t => t.cursor === cursor) : ordinal - 1;
    if (!turns[index]?.cursor) return null;
    jump(index);
    return turns[index].cursor;
  }

  function makeMark(index) {
    return el('button', {
      type: 'button', class: 'turn-mark', tabindex: '-1',
      onpointerenter: event => { if (event.pointerType !== 'touch') show(index); },
      onpointerleave: dismiss,
      onfocus: event => {
        if (!event.currentTarget.matches(':focus-visible')) return;
        revealMark(index);
        show(index);
      },
      onblur: dismiss,
      onclick: () => {
        jump(index);
        onPick?.(turns[index].cursor);
      },
      onkeydown: event => {
        if (event.key === 'Escape' && !preview.hidden) {
          event.preventDefault();
          dismiss();
          return;
        }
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
    if (turns.length !== next.length) picked = undefined;
    if (sessionKey !== key || turns.some((turn, i) => turn.id !== next[i]?.id)) {
      dismiss();
      sessionKey = key;
      picked = undefined;
      current = -1;
      marks.clear();
      rail.replaceChildren();
    }
    turns = next;
    rail.style.setProperty('--mark-count', turns.length);
    sync();
    paint(true);
    if (previewing !== undefined) show(previewing);
  }

  return { rail, preview, update, sync, dismiss, resize, locate };
}

export function createConversationView(rootEl, callbacks) {
  const mediaView = createMessageMedia(rootEl, callbacks.mediaReader);
  let stageMounted = false;
  let headerHostEl = null;
  let conversationTabs;
  let scrollEl = null;
  let historyHostEl = null;
  let historyWindow;
  let liveHostEl = null;
  let outgoingHostEl = null;
  let steeringHostEl = null;
  let projection = null;
  let backToBottomEl = null;
  let turnNavigation;
  let dockCardsHostEl = null;
  let composerHostEl = null;
  let textareaEl = null;
  let stickyBottom = true;
  let lastScrollTop = 0;
  let composerObserver;
  let modelScroll = 0;
  let effortScroll = 0;
  let effortOwner;
  let timelineObserver;
  let lastRenderedSessionKey = null;
  let lastHistorySig = '';
  let lastLiveSig = '';

  function updateBackToBottomVisibility() {
    if (!scrollEl || !backToBottomEl) return;
    lastScrollTop = scrollEl.scrollTop;
    const distance = scrollEl.scrollHeight - lastScrollTop - scrollEl.clientHeight;
    stickyBottom = distance < 48;
    backToBottomEl.inert = stickyBottom;
    backToBottomEl.classList.toggle('is-visible', !stickyBottom);
    turnNavigation.sync();
  }

  function scrollToBottom(smooth = false) {
    if (!scrollEl) return;
    // A long animated scroll would mount every intervening page and its
    // changing height could interrupt the browser's animation.
    if (historyWindow.paged) smooth = false;
    stickyBottom = true;
    scrollEl.scrollTo({
      top: scrollEl.scrollHeight,
      behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
    });
    if (!smooth) updateBackToBottomVisibility();
  }

  function placeModelMenu(panel, trigger, bar) {
    const gap = 8;
    const minLevelsWidth = 112;
    // Measure relative to the pane so its entrance animation cancels out.
    const pane = rootEl.getBoundingClientRect();
    const edge = Math.min(trigger.getBoundingClientRect().right, pane.right - gap);
    const roomRight = pane.right - edge - 2 * gap;
    const openLeft = panel.classList.contains('has-levels') && roomRight < minLevelsWidth;
    // Keep the model list anchored even when the level list opens or closes.
    const roomLeft = edge - pane.left - 2 * gap;
    const maxWidth = openLeft ? roomLeft - Math.min(minLevelsWidth, roomLeft / 2) : edge - pane.left - gap;
    panel.style.right = (bar.getBoundingClientRect().right - edge) + 'px';
    panel.style.maxWidth = Math.max(0, maxWidth) + 'px';
    panel.style.transformOrigin = 'right bottom';

    const levels = panel.querySelector('.model-levels');
    if (levels) {
      const available = openLeft ? 'calc(' + roomLeft + 'px - 100%)' : roomRight + 'px';
      panel.style.setProperty('--effort-width', 'min(190px, ' + available + ')');
      levels.style.left = openLeft ? 'auto' : '';
      levels.style.right = openLeft ? 'calc(100% + ' + gap + 'px)' : '';
    }
  }

  // The empty flex slot measures the real space between the tools. It stays
  // mounted in both layouts so wrapping never feeds back into the threshold.
  function sizeComposer(animate = false) {
    const ta = textareaEl;
    if (!ta?.isConnected) return;
    const box = ta.parentElement;
    const slot = box.querySelector('.composer-space');
    const width = slot.clientWidth;
    const top = box.getBoundingClientRect().top;
    const previousScroll = ta.scrollTop;
    const probe = slot.firstChild;
    const singleLine = !ta.value.includes('\n') && ta.value.length < 1024;
    probe.textContent = singleLine ? ta.value : '';
    const compact = singleLine && width >= 84 && probe.scrollWidth + 10 <= width &&
      !box.querySelector('.composer-chips');
    box.classList.toggle('is-compact', compact);
    ta.placeholder = compact ? (ta.dataset.shortHint || '输入消息') : ta.dataset.hint;
    ta.style.left = compact ? `${slot.getBoundingClientRect().left - box.getBoundingClientRect().left}px` : '';
    ta.style.width = compact ? `${width}px` : '';
    ta.style.height = 'auto';
    if (!compact) ta.style.height = `${ta.scrollHeight}px`;
    ta.scrollTop = previousScroll;
    const panel = box.querySelector('.composer-bar .popover-panel');
    if (panel) {
      // Menus share the bar as their offset parent. Follow the actual button
      // after a wrap, viewport change or a change in the model name.
      const trigger = panel.previousElementSibling;
      const bar = panel.offsetParent;
      if (bar && trigger) {
        if (panel.classList.contains('model-popover')) {
          placeModelMenu(panel, trigger, bar);
        } else {
          const edge = trigger.offsetLeft + trigger.offsetWidth;
          const left = Math.max(0, Math.min(edge + 8, bar.clientWidth) - panel.offsetWidth);
          panel.style.left = left + 'px';
          panel.style.transformOrigin = (edge - trigger.offsetWidth / 2 - left) + 'px bottom';
        }
        panel.style.bottom = (bar.clientHeight - trigger.offsetTop + 14) + 'px';
      }
    }
    if (animate) {
      const dy = top - box.getBoundingClientRect().top;
      if (dy) {
        reveal(ta, `translateY(${Math.sign(dy) * Math.min(8, Math.abs(dy))}px)`, true);
      }
    }
    if (stickyBottom) scrollToBottom();
  }

  function retryButton(notice) {
    return notice?.retry && el('button', { type: 'button', class: 'btn-secondary compact', text: '重试', onclick: notice.retry });
  }

  let launcher;
  function renderEmptyStage(store) {
    if (!launcher) {
      launcher = createSessionLauncher(callbacks, { startPage: true });
      rootEl.replaceChildren(el('div', { class: 'empty-stage' },
        el('button', {
          type: 'button', class: 'btn-ghost icon-only compact mobile-back-btn start-back',
          title: '返回会话列表', 'aria-label': '返回会话列表', onclick: () => callbacks.onBackToList?.(),
        }, backIcon(19)),
        el('div', { class: 'launch-panel' },
          el('div', { class: 'launch-heading' }, launcher.back, rovewireMark(34), el('h1', {}, launcher.title)),
          launcher.root)));
    }
    launcher.render(store);
    const panel = launcher.root.parentElement;
    panel.querySelector('.launch-notice')?.remove();
    if (store.notice) panel.append(el('div', {
      class: 'launch-message launch-notice',
      role: store.notice.kind === 'error' ? 'alert' : 'status',
      text: store.notice.text,
    }, retryButton(store.notice)));
  }

  function renderStepRow(step, store, sessionKey) {
    const stepKey = `${sessionKey}:${step.id}`;
    const isExpanded = Boolean(store.expandedSteps.get(stepKey));

    const stepIcon = step.kind === 'thinking'
      ? sparkIcon(13)
      : terminalIcon(13);

    const statusCls = step.status === 'failed' || step.status === 'error'
      ? 'is-error'
      : ['running', 'proposed', 'accepted', 'queued', 'pending'].includes(String(step.status))
        ? 'is-running'
        : 'is-done';

    const durationBadge = step.durationMs != null
      ? el('span', { class: 'process-step-duration', text: `${step.durationMs}ms` })
      : null;

    // Three-state honest expandability: ONLY clickable when real available detail exists!
    if (!step.hasDetail) {
      return el(
        'div',
        {
          class: `process-step is-static ${statusCls}`,
          'data-step-kind': step.kind,
          'data-tool-name': step.name || '',
        },
        el('span', { class: 'process-step-icon' }, stepIcon),
        el('span', { class: 'process-step-label', text: step.summary }),
        step.restrictedReason
          ? el('span', { class: 'process-step-note', text: `· ${step.restrictedReason}` })
          : null,
        durationBadge,
        step.status === 'failed' || step.status === 'error'
          ? el('span', { class: 'process-step-status is-error', text: '失败' })
          : ['running', 'proposed', 'pending'].includes(String(step.status))
            ? el('span', { class: 'process-step-status is-running', text: '运行中…' })
            : null
      );
    }

    const toggleBtn = el(
      'button',
      {
        class: `process-step is-expandable ${statusCls}${isExpanded ? ' is-open' : ''}`,
        type: 'button',
        'aria-expanded': String(isExpanded),
        'data-step-kind': step.kind,
        'data-tool-name': step.name || '',
        'data-call-id': step.callId || '',
        onclick: e => toggleDisclosure(e.currentTarget, scrollEl, () => callbacks.onToggleStep?.(stepKey, !isExpanded)),
      },
      chevronIcon(12, isExpanded ? 'is-open' : ''),
      el('span', { class: 'process-step-icon' }, stepIcon),
      el('span', { class: 'process-step-label', text: step.summary }),
      durationBadge,
      step.status === 'failed' || step.status === 'error'
        ? el('span', { class: 'process-step-status is-error', text: '失败' })
        : ['running', 'proposed', 'pending'].includes(String(step.status))
          ? el('span', { class: 'process-step-status is-running', text: '运行中…' })
          : null
    );

    if (!isExpanded) return toggleBtn;

    const detailSections = [];

    if (step.kind === 'tool') {
      if (step.commandLine) {
        detailSections.push(
          el('div', { class: 'step-detail-cmd', text: `$ ${step.commandLine}` })
        );
      }
      if (step.argsFormatted) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: '参数 (Arguments)' }),
            el('pre', { class: 'step-detail-pre', text: step.argsFormatted })
          )
        );
      } else if (step.argumentsState === 'restricted') {
        detailSections.push(el('div', { class: 'step-detail-note', text: '入参受当前权限策略限制，未公开' }));
      }

      if (step.piDetails?.diff) {
        const lineNote = step.piDetails.firstChangedLine != null
          ? `（首变更行 L${step.piDetails.firstChangedLine}）`
          : '';
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: `变更差异 Diff${lineNote}` }),
            renderDiffBlock(step.piDetails.diff)
          )
        );
      }

      if (step.output) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section' },
            el('div', { class: 'step-detail-sublabel', text: '输出 (Output)' }),
            el('pre', { class: 'step-detail-pre', text: step.output })
          )
        );
      }

      if (step.piDetails?.metaNotes?.length) {
        detailSections.push(
          el('div', { class: 'step-detail-note', text: step.piDetails.metaNotes.join(' · ') })
        );
      }

      if (step.errorText) {
        detailSections.push(
          el(
            'div',
            { class: 'step-detail-section is-error-block' },
            el('div', { class: 'step-detail-sublabel is-error', text: '错误 (Error)' }),
            el('pre', { class: 'step-detail-pre is-error', text: step.errorText })
          )
        );
      }

      if (step.availability === 'restricted') {
        detailSections.push(el('div', { class: 'step-detail-note', text: '输出结果受当前权限策略限制，未公开' }));
      }
    } else if (step.detail) {
      detailSections.push(el('pre', { class: 'step-detail-pre', text: step.detail }));
    }

    const boxTitle = step.kind === 'thinking'
      ? '思考过程'
      : step.isShell
        ? `Shell · ${step.name}`
        : step.kind === 'command'
          ? '宿主命令'
          : step.name || '工具详情';

    const footText = step.status === 'failed' || step.status === 'error'
      ? '✕ 失败'
      : ['running', 'proposed', 'pending'].includes(String(step.status))
        ? '● 运行中'
        : '✓ 成功';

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
          el('span', { class: `step-detail-status ${statusCls}`, text: footText })
        )
      )
    );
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
    const manual = store.expandedGroups.get(groupKey);
    const collapsed = manual !== undefined ? !manual : group.autoCollapsed;

    const summaryBtn = el(
      'button',
      {
        class: `process-group-summary${collapsed ? '' : ' is-open'}${group.hasError ? ' is-error' : ''}${group.isActive ? ' is-active' : ''}`,
        type: 'button',
        'aria-expanded': String(!collapsed),
        onclick: e => toggleDisclosure(e.currentTarget, scrollEl, () => callbacks.onToggleGroupSteps?.(groupKey, collapsed)),
      },
      chevronIcon(12, collapsed ? '' : 'is-open'),
      el('span', { class: 'process-group-text', text: group.summary }),
      group.isActive ? el('span', { class: 'status-dot is-running inline' }) : null,
      group.hasError ? el('span', { class: 'process-step-status is-error', text: '含失败步骤' }) : null
    );

    const children = collapsed
      ? null
      : el(
          'div',
          { class: 'process-group-steps' },
          ...group.steps.map((s) => renderStepRow(s, store, sessionKey))
        );

    return el('div', { class: 'process-layer' }, summaryBtn, children);
  }

  function renderTurnChangesSegment(seg, session, store) {
    const changeKey = `${session.key}:${seg.seq}`;
    const entry = store.changesCache.get(changeKey);

    if (!session.features.includes('changes.summary')) return el('span',{text:'未授权查看变更'});
    if (!entry) {
      queueMicrotask(() => callbacks.onFetchChangesSummary?.(session.key, seg.seq));
    }

    if (!entry || entry.loading) {
      return el(
        'div',
        { class: 'file-changes-card is-loading', 'data-changes-seq': String(seg.seq) },
        el(
          'div',
          { class: 'file-changes-head-row' },
          diffIcon(13),
          el('span', { text: '正在加载本轮文件变更摘要…' })
        )
      );
    }

    if (entry.availability === 'unavailable') {
      return el(
        'div',
        { class: 'file-changes-card is-unavailable', 'data-changes-seq': String(seg.seq) },
        el(
          'div',
          { class: 'file-changes-head-row' },
          diffIcon(13),
          el('span', { text: '临时变更摘要已随会话释放不可用' })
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
          el('span', { text: `无法读取变更摘要：${entry.error}` })
        )
      );
    }

    const data = entry.data;
    const files = Array.isArray(data?.files) ? data.files : [];
    if (!files.length) return null;

    const isOpen = Boolean(store.expandedChanges.get(changeKey));
    const totalAdded = Number(data.added || 0);
    const totalDeleted = Number(data.deleted || 0);

    const headBtn = el(
      'button',
      {
        class: `file-changes-toggle${isOpen ? ' is-open' : ''}`,
        type: 'button',
        'aria-expanded': String(isOpen),
        'data-changes-seq': String(seg.seq),
        onclick: e => toggleDisclosure(e.currentTarget, scrollEl, () => callbacks.onToggleChangesCard?.(changeKey, !isOpen)),
      },
      el(
        'span',
        { class: 'file-changes-title' },
        chevronIcon(12, isOpen ? 'is-open' : ''),
        diffIcon(13),
        el('span', { text: `${files.length} files changed` })
      ),
      el(
        'span',
        { class: 'file-changes-diff' },
        el('span', { class: 'diff-add', text: `+${totalAdded}` }),
        el('span', { class: 'diff-del', text: `-${totalDeleted}` })
      )
    );

    if (!isOpen) {
      return el('div', { class: 'file-changes-card', 'data-changes-seq': String(seg.seq) }, headBtn);
    }

    const fileRows = files.map((f, idx) => {
      const fileKey = `${changeKey}:${idx}`;
      const diffOpen = Boolean(store.expandedChangeFiles.get(fileKey));
      const diffEntry = entry.diffs?.get(idx);
      const displayPath = f.display || f.path || `file-${idx}`;
      const shortName = displayPath.split(/[\\/]/).pop() || displayPath;
      const showSubPath = displayPath !== shortName;

      let diffPanel = null;
      if (diffOpen) {
        if (!diffEntry || diffEntry.loading) {
          diffPanel = el('div', { class: 'file-diff-note', text: '正在加载单文件 diff…' });
        } else if (diffEntry.availability === 'unavailable') {
          diffPanel = el('div', { class: 'file-diff-note', text: '临时变更 diff 已随会话释放不可用' });
        } else if (diffEntry.error) {
          diffPanel = el('div', { class: 'file-diff-note is-error', text: diffEntry.error });
        } else {
          const unified = diffEntry.data?.diff || formatHunksAsUnifiedDiff(diffEntry.data);
          diffPanel = unified
            ? el('div', { class: 'file-diff-wrap' }, renderDiffBlock(unified))
            : el('div', { class: 'file-diff-note', text: '该文件无可展示的文本 diff（可能为空变更或二进制文件）' });
        }
      }

      return el(
        'li',
        { class: 'file-changes-item-wrap' },
        el(
          'button',
          {
            class: `file-changes-item-btn${diffOpen ? ' is-open' : ''}`,
            type: 'button',
            'aria-expanded': String(diffOpen),
            'data-change-index': String(idx),
            onclick: e => toggleDisclosure(e.currentTarget, scrollEl, () => callbacks.onToggleChangeFileDiff?.(session.key, seg.seq, idx, !diffOpen)),
          },
          el(
            'span',
            { class: 'file-changes-name-group' },
            chevronIcon(11, diffOpen ? 'is-open' : ''),
            el('span', { class: 'file-changes-short', text: shortName }),
            showSubPath ? el('span', { class: 'file-changes-subpath', text: displayPath }) : null
          ),
          f.binary
            ? el('span', { class: 'file-changes-meta', text: 'binary' })
            : f.oversized
              ? el('span', { class: 'file-changes-meta', text: 'oversized' })
              : el(
                  'span',
                  { class: 'file-changes-diff' },
                  el('span', { class: 'diff-add', text: `+${f.added || 0}` }),
                  el('span', { class: 'diff-del', text: `-${f.deleted || 0}` })
                )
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

  function computeHistorySignature(session, store, segments, hasLiveVisible) {
    const key = session.key;
    const prefix = `${key}:`;
    const segParts = segments.map((seg) => {
      if (seg.type === 'user') return `u:${seg.cursor}:${seg.text?.length || 0}:${seg.media?.length || 0}`;
      if (seg.type === 'turn-outcome') return `t:${seg.cursor}:${seg.status}:${seg.text}`;
      if (seg.type === 'assistant') return `a:${seg.cursor}:${seg.text?.length || 0}:${seg.media?.length || 0}`;
      if (seg.type === 'file-changes') {
        const changeKey = `${key}:${seg.seq}`;
        const entry = store.changesCache.get(changeKey);
        const diffSig = entry?.diffs
          ? [...entry.diffs.entries()].map(([i, d]) => `${i}:${d.loading ? 1 : 0}:${d.availability || ''}:${d.error || ''}`).join(',')
          : '';
        return `c:${seg.seq}:${entry?.loading ? 1 : 0}:${entry?.availability || ''}:${entry?.data?.files?.length || 0}:${entry?.error || ''}:${diffSig}`;
      }
      if (seg.type === 'process-group') {
        const stepsSig = seg.steps
          .map((s) => `${s.id}:${s.status}:${s.hasDetail ? 1 : 0}:${s.output?.length || 0}:${s.detail?.length || 0}:${s.durationMs ?? ''}`)
          .join(',');
        return `g:${seg.id}:${seg.autoCollapsed ? 1 : 0}:${seg.isActive ? 1 : 0}:${stepsSig}`;
      }
      return seg.type;
    });

    const expParts = [];
    for (const [k, v] of store.expandedSteps) if (k.startsWith(prefix) && v) expParts.push(`s:${k}`);
    for (const [k, v] of store.expandedGroups) if (k.startsWith(prefix)) expParts.push(`g:${k}=${v ? 1 : 0}`);
    for (const [k, v] of store.expandedChanges) if (k.startsWith(prefix) && v) expParts.push(`c:${k}`);
    for (const [k, v] of store.expandedChangeFiles) if (k.startsWith(prefix) && v) expParts.push(`f:${k}`);

    const emptyFlag = !segments.length && !hasLiveVisible ? emptyConversationText(session, store) : 'nonempty';
    return [
      key,
      session.hasMore ? 1 : 0,
      store.loadingHistory?.key === key ? 1 : 0,
      session.mode || '',
      store.bindingReady ? 1 : 0,
      canSwitchSessionModel(session) ? 1 : 0,
      session.features?.includes('resource.read') ? 1 : 0,
      session.capabilities?.operations?.['resource.read']?.enabled === false ? 0 : 1,
      session.capabilities?.changes === false ? 0 : 1,
      emptyFlag,
      segParts.join('|'),
      expParts.join('|'),
    ].join('#');
  }

  function computeLiveSignature(live) {
    if (!live.visible) return 'hidden';
    const toolsSig = live.liveTools
      .map((t) => `${t.callId}:${t.name}:${t.phase}:${t.status}:${t.durationMs ?? ''}`)
      .join(',');
    const phSig = live.toolPlaceholders
      .map((p) => `${p.callId}:${p.name}:${p.status}`)
      .join(',');
    return [
      live.waitingForFirstChunk ? 'wait' : 'data',
      live.reasoning,
      live.text,
      toolsSig,
      phSig,
    ].join('\x1f');
  }

  function userBubble(text, attachments, status) {
    return el('div', { class: 'turn-user' },
      attachments,
      text || status || !attachments ? el('div', { class: 'user-bubble' },
        text ? el('div', { class: 'user-bubble-text', text }) : null,
        status ? el('div', { class: 'send-status', role: 'status', text: status }) : null
      ) : null
    );
  }

  function renderHistoryNodes(session, store, segments, hasLiveVisible, firstPage) {
    const nodes = [];

    if (firstPage && session.hasMore) {
      nodes.push(
        el(
          'div',
          { class: 'older-history-bar' },
          el('button', {
            id: 'load-older-btn',
            class: 'btn-ghost compact',
            type: 'button',
            disabled: store.loadingHistory?.key === session.key,
            text: store.loadingHistory?.key === session.key ? '正在加载更早历史…' : '加载更早历史',
            onclick: () => callbacks.onLoadOlder?.(),
          })
        )
      );
    }

    for (const seg of segments) {
      if (seg.type === 'user') {
        nodes.push(userBubble(seg.text, mediaView.row(session, store, seg.media, 'user')));
      } else if (seg.type === 'turn-outcome') {
        const tone = seg.status === 'failed' ? 'error' : seg.status === 'interrupted' ? 'info' : 'warn';
        nodes.push(el('div', {
          class: `composer-notice is-${tone}`, role: 'status', 'data-turn-status': seg.status, text: seg.text,
        }, seg.switchModel && canSwitchSessionModel(session) && el('button',{
          type:'button',class:'btn-secondary compact',text:'切换模型',
          onclick:event=>{event.stopPropagation();callbacks.onSwitchModel?.(session.key);},
        })));
      } else if (seg.type === 'process-group') {
        nodes.push(renderProcessGroup(seg, store, session.key));
      } else if (seg.type === 'file-changes') {
        const card = renderTurnChangesSegment(seg, session, store);
        if (card) nodes.push(card);
      } else if (seg.type === 'assistant') {
        // Formal prose: NEVER collapsed, NEVER reordered, high-contrast Markdown!
        const proseEl = el('div', { class: 'assistant-prose md-body' });
        proseEl.append(renderMarkdown(seg.text));
        nodes.push(
          el(
            'article',
            { class: 'turn-assistant' },
            seg.text ? proseEl : null,
            mediaView.row(session, store, seg.media, 'assistant')
          )
        );
      }
    }

    if (!nodes.length && !hasLiveVisible) {
      nodes.push(
        el(
          'div',
          { class: 'timeline-empty' },
          agentIcon(hostLabel(session.host, store.status), 28, { announce: true }),
          el('p', { text: emptyConversationText(session, store) })
        )
      );
    }

    return nodes;
  }

  function renderLiveNodes(live) {
    if (!live.visible) return [];
    const liveChildren = [];
    if (live.reasoning) {
      liveChildren.push(
        el(
          'div',
          { class: 'process-layer live-thinking' },
          el(
            'div',
            { class: 'process-step is-static is-running' },
            el('span', { class: 'process-step-icon' }, sparkIcon(13)),
            el('span', { class: 'process-step-label', text: '正在思考…' })
          ),
          el('div', { class: 'live-thinking-text', text: live.reasoning })
        )
      );
    }

    // Render deduplicated SSE liveTools
    for (const lt of live.liveTools) {
      const isDone = lt.phase === 'tool_execution_end' || lt.status === 'completed' || lt.status === 'error' || lt.status === 'failed';
      const isErr = lt.status === 'error' || lt.status === 'failed';
      liveChildren.push(
        el(
          'div',
          { class: 'process-layer', 'data-live-call-id': lt.callId },
          el(
            'div',
            { class: `process-step is-static ${isErr ? 'is-error' : isDone ? 'is-done' : 'is-running'}` },
            el('span', { class: 'process-step-icon' }, terminalIcon(13)),
            el('span', { class: 'process-step-label', text: `${isDone ? '已执行' : '正在执行'} · ${lt.name}` }),
            lt.durationMs != null ? el('span', { class: 'process-step-duration', text: `${lt.durationMs}ms` }) : null,
            !isDone ? el('span', { class: 'status-dot is-running inline' }) : null
          )
        )
      );
    }

    if (!live.liveTools.length && live.toolPlaceholders.length) {
      for (const tp of live.toolPlaceholders) {
        liveChildren.push(
          el(
            'div',
            { class: 'process-layer' },
            el(
              'div',
              { class: 'process-step is-static is-running' },
              el('span', { class: 'process-step-icon' }, terminalIcon(13)),
              el('span', { class: 'process-step-label', text: `调用工具 · ${tp.name}` }),
              el('span', { class: 'status-dot is-running inline' })
            )
          )
        );
      }
    }

    if (live.text) {
      const mdHost = el('div', { class: 'assistant-prose md-body is-streaming' });
      mdHost.append(renderMarkdown(live.text));
      liveChildren.push(mdHost);
    } else if (live.waitingForFirstChunk) {
      liveChildren.push(el('div', { class: 'live-waiting', role: 'status', text: '等待回复…' }));
    }
    return [el('div', { class: 'turn-assistant is-live', id: 'live-slot' }, ...liveChildren)];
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
    if (pending?.mode === 'steer' && !hasUserEcho(session.rows || [], pending)) {
      nodes.push(userBubble(pending.text, null, store.sending.has(session.key) ? '发送中…' : '等待确认'));
    }
    steeringHostEl.replaceChildren(...nodes);
  }

  function renderQueueBar(session) {
    const queue = (session.queue || []).filter(item => item.placement !== 'next_step');
    const expired = Array.isArray(session.expiredQueue) ? session.expiredQueue : [];
    const unknownStatus = session.queueStatus === 'unknown';

    if (!queue.length && !expired.length && !unknownStatus) return null;

    const canUpdate = session.mode !== 'read' && session.features?.includes('queue.update');
    const blocks = [];

    if (unknownStatus) {
      blocks.push(
        el(
          'div',
          { class: 'queue-unknown-banner', role: 'alert' },
          alertIcon(13),
          el('span', { class: 'queue-unknown-text', text: '当前无法确认运行时队列状态，发送前请先同步刷新会话。' }),
          el('button', {
            class: 'btn-ghost compact',
            type: 'button',
            text: '立即刷新',
            onclick: () => callbacks.onSyncSession?.(),
          })
        )
      );
    }

    if (queue.length) {
      blocks.push(
        ...queue.map(item => {
          const text = (item.content || []).filter((p) => p.type === 'text').map((p) => p.text).join(' ');
          return el(
            'div',
            { class: 'queue-card-row' },
            el('span', { class: 'queue-placement', text: '后续' }),
            el('span', { class: 'queue-row-text', text: text || '[队列消息]' }),
            canUpdate
              ? el(
                  'div',
                  { class: 'queue-row-actions' },
                  (item.placement === 'next_turn' || item.placement === 'follow_up') &&
                  session.capabilities?.operations?.['queue.update']?.modes?.includes('steer')
                    ? el('button', {
                        class: 'btn-ghost compact',
                        type: 'button',
                        text: '引导',
                        onclick: () => callbacks.onQueueAction?.(session.key, 'steer', item.queue_id),
                      })
                    : null,
                  el('button', {
                    class: 'btn-ghost compact',
                    type: 'button',
                    text: '移除',
                    onclick: () => callbacks.onQueueAction?.(session.key, 'remove', item.queue_id),
                  })
                )
              : null
          );
        })
      );
    }

    if (expired.length) {
      blocks.push(
        el(
          'div',
          { class: 'queue-expired-section' },
          el('div', {
            class: 'queue-expired-head',
            text: `跨重启已失效队列（${expired.length} 条）· 不会自动执行`,
          }),
          ...expired.map((item) => {
            const idPart = item.id ? `#${String(item.id).slice(0, 8)}` : '';
            return el(
              'div',
              { class: 'queue-card-row is-expired' },
              el('span', { class: 'queue-placement is-expired', text: '已失效' }),
              el('span', { class: 'queue-row-text', text: `原运行实例排队消息 ${idPart}（未保留正文，不会自动执行）`.trim() })
            );
          })
        )
      );
    }

    return el('div', { class: 'queue-card', id: 'queue-panel' }, ...blocks);
  }

  function renderQueueConfirmCard(session, store) {
    const qc = store.queueConfirm;
    if (!qc || qc.sessionKey !== session.key) return null;

    return el(
      'div',
      { class: 'interaction-card queue-confirm-card', id: 'queue-confirm-card', role: 'alertdialog', 'aria-label': '确认保留待处理队列' },
      el(
        'div',
        { class: 'interaction-head' },
        el('span', { class: 'status-dot is-warn' }),
        el('span', { class: 'interaction-title', text: '确认保留待处理队列并发送' }),
        el('span', { class: 'interaction-badge', text: `待处理 ${qc.queueCount} 条` })
      ),
      el('div', {
        class: 'interaction-body',
        text: `当前会话暂停前仍有 ${qc.queueCount} 条待处理指令。发送本条新消息后，原队列指令可能按顺序继续执行。确认保留以上队列并发送？`,
      }),
      el(
        'div',
        { class: 'interaction-actions' },
        el('button', {
          id: 'confirm-queue-send-btn',
          class: 'btn-primary',
          type: 'button',
          text: '确认保留队列并发送',
          onclick: () => callbacks.onConfirmQueueSend?.(),
        }),
        el('button', {
          id: 'cancel-queue-send-btn',
          class: 'btn-ghost',
          type: 'button',
          text: '取消',
          onclick: () => callbacks.onCancelQueueSend?.(),
        })
      )
    );
  }

  // Keep in-progress answers across unrelated UI refreshes, but never reuse
  // them for another session or a newer revision of a question.
  const answersByRequest = new Map();

  function renderQuestion(item, session) {
    const questions = item.questions || [];
    if (!questions.length || questions.some(q => q.is_secret)) {
      return el('p', { text: '请在原应用中作答。' });
    }
    const key = JSON.stringify([session.key, item.interaction_id, item.revision]);
    const states = answersByRequest.get(key) || new Map();
    answersByRequest.set(key, states);
    const submit = el('button', {
      class: 'btn-primary answer-submit', type: 'button', text: '提交回答',
      onclick: e => {
        const answers = questions.map(q => {
          const { selected, custom } = states.get(q.id);
          return { id: q.id, selected_ids: [...selected], ...(custom.trim() && { custom: custom.trim() }) };
        });
        callbacks.onRespondInteraction?.(session.key, item, { answers }, e.currentTarget);
      },
    });
    function checkReady() {
      submit.disabled = !questions.every(q => {
        const st = states.get(q.id);
        return st.selected.size || st.custom.trim();
      });
    }
    const blocks = questions.map((q, index) => {
      const st = states.get(q.id) || { selected: new Set(), custom: '' };
      states.set(q.id, st);
      const options = (q.options || []).map(opt => el('label', { class: 'question-option' },
        el('input', {
          type: q.multiple ? 'checkbox' : 'radio', name: key + index, value: opt.id,
          checked: st.selected.has(opt.id),
          onchange: e => {
            if (!q.multiple) {
              st.selected.clear();
              st.custom = '';
              if (custom) custom.value = '';
            }
            if (e.target.checked) st.selected.add(opt.id);
            else st.selected.delete(opt.id);
            checkReady();
          },
        }),
        el('span', { class: 'question-option-text' },
          el('strong', { text: opt.label }),
          opt.description && el('span', { class: 'question-option-desc', text: opt.description }))));
      const custom = q.allow_custom && el('input', {
        class: 'interaction-input', type: 'text', value: st.custom, 'aria-label': '自定义回答',
        placeholder: !options.length ? '输入回答' : q.multiple ? '补充回答' : '或输入其他回答',
        oninput: e => {
          st.custom = e.target.value;
          if (!q.multiple && st.custom.trim()) {
            st.selected.clear();
            for (const option of options) option.querySelector('input').checked = false;
          }
          checkReady();
        },
      });
      const last = index === questions.length - 1;
      return el('fieldset', { class: 'question-block' },
        el('legend', {}, q.header && el('span', { class: 'question-header', text: q.header }),
          el('span', { text: q.text }),
          options.length > 0 && el('span', { class: 'question-kind', text: q.multiple ? '可多选' : '单选' })),
        q.detail && el('div', { class: 'question-detail', text: q.detail }),
        ...options,
        (custom || last) && el('div', { class: 'answer-row' }, custom, last && submit));
    });
    checkReady();
    return el('div', { class: 'interaction-card question-card', 'data-interaction-id': item.interaction_id }, ...blocks);
  }

  function renderInteractions(session, store) {
    const pending = (session.pending || []).filter((item) => !store.answeredInteractions.has(item.interaction_id));
    const keys = new Set(pending.map(item => JSON.stringify([session.key, item.interaction_id, item.revision])));
    for (const key of answersByRequest.keys()) if (!keys.has(key)) answersByRequest.delete(key);
    if (!pending.length) return null;

    const cards = pending.map((item) => {
      const id = item.interaction_id;

      if (['approval','command_approval','file_approval','permissions','elicitation'].includes(item.kind)) {
        const selected = new Set();
        const fields = Object.create(null);
        const labels = {allow_once:'允许一次', allow_session:'本会话允许', decline:'拒绝', cancel:'取消'};
        const action = (text, decision, rule) => el('button', {
          class:'btn-secondary', type:'button', text,
          onclick:event => {
            const answer = {decision};
            if (rule) answer.rule_id = rule.id;
            if (item.permissions && decision.startsWith('allow')) answer.grant_ids = [...selected];
            if (item.form?.fields && decision === 'allow_once') answer.fields = fields;
            callbacks.onRespondInteraction?.(session.key,item,answer,event.currentTarget);
          },
        });
        return el('div',{class:'interaction-card','data-interaction-id':id},
          el('strong',{text:item.form?.message || item.prompt || '等待授权'}),
          item.form?.url && el('p',{text:item.form.url}),
          ...(item.permissions || []).map(g => el('label',{},
            el('input',{type:'checkbox',onchange:ev => ev.target.checked ? selected.add(g.id) : selected.delete(g.id)}),
            g.display)),
          ...(item.form?.fields || []).map(f => {
            const change = ev => {
              const input = ev.target;
              if (!input.value) delete fields[f.id];
              else fields[f.id] = f.type === 'boolean' ? input.value === 'true'
                : ['number','integer'].includes(f.type) ? input.valueAsNumber : input.value;
            };
            const choices = f.type === 'boolean' ? [{id:'true',label:'是'},{id:'false',label:'否'}] : f.choices;
            return el('label',{}, f.label, f.required ? ' *' : '',
              choices ? el('select',{onchange:change},el('option',{value:'',text:'请选择'}),
                ...choices.map(o => el('option',{value:o.id,text:o.label}))) :
              el('input',{class:'interaction-input',type:f.type === 'string' ? 'text' : 'number',
                min:f.min,max:f.max,oninput:change}));
          }),
          el('div',{class:'interaction-actions'}, ...item.available_decisions.flatMap(d =>
            d === 'allow_rule' ? (item.rules || []).map(r => action('应用规则 '+r.display,d,r))
              : labels[d] ? [action(labels[d],d)] : [])));
      }
      if (item.kind === 'question' || item.kind === 'request_user_input') {
        return renderQuestion(item, session);
      }

      if (item.kind === 'confirm') {
        return el(
          'div',
          { class: 'interaction-card', 'data-interaction-id': id },
          el(
            'div',
            { class: 'interaction-head' },
            el('span', { class: 'status-dot is-warn' }),
            el('span', { class: 'interaction-title', text: item.title || '确认操作' }),
            el('span', { class: 'interaction-badge', text: '待确认' })
          ),
          item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
          el(
            'div',
            { class: 'interaction-actions' },
            el('button', {
              class: 'btn-primary',
              type: 'button',
              text: '确认',
              onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: true }, e.currentTarget),
            }),
            el('button', {
              class: 'btn-secondary is-danger-text',
              type: 'button',
              text: '拒绝',
              onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: false }, e.currentTarget),
            }),
            el('button', {
              class: 'btn-ghost',
              type: 'button',
              text: '取消',
              onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
            })
          )
        );
      }

      if (item.kind === 'select') {
        return el(
          'div',
          { class: 'interaction-card', 'data-interaction-id': id },
          el(
            'div',
            { class: 'interaction-head' },
            el('span', { class: 'status-dot is-warn' }),
            el('span', { class: 'interaction-title', text: item.title || '请选择一项' }),
            el('span', { class: 'interaction-badge', text: '待选择' })
          ),
          item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
          el(
            'div',
            { class: 'interaction-actions' },
            ...(item.choices || []).map((c) =>
              el('button', {
                class: 'btn-secondary',
                type: 'button',
                text: c.label,
                onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: c.id }, e.currentTarget),
              })
            ),
            el('button', {
              class: 'btn-ghost',
              type: 'button',
              text: '取消',
              onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
            })
          )
        );
      }

      const field = el(item.kind === 'editor' ? 'textarea' : 'input', {
        class: 'interaction-input',
        value: item.prefill || '',
        placeholder: item.placeholder || '请输入内容…',
        ...(item.kind === 'editor' ? { rows: 3 } : { type: 'text' }),
      });
      if (item.kind === 'editor') field.value = item.prefill || '';
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el(
          'div',
          { class: 'interaction-head' },
          el('span', { class: 'status-dot is-warn' }),
          el('span', { class: 'interaction-title', text: item.title || '请输入内容' }),
          el('span', { class: 'interaction-badge', text: '待输入' })
        ),
        item.reason ? el('div', { class: 'interaction-body', text: item.reason }) : null,
        field,
        el(
          'div',
          { class: 'interaction-actions' },
          el('button', {
            class: 'btn-primary',
            type: 'button',
            text: '提交',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { value: field.value }, e.currentTarget),
          }),
          el('button', {
            class: 'btn-ghost',
            type: 'button',
            text: '取消',
            onclick: (e) => callbacks.onRespondInteraction?.(session.key, item, { decision: 'cancel' }, e.currentTarget),
          })
        )
      );
    });

    return el('div', { class: 'interactions-stack' }, ...cards);
  }

  function renderTrigger(store) {
    const shell = composerHostEl?.querySelector('.composer-shell');
    if (!shell) return;
    const current = shell.querySelector('.trigger-popover');
    const next = renderTriggerMenu(store);
    if (!next) {
      retirePanel(current, document.body);
      if (current?.parentNode === shell) current.remove();
      return;
    }
    if (current) {
      current.replaceChildren(...next.children);
      current.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    } else {
      shell.prepend(next);
    }
  }

  function renderTriggerMenu(store) {
    const tr = store.trigger;
    if (!tr.open) return null;

    const children = [];
    if (tr.note) children.push(el('div', { class: 'trigger-note', text: tr.note }));

    const groups = tr.kind === 'slash'
      ? [
          { key: 'backend', title: '宿主命令' },
          { key: 'local', title: '工作台命令' },
        ]
      : [
          { key: 'file', title: '工作区文件' },
          { key: 'session', title: '工作区会话' },
        ];

    let flatIdx = 0;
    for (const g of groups) {
      const sub = tr.items.filter((i) => i.group === g.key);
      if (!sub.length) continue;
      children.push(el('div', { class: 'popover-label', text: g.title }));
      for (const item of sub) {
        const idx = flatIdx++;
        children.push(
          el(
            'button',
            {
              class: `trigger-option${idx === tr.index ? ' is-active' : ''}`,
              type: 'button',
              role: 'option',
              'aria-selected': String(idx === tr.index),
              onmousedown: (e) => {
                e.preventDefault();
                callbacks.onPickTrigger?.(item);
              },
            },
            el('span', { class: 'trigger-option-name', text: item.label }),
            el('span', { class: 'trigger-option-desc', text: item.description || '' })
          )
        );
      }
    }

    return el('div', { class: 'popover-panel trigger-popover', role: 'listbox', 'aria-label': '候选菜单' }, ...children);
  }

  function renderPermissionsControl(session, store) {
    const ops = session.capabilities?.operations;
    const supported = session.permissions && ops?.['permission.list']?.enabled !== false;
    const basePerm = supported ? session.permissions : {};
    const catState = store.permissionsCatalog.get(session.key);
    const perm = catState?.data || basePerm;
    const items = Array.isArray(perm.items) ? perm.items : [];
    const currentItem = items.find((i) => i.id === perm.current);
    const currentLabel = currentItem?.label || perm.current || '宿主管理';

    const disabled = session.running || session.mode === 'read' || !supported || ops?.['permission.select']?.enabled === false;
    const isLive = perm.live === true && !disabled;
    const unavailable = {
      pi:'工具执行由宿主管理，Rovewire 不额外限制 Pi 的工具，也不提供权限档位。',
    };
    const reason = !supported ? unavailable[session.host] || '由宿主管理，暂不支持在此切换。'
      : session.mode === 'read' ? '只读会话，仅可查看。'
      : session.running ? '回合结束后可切换。' : '当前宿主仅支持查看。';
    const popover = store.permissionsPopoverOpen
      ? el(
          'div',
          {
            id: 'permissions-popover',
            class: 'popover-panel permissions-popover',
            role: 'menu',
            'aria-label': '切换权限预设',
            onclick: (e) => e.stopPropagation(),
          },
          el('div', { class: 'popover-label', text: hostLabel(session.host, store.status) + ' · ' + (supported ? currentLabel : '宿主管理') }),
          !isLive
            ? el('div', { class: 'popover-warn-banner', text: reason })
            : null,
          isLive && ['claude-code','antigravity'].includes(session.host)
            ? el('div', { class: 'trigger-note', text: '切换仅影响此会话，从下一回合生效。' })
            : null,
          !supported ? null : catState?.loading
            ? el('div', { class: 'trigger-note', text: '正在拉取最新权限预设目录…' })
            : catState?.error
              ? el('div', { class: 'trigger-note', text: `目录拉取失败：${catState.error}` })
              : !items.length
                ? el('div', { class: 'trigger-note', text: '当前宿主未返回可配置权限预设' })
                : el(
                    'div',
                    { class: 'model-option-list' },
                    ...items.map((item) => {
                      const isCurrent = item.id === perm.current;
                      const canSelect = isLive && !catState?.loading && !isCurrent && item.selectable === true;
                      return el(
                        'button',
                        {
                          class: `popover-option perm-option${isCurrent ? ' is-selected' : ''}${canSelect ? '' : ' is-disabled'}`,
                          type: 'button',
                          role: 'menuitemradio',
                          disabled: !canSelect,
                          'data-perm-id': item.id,
                          'aria-checked': String(isCurrent),
                          onclick: () => callbacks.onSelectPermission?.(session.key, item),
                        },
                        el(
                          'div',
                          { class: 'model-option-main' },
                          el('span', { class: 'popover-option-title', text: item.label || item.id }),
                          item.description
                            ? el('span', { class: 'perm-option-desc', text: item.description })
                            : null
                        ),
                        isCurrent
                          ? checkIcon(13)
                          : !canSelect && item.selectable === false
                            ? el('span', { class: 'option-disabled-tag', text: '不可选' })
                            : null
                      );
                    })
                  )
        )
      : null;

    return el(
      'div',
      { class: 'model-capsule-wrap' },
      el(
        'button',
        {
          id: 'permissions-selector-btn',
          'aria-label': `权限预设：${currentLabel}`,
          class: `btn-ghost compact model-capsule${store.permissionsPopoverOpen ? ' is-active' : ''}`,
          type: 'button',
          title: '权限预设 · ' + currentLabel,
          'aria-expanded': String(Boolean(popover)),
          onclick: (e) => {
            e.stopPropagation();
            callbacks.onTogglePermissionsPopover?.(session.key, Boolean(supported));
          },
        },
        shieldIcon(17)
      ),
      popover
    );
  }

  function renderModelControl(session, store) {
    const hostStatus = (store.status?.agents ?? store.status?.hosts)?.[session.host];
    const modelState = store.modelCatalog.get(session.key);
    const resolved = resolveModelDisplay(session, modelState, hostStatus);
    const providerHint = [resolved?.name, resolved?.provider].filter(Boolean).join(' · ');
    const models = modelState?.models || [];
    const { canSwitch, canSetEffort, current, available, hasLevels, offersLevels, effortNote } =
      modelPickerState(session, models);
    const scopeEffect = session.scopeEffect;
    const isHostDefaultScope = scopeEffect === 'session_and_host_default';
    const level = session.thinkingLevel?.trim();
    if (!canSwitch && !canSetEffort && !resolved?.modelId && !level) return el('span', {
      class: 'model-readonly-chip', text: session.mode === 'read' ? '模型只读' : '宿主暂不支持切换模型'
    });
    const label = resolved?.label || (canSwitch ? '选择模型' : '模型');
    const providerMark = provider => agentKind(provider) ? agentIcon(provider, 16) : null;
    const detail = hasLevels && available.find(m => m === store.effortModel && offersLevels(m));
    const effortName = value => new Map([
      ['minimal', '最低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '超高'],
      ['off', '关闭'], ['none', '关闭'], ['default', '默认'], ['auto', '自动'],
    ]).get(value) || value;
    const effortLabel = level ? '思考：' + effortName(level) : '';
    const confirmTarget = store.pendingModelConfirm?.sessionKey === session.key
      ? store.pendingModelConfirm
      : null;

    let popoverBody = null;
    let effortPanel = null;
    if (store.modelPopoverOpen) {
      if (confirmTarget) {
        const targetModel = confirmTarget.model;
        popoverBody = el(
          'div',
          {
            id: 'model-popover',
            class: 'popover-panel model-popover',
            role: 'alertdialog',
            'aria-label': '确认切换模型并修改宿主默认设置',
            onclick: (e) => e.stopPropagation(),
          },
          el('div', { class: 'popover-label', text: '确认全局默认作用域切换' }),
          el(
            'div',
            { class: 'popover-warn-banner' },
            alertIcon(13),
            el('span', {
              text: `${targetModel.name || targetModel.model_id}${confirmTarget.effort ? ' · 思考等级 ' + effortName(confirmTarget.effort) : ''}。此次调整也会影响该 Agent 的新会话。`,
            })
          ),
          el(
            'div',
            { class: 'popover-confirm-actions' },
            el('button', {
              id: 'confirm-model-select-btn',
              class: 'btn-primary compact',
              type: 'button',
              text: '确认切换（同时改默认）',
              onclick: () => callbacks.onConfirmSelectModel?.(confirmTarget),
            }),
            el('button', {
              id: 'cancel-model-select-btn',
              class: 'btn-ghost compact',
              type: 'button',
              text: '取消',
              onclick: () => callbacks.onCancelSelectModel?.(),
            })
          )
        );
      } else {
        if (detail) {
          const selected = detail === current ? level : null;
          const choose = effort => callbacks.onRequestSelectModel?.(session.key, detail, scopeEffect, effort, detail === current);
          effortPanel = el('div', {
            id: 'effort-panel', class: 'model-levels',
            role: 'group', 'aria-label': '思考等级',
            onkeydown: event => {
              if (event.key !== 'ArrowLeft') return;
              event.preventDefault();
              callbacks.onShowEfforts?.(null);
            },
          },
          el('button', {
            class: 'popover-option model-back', type: 'button', title: '返回模型列表',
            onclick: () => callbacks.onShowEfforts?.(null),
          }, backIcon(16), el('span', { class: 'popover-option-title', text: detail.name || detail.model_id })),
          el('div', { class: 'popover-label', text: '思考等级' }),
          ...detail.efforts.map(value => el('button', {
            type: 'button', class: 'popover-option effort-option' + (selected === value ? ' is-selected' : ''),
            'data-effort': value, 'aria-pressed': String(selected === value),
            onclick: () => choose(value),
          }, el('span', { class: 'popover-option-title', text: effortName(value) }),
          value === detail.default_effort && el('span', { class: 'model-level-label', text: '默认' }),
          value === selected && checkIcon(15))),
          detail !== current && el('button', {
            class: 'popover-option model-only', type: 'button', text: '仅切换模型', onclick: () => choose(),
          }));
        }
        const canLoadMore = Boolean(modelState?.hasMore && modelState.next);
        const showOptions = available.length > 0 || canLoadMore;
        const changesDefault = showOptions && canSwitch && isHostDefaultScope &&
          available.some(model => model !== current && model.available !== false);
        const message = modelState?.loading ? '正在读取模型…'
          : modelState?.error ? '无法读取模型 · ' + modelState.error
          : session.running ? '运行中，暂不可调整'
          : !canSwitch && !canSetEffort ? '当前模型只读'
          : !available.length && canLoadMore ? '当前页没有可选模型，可继续加载。'
          : !models.length ? '暂无可切换的模型'
          : !available.length ? '当前模型不在可用列表中'
          : effortNote;
        popoverBody = el('div', {
          id: 'model-popover', class: 'popover-panel model-popover' + (hasLevels ? ' has-levels' : ''), role: 'group',
          'aria-label': '模型与思考等级', onclick: e => e.stopPropagation(),
        },
        el('div', { class: 'model-picker' },
          el('div', { class: 'popover-label', text: hostLabel(session.host, store.status) + ' · 模型' }),
          changesDefault && el('div', { class: 'popover-warn-banner' },
            alertIcon(13), el('span', { text: '切换后，此 Agent 新建会话也会使用这个模型。' })),
          showOptions && el('div', { class: 'model-option-list' },
            ...available.map(m => {
              const selected = m === current;
              const levels = offersLevels(m);
              const disabled = m.available === false || (!levels && (selected || !canSwitch));
              return el('button', {
                type: 'button', disabled, 'data-model-id': m.model_id, 'aria-pressed': String(selected),
                'data-provider': m.provider_id || m.provider || '',
                'aria-expanded': levels ? String(detail === m) : null,
                'aria-controls': detail === m ? 'effort-panel' : null,
                class: 'popover-option model-option' + (selected ? ' is-selected' : ''),
                onkeydown: event => {
                  if (!levels || event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  callbacks.onShowEfforts?.(m);
                },
                onclick: () => levels ? callbacks.onShowEfforts?.(m)
                  : callbacks.onRequestSelectModel?.(session.key, m, scopeEffect, undefined, selected),
              },
              providerMark(m.provider_id || m.provider),
              el('span', { class: 'model-choice' },
                el('span', { class: 'model-option-main' },
                  el('span', { class: 'popover-option-title', text: m.name || m.model_id, title: m.name || m.model_id }),
                  (m.provider_id || m.provider) && models.some(other => other !== m &&
                    (other.model_id === m.model_id || (m.name && other.name === m.name))) &&
                    el('span', { class: 'model-option-provider', text: m.provider || m.provider_id })),
                m.available === false ? el('span', { class: 'option-disabled-tag', text: '不可用' })
                  : selected && el('span', { class: 'model-level-label' }, effortLabel || '当前', checkIcon(13))),
              !disabled && levels && chevronIcon(13));
            }),
            canLoadMore && el('button', {
              class: 'popover-option', type: 'button', text: modelState.error ? '重试加载更多' : '加载更多模型',
              onclick: () => callbacks.onMoreModels?.(session.key, modelState.next),
            })),
          modelState?.failures?.length > 0 &&
            el('div', { class: 'trigger-note', text: '部分提供方的模型未能加载' }),
          !available.length && !canSwitch && el('div', { class: 'popover-label', text: [label, effortLabel].filter(Boolean).join(' · ') }),
          message && el('div', { class: 'trigger-note', text: message })), effortPanel);
      }
    }

    return el(
      'div',
      { class: 'model-thinking-group' },
      el(
        'div',
        { class: 'model-capsule-wrap' },
        el(
          'button',
          {
            id: 'model-selector-btn',
            'aria-label': `模型：${providerHint || label}`,
            class: `btn-ghost compact model-capsule${store.modelPopoverOpen ? ' is-active' : ''}`,
            type: 'button',
            title: !canSwitch
              ? [label, effortLabel].filter(Boolean).join(' · ')
              : isHostDefaultScope
                ? '切换模型（同时修改宿主默认模型）'
                : '切换当前会话模型（仅当前会话生效）',
            'aria-expanded': String(Boolean(popoverBody)),
            onclick: (e) => {
              e.stopPropagation();
              callbacks.onToggleModelPopover?.(session.key, canSwitch || canSetEffort || canListSessionModels(session));
            },
          },
          providerMark(resolved?.provider) || modelIcon(15),
          el('span', { class: 'model-chip-text', text: label }),
          chevronIcon(16, store.modelPopoverOpen ? 'is-open' : '')
        ),
        popoverBody
      )
    );
  }

  function renderOccupancyNotice(session, store) {
    const notice = occupancyNotice(session);
    if (!notice) return null;
    const busy = store.forking?.has(session.key) || store.selectingSession;
    const actions = [
      el('button', {
        id: 'occupancy-retry-btn',
        class: 'btn-secondary compact',
        type: 'button',
        text: notice.retryLabel,
        title: '重新检查会话是否仍被外部应用占用',
        disabled: busy,
        onclick: (e) => { e.stopPropagation(); callbacks.onRetryOccupied?.(); },
      }),
    ];
    if (notice.canFork) {
      actions.push(el('button', {
        id: 'fork-session-btn',
        class: 'btn-secondary compact',
        type: 'button',
        text: notice.forkLabel,
        title: notice.forkTitle,
        disabled: busy,
        onclick: (e) => { e.stopPropagation(); callbacks.onForkSession?.(); },
      }));
    }
    return el('section', { class: 'occupancy-notice', role: 'status', 'aria-label': notice.label },
      el('div', { class: 'occupancy-notice-head' },
        lockIcon(14),
        el('span', { class: 'occupancy-notice-title', text: notice.title })
      ),
      el('div', { class: 'occupancy-notice-body', text: notice.hint }),
      notice.independence && el('div', { class: 'occupancy-notice-body is-subtle', text: notice.independence }),
      el('div', { class: 'occupancy-notice-actions' }, ...actions)
    );
  }

  function renderComposer(session, store) {
    const hostOnline = (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected !== false;
    const isReadOnly = session.mode === 'read';
    const isRunning = Boolean(session.running);
    const isCancelling = store.cancelling.has(session.key);
    const canCancel = isRunning && session.controls?.can_cancel && session.features?.includes('attempt.cancel');

    const selectedIds = store.selectedFiles[session.key] || [];
    const attachedFiles = selectedIds.map(id => store.inbox.find(f => f.resource_id === id)
      ?? { resource_id: id, name: '附件已失效，请移除后重新选择' });
    const uploadingHere = store.uploading && store.uploadKey === session.key;
    const attachments = session.attachmentPolicy;
    const sending = store.sending.has(session.key);
    const pendingReq = !sending && store.pendingRequests[session.key];

    const caps = session.capabilities || {};
    const hints = ['输入消息', caps.files && '@ 引用文件', caps.commands && '/ 查看命令'].filter(Boolean);

    const noticeBar = store.notice
      ? el(
          'div',
          { class: `composer-notice is-${store.notice.kind}`, role: 'status' },
          el('span', { class: 'composer-notice-text', text: store.notice.text }),
          retryButton(store.notice),
          el(
            'button',
            {
              class: 'btn-ghost icon-only tiny',
              type: 'button',
              title: '关闭提示',
              onclick: () => callbacks.onDismissNotice?.(),
            },
            closeIcon(12)
          )
        )
      : null;

    const chipItems = [];
    if (store.claimedCommand) {
      chipItems.push(
        el(
          'span',
          { class: 'composer-chip is-command' },
          el('span', { text: `/${store.claimedCommand.id}` }),
          el(
            'button',
            {
              type: 'button',
              title: '取消命令',
              onclick: () => callbacks.onClearClaimedCommand?.(),
            },
            closeIcon(11)
          )
        )
      );
    }
    for (const file of attachedFiles) {
      const item = attachmentDetails(file.kind ? { availability: 'available', ...file } : { name: file.name });
      chipItems.push(
        el(
          'div',
          { class: 'composer-chip is-file' },
          mediaView.render(session, item, 'composer'),
          el(
            'button',
            {
              type: 'button',
              class: 'remove-attachment',
              'aria-label': '移除 ' + item.name,
              title: '移除此附件',
              onclick: () => callbacks.onToggleFileAttachment?.(session.key, file.resource_id, false),
            },
            closeIcon(11)
          )
        )
      );
    }
    const chipRow = chipItems.length ? el('div', { class: 'composer-chips' }, ...chipItems) : null;

    if (isReadOnly) {
      textareaEl = null;
      const label = session.occupancy === 'external_locked' ? '外部占用 · 只读' : '只读会话';
      return el('div', { class: 'composer-shell' }, noticeBar,
        el('div', { class: 'composer-box is-compact is-readonly' },
          el('div', { class: 'composer-bar' },
            renderPermissionsControl(session, store),
            el('span', { class: 'readonly-strip', role: 'status' }, lockIcon(16), label),
            pendingReq && el('button', { class: 'btn-ghost compact', type: 'button', text: '查回执',
              onclick: () => callbacks.onLookupPending?.() }),
            el('button', { id: 'recheck-btn', class: 'btn-secondary composer-circle-btn', type: 'button',
              title: '重新检查', 'aria-label': '重新检查', disabled: store.selectingSession,
              onclick: () => callbacks.onSyncSession?.() }, refreshIcon(19)))));
    }

    const draftValue = store.drafts[session.key] ?? '';
    const mode = sendMode(session);
    const alternate = isRunning && sendMode(session, true);
    const hasChoice = alternate && alternate !== mode;
    const labelFor = action => action === 'steer' ? '引导插话' : action === 'queue' ? '排到下一轮' : '发送后续消息';
    let queueActions;
    textareaEl = el('textarea', {
      id: 'composer-input',
      class: 'composer-textarea',
      'aria-label': '输入消息',
      rows: 1,
      disabled: store.selectingSession,
      dataset: (() => {
        const statusHint = session.occupancy !== 'detached_idle' && occupancyHint(session);
        const compactHint = session.occupancy !== 'detached_idle' && occupancyCompactHint(session);
        return {
          hint: statusHint || (store.claimedCommand
            ? `输入 /${store.claimedCommand.id} 的参数（可选），按 Enter 执行…`
            : hints.join('，')),
          ...(compactHint ? { shortHint: compactHint } : {}),
        };
      })(),
      oninput: (e) => {
        if (queueActions) queueActions.hidden = !e.target.value.trim();
        sizeComposer(true);
        callbacks.onInputDraft?.(e.target.value, e.target.selectionStart);
      },
      // Textareas match :focus-visible even when clicked.
      onpointerdown: e => {
        if (e.button === 0) e.currentTarget.classList.add('pointer-focused');
      },
      onblur: e => e.currentTarget.classList.remove('pointer-focused'),
      onclick: (e) => callbacks.onCursorMove?.(e.target.selectionStart),
      onkeydown: (e) => callbacks.onComposerKeyDown?.(e),
    });
    textareaEl.value = draftValue;

    const rightActions = [];
    if (canCancel || isCancelling) {
      rightActions.push(
        el(
          'button',
          {
            id: 'cancel-btn',
            class: 'btn-primary composer-circle-btn is-stop',
            type: 'button',
            disabled: !hostOnline || isCancelling,
            title: isCancelling ? '正在停止当前轮…' : '停止当前生成',
            'aria-label': isCancelling ? '停止中' : '停止',
            onclick: () => callbacks.onCancel?.(),
          },
          stopIcon(22)
        )
      );
    }
    if (isRunning && (mode || alternate) && hostOnline && !isCancelling) {
      const title = labelFor(mode || alternate);
      const disabled = store.selectingSession || uploadingHere || sending;
      queueActions = el('div', { class: 'queue-actions', hidden: !draftValue.trim() },
        mode && hasChoice && el('button', {
          id: 'send-options-btn', class: 'btn-ghost compact icon-only', type: 'button', disabled,
          title: '发送方式', 'aria-label': '发送方式', 'aria-expanded': String(store.sendPopoverOpen),
          onclick: e => { e.stopPropagation(); callbacks.onToggleSendPopover?.(); },
        }, chevronIcon(15, 'is-open')),
        mode && hasChoice && store.sendPopoverOpen && el('div', {
          class: 'popover-panel send-options', 'aria-label': '发送方式', role: 'group',
        }, ...[[title, 'Enter'], [labelFor(alternate), 'Ctrl + Enter']].map(([text, shortcut], index) =>
          el('button', { class: 'popover-option', type: 'button', disabled,
            onclick: () => callbacks.onSend?.(index === 1) }, text, el('kbd', { text: shortcut })))),
        el('button', {
          id: 'queue-send-btn', class: 'btn-primary composer-circle-btn', type: 'button', disabled,
          title: !mode ? title + ' (Ctrl + Enter)' :
            title + ' (Enter)' + (hasChoice ? ' · ' + labelFor(alternate) + ' (Ctrl + Enter)' : ''),
          'aria-label': title, onclick: e => callbacks.onSend?.(!mode || e.ctrlKey || e.metaKey),
        }, sendIcon(20)));
      rightActions.push(queueActions);
    } else if (!canCancel && !isCancelling) {
      const unmanaged = session.occupancy === 'external_unknown' || session.occupancy === 'detached_idle';
      const sendTitle = store.claimedCommand ? '执行命令'
        : session.occupancy === 'external_locked' ? '外部占用中，请回外部应用停止或分叉'
        : unmanaged ? '未接管，发送即续聊'
        : '发送 (Enter)';
      rightActions.push(
        el(
          'button',
          {
            id: 'send-btn',
            class: 'btn-primary composer-circle-btn',
            type: 'button',
            disabled: !hostOnline || !mode || session.occupancy === 'external_locked' ||
              uploadingHere || store.selectingSession || sending,
            title: sendTitle,
            'aria-label': store.claimedCommand ? '执行命令' : '发送',
            onclick: () => callbacks.onSend?.(),
          },
          sendIcon(20)
        )
      );
    }

    const bottomBar = el(
      'div',
      { class: 'composer-bar' },
      el(
        'div',
        { class: 'composer-bar-left' },
        el(
          'button',
          {
            id: 'attach-btn',
            class: 'btn-ghost icon-only compact',
            type: 'button',
            disabled: store.selectingSession || store.uploading || !attachments || isRunning ||
              (!attachments.files && session.imageInputDisabled),
            title: isRunning ? '当前轮次结束后可添加附件'
              : session.imageInputDisabled ? (attachments?.files ? '添加普通文件，当前模型未启用图片输入' : IMAGE_INPUT_DISABLED)
              : !attachments ? '此会话不支持附件' : store.uploading ? '文件送达中…'
              : attachments.files ? '添加本地文件附件' : '添加 PNG、JPEG、GIF 或 WebP 图片',
            onclick: () => callbacks.onPickFiles?.(),
          },
          plusIcon(16)
        ),
        renderPermissionsControl(session, store),
        el('span', { class: 'composer-space', 'aria-hidden': 'true' }, el('span')),
        renderModelControl(session, store),
        pendingReq
          ? el('button', {
              id: 'lookup-btn',
              class: 'btn-ghost compact',
              type: 'button',
              text: '查回执',
              onclick: () => callbacks.onLookupPending?.(),
            })
          : null
      ),
      el('div', { class: 'composer-bar-right' }, ...rightActions)
    );

    return el(
      'div',
      { class: 'composer-shell' },
      noticeBar,
      renderTriggerMenu(store),
      el(
        'div',
        { inert: store.selectingSession, class: 'composer-box' },
        chipRow,
        textareaEl,
        bottomBar
      )
    );
  }

  function renderHeader(session, store) {
    const dirName = resolveWorkspaceName(session.workspaceId, session.host, store.catalog?.workspaces || []);
    const isCancelling = store.cancelling.has(session.key);

    const statusTitle = isCancelling ? '正在停止'
      : session.summary?.count || session.pending?.length || session.pendingKinds?.length ? '待处理'
      : session.running ? '运行中' : '';
    const host = hostLabel(session.host, store.status);
    const connection = !store.sseConnected ? '正在重连'
      : !(store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected ? '未连接' : '';
    const indicator = connection || statusTitle;
    const railOpen = store.diagnosticsOpen && !store.settingsOpen && diagnosticsView(store).layout === 'rail';
    const title = sessionTitle(session);

    return el(
      'header',
      { class: 'chat-topbar' },
      el(
        'div',
        { class: 'chat-topbar-left' },
        el(
          'button',
          {
            class: 'btn-ghost icon-only compact mobile-back-btn',
            type: 'button',
            title: '返回会话列表',
            onclick: () => callbacks.onBackToList?.(),
          },
          backIcon(19)
        ),
        agentIcon(host, 18, { announce: true }),
        el('h1', { class: 'chat-title', text: title, title: [title, host, dirName, forkOriginLabel(session)].filter(Boolean).join(' · ') }),
        forkOriginLabel(session) && el('span', { class: 'chat-fork-origin sr-only', text: forkOriginLabel(session) }),
        el('span', { class: 'session-hint', text: activeSessionHint(session, store) }),
        dirName && el('span', { class: 'chat-workspace', text: dirName, title: dirName })
      ),
      el(
        'div',
        { class: 'chat-topbar-right' },
        indicator && el(
          'div',
          { class: 'chat-host-indicator', 'aria-label': `${host} · ${indicator}`, title: `${host} · ${indicator}`, role: 'status' },
          el('span', { class: 'chat-host-status', text: indicator })
        ),
        el(
          'button',
          {
            id: 'sync-session-btn',
            class: 'btn-ghost icon-only compact',
            type: 'button',
            title: '同步当前会话状态与历史',
            onclick: () => callbacks.onSyncSession?.(),
          },
          refreshIcon(21)
        ),
        el('button', {
          id: 'chat-tools-btn', type: 'button', title: '会话与文件', 'aria-label': '会话与文件',
          class: 'btn-ghost icon-only compact' + (railOpen ? ' is-active' : ''),
          'aria-controls': 'diagnostics-root', 'aria-expanded': String(railOpen),
          onclick: () => callbacks.onToggleDiagnostics?.('activity', 'chat-tools-btn'),
        }, sidePanelIcon(21))
      )
    );
  }

  function ensureStageMounted() {
    if (stageMounted) return;
    headerHostEl = el('div');
    historyHostEl = el('div', { id: 'timeline-history', class: 'timeline-history' });
    outgoingHostEl = el('div', { class: 'timeline-outgoing' });
    liveHostEl = el('div', { id: 'timeline-live', class: 'timeline-live' });
    steeringHostEl = el('div', { class: 'timeline-steering' });
    scrollEl = el(
      'div',
      {
        id: 'timeline-wrap',
        class: 'timeline-scroll',
        onscroll: event => {
          // A queued scroll from pinning the last message can arrive after
          // the drawer rewraps the text but before the resize callback.
          if (event.currentTarget.scrollTop !== lastScrollTop) updateBackToBottomVisibility();
        },
      },
      el('div', { id: 'timeline', class: 'timeline-column' }, historyHostEl, outgoingHostEl, liveHostEl, steeringHostEl)
    );
    historyWindow = createHistoryWindow(scrollEl, historyHostEl, updateBackToBottomVisibility);
    turnNavigation = createTurnNavigation(scrollEl, historyWindow, callbacks.onPickMessage);
    backToBottomEl = el(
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
    dockCardsHostEl = el('div', { class: 'composer-dock-cards' });
    composerHostEl = el('div', { class: 'composer-host' });

    const timeline = el('div', {
      class: 'timeline-region', id: 'conversation-transcript', role: 'tabpanel',
      'aria-labelledby': 'main-tab-chat',
    }, scrollEl, backToBottomEl, turnNavigation.rail, turnNavigation.preview);
    conversationTabs = createConversationTabs(timeline, callbacks.onMainTab);
    const dock = el('div', { class: 'composer-dock' },
      el('div', { class: 'composer-column' }, dockCardsHostEl, composerHostEl)
    );
    const stage = el(
      'div',
      { class: 'chat-stage' },
      el('div', { class: 'chat-header-host' }, headerHostEl, conversationTabs.bar),
      conversationTabs.body,
      dock
    );
    rootEl.replaceChildren(stage);
    timelineObserver = new ResizeObserver(entries => {
      const dockSize = entries.find(entry => entry.target === dock);
      if (dockSize) {
        timeline.style.setProperty('--dock-height', dockSize.borderBoxSize[0].blockSize + 'px');
      }
      if (stickyBottom) scrollToBottom();
      else updateBackToBottomVisibility();
      turnNavigation.resize();
    });
    timelineObserver.observe(timeline);
    timelineObserver.observe(dock, { box: 'border-box' });
    stageMounted = true;
  }

  function applyScrollAfterTimelineUpdate(forceBottom = false) {
    if (!scrollEl) return;
    if (forceBottom || stickyBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    updateBackToBottomVisibility();
  }

  // Catalog-only updates can add or remove a namesake while the composer has focus.
  function refreshSessionHint(store) {
    const hint = headerHostEl?.querySelector('.session-hint');
    if (!hint || lastRenderedSessionKey !== store.activeKey) return;
    const value = activeSessionHint(store.sessions.get(store.activeKey), store);
    if (hint.textContent !== value) hint.textContent = value;
    if (store.mainTab !== 'chat') conversationTabs.render(store, projection.diagnosticsGaps.length);
  }

  function renderLive(store) {
    const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
    if (!session || !stageMounted || lastRenderedSessionKey !== session.key) {
      render(store);
      return;
    }

    const gapCount = updateTimeline(session, store, true);
    if (store.mainTab === 'session') conversationTabs.render(store, gapCount);
  }

  function updateTimeline(session, store, liveOnly = false) {
    const liveTools = session.liveTools ?? [];
    const toolsKey = JSON.stringify(liveTools);
    // Deltas contain cumulative text. Only re-project history when its inputs
    // change, not for every token in the active stream.
    const rebuild = !projection || projection.session !== session || projection.rows !== session.rows ||
      projection.commands !== session.commands || projection.running !== session.running || projection.toolsKey !== toolsKey;
    if (rebuild) {
      if (projection?.rows !== session.rows) lastHistorySig = '';
      projection = {
        session, rows: session.rows, commands: session.commands, running: session.running, toolsKey,
        ...buildTimelineSegments(session.rows, session.commands, { isRunning: session.running, liveTools }),
      };
    }
    const live = extractLiveDrafts(session.drafts, session.running, projection.unmatchedLiveTools, session.rows);
    const send = store.outgoing.get(session.key);
    if (!liveOnly || rebuild) renderSteering(session, store);
    const occupied = live.visible || Boolean(send) || steeringHostEl.childElementCount > 0;
    if (!liveOnly || rebuild || projection.occupied !== occupied) {
      const historySig = computeHistorySignature(session, store, projection.segments, occupied);
      if (historySig !== lastHistorySig) {
        const turns = buildTurnIndex(projection.segments);
        historyWindow.update(session.key, projection.segments, turns, stickyBottom,
          (segments, firstPage) => renderHistoryNodes(session, store, segments, occupied, firstPage));
        turnNavigation.update(session.key, turns);
        lastHistorySig = historySig;
      }
      projection.occupied = occupied;
      if (send) {
        const status = send.failed ? '发送失败' : store.sending.has(session.key) ? '发送中…'
          : store.pendingRequests[session.key] ? '等待确认' : '已受理';
        const media = send.files.map((resourceId, index) => ({
          resourceId, type: send.fileKinds?.[index] || 'file', availability: 'available',
        }));
        outgoingHostEl.replaceChildren(userBubble(send.text, mediaView.row(session, store, media, 'user'), status));
      } else {
        outgoingHostEl.replaceChildren();
      }
    }
    const liveSig = computeLiveSignature(live);
    if (liveSig !== lastLiveSig) {
      liveHostEl.replaceChildren(...renderLiveNodes(live));
      lastLiveSig = liveSig;
      if (liveOnly) applyScrollAfterTimelineUpdate(false);
    } else if (liveOnly && rebuild) {
      applyScrollAfterTimelineUpdate(false);
    }
    return projection.diagnosticsGaps.length;
  }

  function render(store) {
    const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
    if (!session || !store.bindingReady || store.settingsOpen || lastRenderedSessionKey !== session.key) mediaView.close();
    if (!session) {
      composerObserver?.disconnect();
      timelineObserver?.disconnect();
      historyWindow?.disconnect();
      historyWindow = null;
      stageMounted = false;
      lastRenderedSessionKey = null;
      lastHistorySig = '';
      lastLiveSig = '';
      headerHostEl = null;
      conversationTabs = null;
      scrollEl = null;
      historyHostEl = null;
      liveHostEl = null;
      outgoingHostEl = null;
      steeringHostEl = null;
      projection = null;
      turnNavigation = null;
      backToBottomEl = null;
      dockCardsHostEl = null;
      composerHostEl = null;
      textareaEl = null;
      renderEmptyStage(store);
      return;
    }

    if (launcher) {
      launcher.root.querySelector(':popover-open')?.hidePopover();
      launcher = null;
    }
    const switchingSession = lastRenderedSessionKey !== session.key;
    if (switchingSession) {
      stickyBottom = true;
      lastRenderedSessionKey = session.key;
      lastHistorySig = '';
      lastLiveSig = '';
    }

    const wasInputFocused = Boolean(textareaEl && document.activeElement === textareaEl);
    const pointerFocused = wasInputFocused && textareaEl.classList.contains('pointer-focused');
    const selStart = wasInputFocused ? textareaEl.selectionStart : null;
    const selEnd = wasInputFocused ? textareaEl.selectionEnd : null;

    ensureStageMounted();

    const gapCount = updateTimeline(session, store);
    headerHostEl.replaceChildren(renderHeader(session, store));
    conversationTabs.render(store, gapCount);

    if (store.mainTab !== 'chat' || store.settingsOpen) turnNavigation.dismiss();
    const control = (op, body) => callbacks.onControl?.(session.key,op,body);
    const summary = session.summary;
    const canRead = session.mode !== 'read' && (summary?.claimable || session.controls?.can_respond);
    const ownership = session.mode === 'read' || session.occupancy === 'external_locked' ||
      session.occupancy === 'detached_idle' ||
      (session.occupancy === 'managed_active' && session.running) ? '' : occupancyLabels[session.occupancy];
    const ownershipNode = el('div',{class:'session-ownership'},
        el('span',{role:'status',text:[ownership,session.notice].filter(Boolean).join(' · ')}),
        session.controls?.can_release && session.features?.includes('session.release') &&
          el('button',{class:'btn-secondary',type:'button',text:'立即交回桌面版',onclick:() => control('release')}),
        session.occupancy === 'external_unknown' && session.controls?.can_submit &&
          el('button',{class:'btn-secondary',type:'button',text:'尝试续聊',onclick:() => textareaEl?.value.trim() ? callbacks.onSend?.() : textareaEl?.focus()}),
        session.mode !== 'read' && session.occupancy === 'external_unknown' &&
          el('button',{class:'btn-secondary',type:'button',text:'重新检查',onclick:() => callbacks.onSyncSession?.()}),
        summary?.count > 0 && !session.pending?.length &&
          el('button',{class:'btn-secondary',type:'button',disabled:!canRead,
            text:(canRead ? summary.claimable ? '接手作答' : '查看待答' : '只读待答')+' · '+summary.count,
            onclick:() => control('pending')}));
    dockCardsHostEl.replaceChildren(...[
      renderOccupancyNotice(session, store),
      (ownershipNode.textContent || ownershipNode.querySelector('button, select')) && ownershipNode,
      renderQueueBar(session),
      renderQueueConfirmCard(session, store),
      renderInteractions(session, store),
    ].filter(Boolean));

    if (!switchingSession && !store.modelPopoverOpen && !store.permissionsPopoverOpen && !store.sendPopoverOpen) {
      retirePanel(composerHostEl.querySelector('.composer-bar .popover-panel'), document.body);
    }
    composerObserver?.disconnect();
    // The scope confirmation replaces both panels temporarily. Keep the two
    // scroll positions separate and discard them on close or session change.
    const previous = composerHostEl.querySelector('#model-popover');
    const preserve = store.modelPopoverOpen && !switchingSession;
    const focus = !switchingSession && composerHostEl.querySelector('.model-thinking-group button:focus');
    modelScroll = preserve ? previous?.querySelector('.model-picker')?.scrollTop ?? modelScroll : 0;
    effortScroll = preserve && store.effortModel === effortOwner
      ? previous?.querySelector('.model-levels')?.scrollTop ?? effortScroll : 0;
    effortOwner = store.effortModel;
    const composer = renderComposer(session, store);
    // Replacing the composer is not a new entrance for an already visible menu.
    if (preserve && previous) {
      const menu = composer.querySelector('#model-popover');
      menu?.classList.add('is-retained');
      if (previous.querySelector('.model-levels') || previous.role === 'alertdialog') {
        menu?.querySelector('.model-levels')?.classList.add('is-retained');
      }
    }
    composerHostEl.replaceChildren(composer);

    if (textareaEl) {
      sizeComposer();
      composerObserver = new ResizeObserver(() => sizeComposer());
      composerObserver.observe(composerHostEl.querySelector('.composer-space'));
      composerObserver.observe(composerHostEl.querySelector('.composer-bar-right'));
      const menu = composerHostEl.querySelector('.composer-bar .popover-panel');
      if (menu) composerObserver.observe(menu);
      // A centered composer can stay the same size while its viewport margins change.
      if (menu?.classList.contains('model-popover')) composerObserver.observe(rootEl);
      const picker = menu?.querySelector('.model-picker');
      const levels = menu?.querySelector('.model-levels');
      if (picker) picker.scrollTop = modelScroll;
      if (levels) levels.scrollTop = effortScroll;
      if (focus) {
        const target = focus.id ? document.getElementById(focus.id)
          : [...(menu?.querySelectorAll('.model-option, .effort-option') || [])].find(button =>
              button.dataset.modelId === focus.dataset.modelId && button.dataset.provider === focus.dataset.provider &&
              button.dataset.effort === focus.dataset.effort);
        (target || composerHostEl.querySelector('#model-selector-btn'))?.focus({ preventScroll: true });
      }
      if (wasInputFocused && !switchingSession) {
        if (pointerFocused) textareaEl.classList.add('pointer-focused');
        textareaEl.focus({ preventScroll: true });
        if (selStart !== null && selEnd !== null) {
          try { textareaEl.setSelectionRange(selStart, selEnd); } catch {}
        }
      }
    }

    if (switchingSession) reveal(scrollEl, 'translateY(5px)', true);
    applyScrollAfterTimelineUpdate(switchingSession);
  }

  function focusComposer() {
    textareaEl?.focus();
  }

  function getTextarea() {
    return textareaEl;
  }

  function locateMessage(cursor, ordinal) {
    const found = turnNavigation?.locate(cursor, ordinal);
    if (found) updateBackToBottomVisibility();
    return found;
  }

  return { render, renderLive, renderTrigger, refreshSessionHint, focusComposer, getTextarea, scrollToBottom, locateMessage };
}
