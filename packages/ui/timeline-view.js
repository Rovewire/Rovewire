/**
 * The transcript owns its scroll container, active render window and live tail.
 * Detaching it releases the active view. Only reading positions survive a switch.
 */
import { el, reveal, toggleDisclosure } from './dom.js';
import { agentIcon, arrowDownIcon, chevronIcon, diffIcon, sparkIcon, terminalIcon } from './icons.js';
import { renderMarkdown } from './markdown.js';
import { buildTimelineSegments, buildTurnIndex, extractLiveDrafts, findTimelineEvent, historyPages } from './timeline-model.js';
import { canSwitchSessionModel, emptyConversationText, hasUserEcho, hostLabel } from './state.js';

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
    renderPage = p => render(segments.slice(p.start, p.end), p.start);
    const index = anchor ? turns.findIndex(t => t.id === anchor.id) : -1;
    if (turns.length <= 36) {
      host.replaceChildren(...render(segments, 0));
      pages = [{ first: 0, start: 0, end: segments.length, count: turns.length, box: host, targets: host.querySelectorAll(':scope > .turn-user') }];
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

  function segmentTarget(index) {
    const page = pages.find(p => index >= p.start && index < p.end);
    if (page) return mount(page).box.querySelector(`[data-segment-index="${index}"]`);
  }

  function capture() {
    const top = scroller.getBoundingClientRect().top;
    const page = pages.find(p => p.targets && p.count && p.box.getBoundingClientRect().bottom >= top);
    if (!page) return { top: scroller.scrollTop };
    let index = page.first;
    while (index + 1 < page.first + page.count && position(index + 1) <= top) index++;
    return { id: turns[index].id, offset: position(index) - top };
  }

  function restore(saved) {
    if (saved.top != null) {
      scroller.scrollTop = saved.top;
      return true;
    }
    const index = turns.findIndex(t => t.id === saved.id);
    if (index < 0) return false;
    target(index);
    scroller.scrollTop += position(index) - scroller.getBoundingClientRect().top - saved.offset;
    return true;
  }

  return { update, target, position, segmentTarget, capture, restore,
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

export function createTimelineView(callbacks, mediaView, readingPositions) {
  let projection;
  let lastHistorySig = '';
  let lastLiveSig = '';
  let stickyBottom = true;
  let restorePosition;
  let lastScrollTop = 0;
  let timelineObserver;

  const historyHostEl = el('div', { id: 'timeline-history', class: 'timeline-history' });
  const outgoingHostEl = el('div', { class: 'timeline-outgoing' });
  const liveHostEl = el('div', { id: 'timeline-live', class: 'timeline-live' });
  const steeringHostEl = el('div', { class: 'timeline-steering' });
  const scrollEl = el(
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
  const historyWindow = createHistoryWindow(scrollEl, historyHostEl, updateBackToBottomVisibility);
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

  function observeDock(dock) {
    timelineObserver = new ResizeObserver(entries => {
      const dockSize = entries.find(entry => entry.target === dock);
      if (dockSize) {
        timeline.style.setProperty('--dock-height', dockSize.borderBoxSize[0].blockSize + 'px');
      }
      if (!scrollEl.clientHeight) return;
      applyScrollAfterTimelineUpdate();
      turnNavigation.resize();
    });
    timelineObserver.observe(timeline);
    timelineObserver.observe(dock, { box: 'border-box' });
  }

  function updateBackToBottomVisibility() {
    if (!scrollEl.clientHeight) return;
    lastScrollTop = scrollEl.scrollTop;
    const distance = scrollEl.scrollHeight - lastScrollTop - scrollEl.clientHeight;
    stickyBottom = distance < 48;
    backToBottomEl.inert = stickyBottom;
    backToBottomEl.classList.toggle('is-visible', !stickyBottom);
    turnNavigation.sync();
  }

  function scrollToBottom(smooth = false) {
    if (!scrollEl.clientHeight || restorePosition) return;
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
          'data-call-id': step.callId || '',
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

  function renderHistoryNodes(session, store, segments, hasLiveVisible, startIndex) {
    const nodes = [];

    if (startIndex === 0 && session.hasMore) {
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

    for (const [index, seg] of segments.entries()) {
      const before = nodes.length;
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
      if (nodes.length > before) nodes.at(-1).dataset.segmentIndex = String(startIndex + index);
    }

    if (!nodes.length && !segments.length && !hasLiveVisible) {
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

  function rememberPosition() {
    if (!projection || !scrollEl.clientHeight) return;
    const key = projection.viewKey;
    readingPositions.delete(key);
    if (!stickyBottom) readingPositions.set(key, historyWindow.capture());
    if (readingPositions.size > 16) readingPositions.delete(readingPositions.keys().next().value);
  }

  function applyScrollAfterTimelineUpdate() {
    if (!scrollEl.clientHeight) return;
    const restored = restorePosition && historyWindow.restore(restorePosition);
    restorePosition = null;
    if (!restored && stickyBottom) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
    updateBackToBottomVisibility();
  }

  function updateTimeline(session, store, liveOnly = false) {
    const viewKey = JSON.stringify([store.status?.instance, session.key, session.sessionId, session.viewId,
      session.epoch, session.hostRef, session.workspaceId, session.mode]);
    if (viewKey !== projection?.viewKey) {
      rememberPosition();
      stickyBottom = true;
      restorePosition = readingPositions.get(viewKey);
      lastHistorySig = lastLiveSig = '';
      projection = null;
    }
    const liveTools = session.liveTools ?? [];
    const toolsKey = JSON.stringify(liveTools);
    // Deltas contain cumulative text. Only re-project history when its inputs
    // change, not for every token in the active stream.
    const rebuild = !projection || projection.session !== session || projection.rows !== session.rows ||
      projection.commands !== session.commands || projection.running !== session.running || projection.toolsKey !== toolsKey;
    if (rebuild) {
      if (projection?.rows !== session.rows) lastHistorySig = '';
      projection = {
        session, store, viewKey, rows: session.rows, commands: session.commands, running: session.running, toolsKey,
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
        historyWindow.update(viewKey, projection.segments, turns, stickyBottom,
          (segments, startIndex) => renderHistoryNodes(session, store, segments, occupied, startIndex));
        turnNavigation.update(viewKey, turns);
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
      if (liveOnly) applyScrollAfterTimelineUpdate();
    } else if (liveOnly && rebuild) {
      applyScrollAfterTimelineUpdate();
    }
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
        if (segment.steps.length > 1 && !(store.expandedGroups.get(groupKey) ?? !segment.autoCollapsed)) {
          callbacks.onToggleGroupSteps?.(groupKey, true);
        }
        const stepKey = `${session.key}:${step.id}`;
        if (step.hasDetail && !store.expandedSteps.get(stepKey)) callbacks.onToggleStep?.(stepKey, true);
      } else if (segment.type === 'file-changes') {
        const key = `${session.key}:${segment.seq}`;
        if (!store.expandedChanges.get(key)) callbacks.onToggleChangesCard?.(key, true);
        if (fileIndex != null) {
          const file = store.changesCache.get(key)?.data?.files?.[fileIndex];
          if (!file) return false;
          if (!file.binary && !file.oversized && session.features?.includes('changes.diff') &&
              !store.expandedChangeFiles.get(`${key}:${fileIndex}`)) {
            callbacks.onToggleChangeFileDiff?.(session.key, segment.seq, fileIndex, true);
          }
        }
      }
      node = historyWindow.segmentTarget(index);
      if (node && callId) node = [...node.querySelectorAll('[data-call-id]')].find(row => row.dataset.callId === callId);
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
    timelineObserver?.disconnect();
    historyWindow.disconnect();
  }

  return {
    element: timeline, observeDock, update: updateTimeline, disconnect,
    dismiss: turnNavigation.dismiss, scrollToBottom, locateMessage, locateEvent,
    get pinned() { return stickyBottom; },
    get gapCount() { return projection?.diagnosticsGaps.length ?? 0; },
    afterLayout(switchingSession) {
      if (switchingSession) reveal(scrollEl, 'translateY(5px)', true);
      applyScrollAfterTimelineUpdate();
    },
  };
}
