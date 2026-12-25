import { el, reveal } from './dom.js';

// Keep one native editor per active session. In particular, never reparent it
// to make room for a notice, attachment, permission change or streaming turn.
// A detached textarea loses its composition, selection direction and undo stack.
export function createComposerField(callbacks) {
  let composing = false;
  let lastValue = '';
  let actions, toolbar, chips;
  let frame = null;
  const nativeSizing = globalThis.CSS?.supports?.('field-sizing', 'content');
  const input = el('textarea', {
    id: 'composer-input', class: 'composer-textarea', 'aria-label': '输入消息', rows: 1,
    oncompositionstart: () => { composing = true; },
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

  function update({ value, hint, disabled, chipRow, bottomBar, queueActions }) {
    input.disabled = box.inert = disabled;
    if (input.placeholder !== hint) {
      input.placeholder = input.dataset.hint = hint;
      resize();
    }
    if (!composing && value !== input.value) {
      input.value = lastValue = value;
      resize();
    }
    if (chips !== chipRow) {
      const count = chips?.childElementCount || 0;
      const position = chips?.scrollTop || 0;
      const horizontal = chips?.scrollLeft || 0;
      chips?.remove();
      chips = chipRow;
      if (chips) {
        input.before(chips);
        if (position) chips.scrollTop = position;
        if (horizontal) chips.scrollLeft = horizontal;
        if (chips.childElementCount > count) reveal(chips.lastElementChild, 'translateY(4px)', true);
        if (chips.childElementCount < count) reveal(chips, 'translateX(-4px)', true, .85);
      }
    }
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
