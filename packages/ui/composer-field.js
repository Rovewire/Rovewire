import { el, reveal, syncChildren } from './dom.js';
import { closeIcon } from './icons.js';
import { attachmentDetails } from './attachments.js';

function fileChip(session, file, media, callbacks) {
  const item = attachmentDetails(file.kind ? { availability: 'available', ...file } : { name: file.name });
  const key = session.key;
  return el('div', { class: 'composer-chip is-file' }, media.render(session, item, 'composer'),
    el('button', {
      type: 'button', class: 'remove-attachment', 'aria-label': '移除 ' + item.name, title: '移除此附件',
      onclick: () => callbacks.onToggleFileAttachment?.(key, file.resource_id, false),
    }, closeIcon(11)));
}

// Menus may be rebuilt after a catalog response or a session update. Recover
// the actual choice, never the button at the same position in a changed list.
export function restoreToolbarFocus(previous, host, menu) {
  if (!previous || previous.isConnected) return;
  const byId = id => id && document.getElementById(id);
  const { modelId, provider, effort, permId, sendMode } = previous.dataset;
  const target = byId(previous.id) || [...(menu?.querySelectorAll('button') || [])].find(button => {
    const item = button.dataset;
    if (permId != null) return item.permId === permId;
    if (sendMode != null) return item.sendMode === sendMode;
    if (effort != null) return item.effort === effort;
    return modelId != null && item.modelId === modelId && item.provider === provider;
  });
  const fallback = permId != null ? 'permissions-selector-btn'
    : sendMode != null ? 'send-options-btn'
    : previous.closest('.model-thinking-group, .model-popover') ? 'model-selector-btn' : null;
  const next = target && !target.disabled ? target : byId(fallback);
  if (next && host.contains(next) && !next.closest('[hidden], [inert]')) next.focus({ preventScroll: true });
}

export function navigatePicker(event) {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
      !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const panel = event.currentTarget.querySelector('.popover-panel');
  if (!panel || (event.target !== panel.previousElementSibling && !panel.contains(event.target))) return;
  const list = event.target.closest('.model-picker, .model-levels')
    || panel.querySelector('.model-levels') || panel;
  const options = [...list.querySelectorAll('button:not(:disabled)')];
  if (!options.length) return;
  const current = options.indexOf(event.target);
  const last = options.length - 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : event.key === 'ArrowUp' ? (current <= 0 ? last : current - 1)
    : (current >= last ? 0 : current + 1);
  event.preventDefault();
  options[next].focus({ preventScroll: true });
  options[next].scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Keep one native editor per active session. In particular, never reparent it
// to make room for a notice, attachment, permission change or streaming turn.
// A detached textarea loses its composition, selection direction and undo stack.
export function createComposerField(callbacks) {
  let composing = false;
  let lastValue = '';
  let actions, toolbar, chips;
  let resources = new Map();
  let commandChip, chipScope;
  let frame = null;
  const nativeSizing = globalThis.CSS?.supports?.('field-sizing', 'content');
  const input = el('textarea', {
    id: 'composer-input', class: 'composer-textarea', 'aria-label': '输入消息', rows: 1,
    'aria-autocomplete': 'list',
    oncompositionstart: () => { composing = true; callbacks.onDismissCandidates?.(); },
    oncompositionend: () => { composing = false; edit(); },
    oninput: event => edit(event.isComposing),
    onpointerdown: event => {
      if (event.button === 0) input.classList.add('pointer-focused');
    },
    onblur: () => input.classList.remove('pointer-focused'),
    onclick: () => {
      if (!composing) callbacks.onCursorMove?.(input.selectionStart);
    },
    onkeydown: event => {
      if (!composing && !event.isComposing && event.keyCode !== 229) callbacks.onComposerKeyDown?.(event);
    },
    onkeyup: event => {
      if (!composing && !event.isComposing && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        callbacks.onCursorMove?.(input.selectionStart);
      }
    },
  });
  const box = el('div', { class: 'composer-box' }, input);
  const shell = el('div', { class: 'composer-shell' }, box);

  function edit(interim = false) {
    if (!input.isConnected) return;
    resize();
    // Some IMEs dispatch a final input before compositionend and some after.
    // Commit once, without issuing file or command searches for pre-edit text.
    if (composing || interim || lastValue === input.value) return;
    lastValue = input.value;
    if (actions) actions.hidden = !lastValue.trim();
    callbacks.onInputDraft?.(lastValue, input.selectionStart);
  }

  // Engines without field-sizing need one height measurement. Batch rapid
  // edits, container and font changes into at most one read per frame.
  function resize() {
    if (nativeSizing || frame != null || !globalThis.requestAnimationFrame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (!input.isConnected) return;
      const top = input.scrollTop;
      input.style.height = 'auto';
      input.style.height = input.scrollHeight + 'px';
      input.scrollTop = top;
    });
  }

  let lastWidth, lastHeight;
  const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
    if (width !== lastWidth) resize();
    else if (lastHeight && height !== lastHeight && document.activeElement === input) {
      reveal(input, 'translateY(' + Math.sign(height - lastHeight) * 4 + 'px)', true, 1);
    }
    lastWidth = width;
    lastHeight = height;
  });
  observer.observe(input);

  function updateChips({ session, command, mediaView, attachedFiles = [] }) {
    if (!command && !attachedFiles.length) {
      chips?.remove();
      resources.clear();
      chips = commandChip = chipScope = null;
      return;
    }
    const scope = JSON.stringify([session.key, session.sessionId, session.bindingId, session.viewId,
      session.epoch, session.permissions?.current, session.features, session.capabilities?.operations?.['resource.read']]);
    if (chipScope !== scope) resources.clear();
    chipScope = scope;
    const next = new Map();
    const nodes = [];
    if (command) {
      if (commandChip?.id !== command.id) {
        const node = el('span', { class: 'composer-chip is-command' },
          el('span', { text: '/' + command.id }),
          el('button', { type: 'button', title: '取消命令', 'aria-label': '取消命令',
            onclick: () => callbacks.onClearClaimedCommand?.() }, closeIcon(11)));
        commandChip = { id: command.id, node };
      }
      nodes.push(commandChip.node);
    } else commandChip = null;
    for (const file of attachedFiles) {
      const id = file.resource_id;
      const previous = resources.get(id);
      const node = previous?.file === file ? previous.node : fileChip(session, file, mediaView, callbacks);
      next.set(id, { file, node });
      nodes.push(node);
    }
    resources = next;
    const count = chips?.childElementCount || 0;
    if (!chips) {
      chips = el('div', { class: 'composer-chips' });
      input.before(chips);
    }
    syncChildren(chips, nodes);
    if (nodes.length > count) reveal(nodes.at(-1), 'translateY(4px)', true);
    if (nodes.length < count) reveal(chips, 'translateX(-4px)', true, .85);
  }

  function update(options) {
    const { value, hint, disabled, bottomBar, queueActions } = options;
    if (input.disabled !== disabled) input.disabled = disabled;
    if (box.inert !== disabled) box.inert = disabled;
    if (input.placeholder !== hint) {
      input.placeholder = input.dataset.hint = hint;
      resize();
    }
    if (!composing && value !== input.value) {
      input.value = lastValue = value;
      resize();
    }
    updateChips(options);
    actions = queueActions;
    if (toolbar) toolbar.replaceWith(bottomBar);
    else box.append(bottomBar);
    toolbar = bottomBar;
  }

  function disconnect() {
    observer.disconnect();
    if (frame != null) cancelAnimationFrame(frame);
  }
  return { input, shell, update, disconnect };
}
