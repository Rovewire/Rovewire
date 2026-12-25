import { el, reveal } from './dom.js';
import { agentIcon, backIcon, checkIcon, chevronIcon, closeIcon, folderIcon, historyIcon, modelIcon, plusIcon, searchIcon, sendIcon } from './icons.js';
import {
  environmentLabel, firstDraftKey, gatewayReady, getHostEntries, launchTarget, workbenchHint, workspaceChoices, workspaceParent,
} from './state.js';

let listId = 0;

// Only the workspace chooser has a search field and an action below the
// results. Import scopes keep keyboard focus on their select-only trigger.
function createPicker(label, onChange, {
  searchable = false, onAdd, onHistory, minWidth = 0, optionIcon,
} = {}) {
  const id = 'workspace-list-' + ++listId;
  const caption = el('span', { class: 'picker-value' });
  const trigger = el('button', {
    class: 'workspace-trigger', type: 'button', role: 'combobox',
    'aria-label': label, 'aria-controls': searchable ? id + '-picker' : id,
    'aria-expanded': 'false', 'aria-haspopup': searchable ? 'dialog' : 'listbox',
    onclick: event => {
      event.preventDefault();
      if (isOpen()) close();
      else open(chosen, event.detail === 0 || !matchMedia('(pointer: coarse)').matches);
    },
    onkeydown: handleKey,
  }, searchable && folderIcon(17), caption, chevronIcon(16));
  const list = el('div', {
    class: 'workspace-results', id, role: 'listbox', 'aria-label': label,
    onmousedown: event => event.preventDefault(),
  });
  const search = searchable && el('input', {
    type: 'text', role: 'combobox', 'aria-controls': id, 'aria-expanded': 'true',
    'aria-label': '搜索工作区', 'aria-autocomplete': 'list',
    autocomplete: 'off', spellcheck: 'false', placeholder: '搜索工作区',
    oninput: event => { if (!event.isComposing) filter(); },
    oncompositionend: filter, onkeydown: handleKey,
  });
  const empty = searchable && el('div', {
    class: 'workspace-no-results', role: 'status', text: '没有匹配的工作区', hidden: true,
  });
  const add = onAdd && el('button', {
    class: 'workspace-action', type: 'button',
    onclick: () => { close(); onAdd(); },
  }, plusIcon(17), '添加工作区');
  const history = onHistory && el('button', {
    class: 'workspace-action', type: 'button',
    onclick: () => { close(); onHistory(); },
  }, historyIcon(17), '导入历史会话');
  const popup = searchable ? el('div', {
    id: id + '-picker', role: 'dialog', 'aria-label': '选择工作区',
  }, el('label', { class: 'workspace-search' }, searchIcon(17), search),
    list, empty, add && el('div', { class: 'workspace-actions' }, add, history)) : list;
  popup.classList.add('workspace-options');
  popup.setAttribute('popover', 'auto');
  const root = el('div', { class: 'workspace-picker' }, trigger, popup);
  trigger.popoverTargetElement = popup;
  let entries = [];
  let chosen = -1;
  let active = -1;
  let matches = [];
  let tracking;
  let frame;
  const isOpen = () => trigger.getAttribute('aria-expanded') === 'true' && popup.matches(':popover-open');

  function schedulePosition() {
    frame ??= requestAnimationFrame(() => {
      frame = null;
      position();
    });
  }

  function position() {
    if (!popup.isConnected || !isOpen()) return tracking?.abort();
    const rect = trigger.getBoundingClientRect();
    const scroller = root.closest('.new-session-body, .empty-stage')?.getBoundingClientRect();
    if (!rect.width || getComputedStyle(trigger).visibility === 'hidden' ||
        (scroller && (rect.bottom <= scroller.top || rect.top >= scroller.bottom))) {
      close();
      return;
    }
    const gap = 6;
    const viewport = window.visualViewport;
    const keyboard = viewport && Math.abs(viewport.scale - 1) < 0.01 && viewport.height < innerHeight - 1;
    const top = keyboard ? viewport.offsetTop : 0;
    const height = keyboard ? viewport.height : innerHeight;
    const above = rect.top - top - gap * 2;
    const below = top + height - rect.bottom - gap * 2;
    const max = searchable ? 314 : 230;
    const upward = below < (searchable ? 162 : Math.min(max, popup.scrollHeight + 2)) && above > below;
    const width = Math.min(innerWidth - 16, Math.max(rect.width, minWidth));
    const room = upward ? above : below;
    const overlay = room < (searchable ? 152 : 60);
    Object.assign(popup.style, {
      width: width + 'px',
      left: Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px',
      top: overlay ? top + 8 + 'px' : upward ? 'auto' : rect.bottom + gap + 'px',
      bottom: !overlay && upward ? innerHeight - rect.top + gap + 'px' : 'auto',
      maxHeight: Math.min(max, overlay ? height - 16 : room) + 'px',
    });
  }

  function highlight(index) {
    list.children[active]?.classList.remove('is-active');
    active = index;
    const option = list.children[index];
    const control = search || trigger;
    if (!option) return control.removeAttribute('aria-activedescendant');
    option.classList.add('is-active');
    control.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function filter() {
    if (!isOpen()) return;
    const query = search.value.toLowerCase().trim();
    matches = [];
    for (const [index, entry] of entries.entries()) {
      const show = !query || entry.label.toLowerCase().includes(query) || entry.title?.toLowerCase().includes(query);
      list.children[index].hidden = !show;
      if (show) matches.push(index);
    }
    empty.hidden = matches.length > 0;
    list.hidden = !matches.length;
    highlight(matches[0] ?? -1);
  }

  // Only the trigger is needed until the chooser opens. An installation
  // may have hundreds of workspaces, including in the hidden start page.
  function populate() {
    matches = entries.map((_, i) => i);
    list.hidden = false;
    if (empty) empty.hidden = true;
    list.replaceChildren(...entries.map(({ label, title }, i) => el('div', {
      id: id + '-' + i, class: 'workspace-option', role: 'option', title: title || label,
      'aria-selected': String(chosen === i), onclick: () => choose(i),
    }, searchable && folderIcon(16), optionIcon?.(label), el('span', { text: label }), checkIcon(15))));
  }

  function open(index = chosen, focusSearch = true) {
    if (trigger.disabled || !entries.length || isOpen()) return;
    if (search) search.value = '';
    populate();
    popup.showPopover();
    tracking = new AbortController();
    const { signal } = tracking;
    window.addEventListener('resize', schedulePosition, { signal });
    window.visualViewport?.addEventListener('resize', schedulePosition, { signal });
    window.visualViewport?.addEventListener('scroll', schedulePosition, { signal });
    document.addEventListener('focusin', event => {
      if (!root.contains(event.target)) close();
    }, { signal });
    root.closest('.new-session-body, .empty-stage')?.addEventListener('scroll', schedulePosition, { signal });
    trigger.setAttribute('aria-expanded', 'true');
    position();
    if (!isOpen()) return;
    if (search && focusSearch) search.focus({ preventScroll: true });
    highlight(Math.max(0, index));
  }

  function close() {
    if (isOpen()) popup.hidePopover();
  }

  popup.addEventListener('beforetoggle', event => {
    if (event.newState !== 'closed') return;
    tracking?.abort();
    if (frame != null) cancelAnimationFrame(frame);
    frame = null;
    active = -1;
    matches = [];
    list.replaceChildren();
    trigger.setAttribute('aria-expanded', 'false');
    (search || trigger).removeAttribute('aria-activedescendant');
  });

  function choose(index) {
    close();
    trigger.focus({ preventScroll: true });
    if (index === chosen || !entries[index]) return;
    setValue(index);
    onChange(entries[index].value);
  }

  function handleKey(event) {
    if (event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey) return;
    const expanded = isOpen();
    const editing = event.target === search;
    const index = matches.indexOf(active);
    switch (event.key) {
      case 'Escape':
        if (!expanded) return;
        close();
        trigger.focus({ preventScroll: true });
        break;
      case 'Tab':
        if (!search && expanded) choose(active);
        return;
      case ' ':
      case 'Enter':
        if (editing && event.key === ' ') return;
        if (!expanded) open();
        else if (active >= 0) choose(active);
        else if (add && !add.parentElement.hidden) add.focus();
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        if (!expanded) open();
        else if (event.altKey && event.key === 'ArrowUp') choose(active);
        else if (matches.length) highlight(matches[Math.max(0, Math.min(matches.length - 1,
          index + (event.key === 'ArrowDown' ? 1 : -1)))]);
        break;
      case 'Home':
      case 'End':
        if (editing && search.value) return;
        if (!expanded) open(event.key === 'Home' ? 0 : entries.length - 1);
        else highlight(event.key === 'Home' ? matches[0] : matches.at(-1));
        break;
      default: {
        if (editing || event.key.length !== 1 || event.altKey) return;
        if (search) {
          open();
          search.value = event.key;
          filter();
        } else {
          const match = entries.findIndex(entry => entry.label.startsWith(event.key));
          if (match >= 0) expanded ? highlight(match) : open(match);
        }
      }
    }
    event.stopPropagation();
    event.preventDefault();
  }

  function setValue(index) {
    chosen = index;
    const value = entries[index];
    caption.textContent = value?.label || '请重新选择工作目录';
    if (optionIcon) {
      trigger.querySelector('.rw-agent-icon')?.remove();
      if (value) trigger.prepend(optionIcon(value.label));
    }
    trigger.title = value?.title || caption.textContent;
    for (const [i, option] of Array.from(list.children).entries()) {
      option.setAttribute('aria-selected', String(index === i));
    }
  }

  function update(items, value, disabled, allowAdd = false, allowHistory = false) {
    if (add) add.parentElement.hidden = !allowAdd;
    if (history) history.hidden = !allowHistory;
    const changed = entries.length !== items.length || items.some((item, i) =>
      item.value !== entries[i].value || item.label !== entries[i].label || item.title !== entries[i].title);
    const previous = entries[active]?.value;
    if (changed) entries = items;
    const index = items.findIndex(entry => entry.value === value);
    trigger.disabled = disabled || !items.length;
    if (trigger.disabled) close();
    if (changed || index !== chosen) setValue(index);
    if (changed && isOpen()) {
      populate();
      if (search) filter();
      const next = entries.findIndex(entry => entry.value === previous);
      highlight(matches.includes(next) ? next : matches[0] ?? -1);
      schedulePosition();
    }
  }

  return { root, update, close, trigger };
}

const scopeChoices = [
  { value: 'all', label: '全部工作区' },
  { value: 'existing', label: '仅已有工作区' },
];

function createImportRow(host, label, scope, submit, clearNotice) {
  let choice = scope || 'all';
  const picker = createPicker(label + ' 导入范围', value => {
    choice = value;
    clearNotice();
  });
  const apply = el('button', {
    class: 'btn-secondary workspace-apply', type: 'button',
    onclick: () => submit({ host, scope: choice }),
  });
  const root = el('div', { class: 'workspace-choice' },
    el('span', { class: 'workspace-host', title: label }, agentIcon(label, 21), el('span', { text: label })),
    picker.root, apply);
  return {
    root, label,
    remove() {
      picker.close();
      root.remove();
    },
    update(saved, disabled) {
      if (saved !== scope) {
        scope = saved;
        choice = saved || 'all';
      }
      picker.update(scopeChoices, choice, disabled);
      apply.disabled = disabled;
      apply.textContent = saved ? '更新' : '导入';
      apply.setAttribute('aria-label', apply.textContent + ' ' + label + ' 历史');
    },
  };
}

function validName(name) {
  return name && name !== '.' && name !== '..' && !/[\\/\x00-\x1f]/.test(name);
}

const windowsPath = /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i;

function validFolder(path, parent) {
  return (windowsPath.test(path) || path.startsWith('/')) && !/[\x00-\x1f]/.test(path)
    && (parent || !/^(?:[a-z]:)?[\\/]+$/i.test(path));
}

// The service registers a single directory. A name creates a child directory,
// never a separate display alias or multiple roots.
export function workspaceRequest(folder, name = null) {
  const path = folder.trim();
  if (!validFolder(path, name !== null)) return null;
  if (name === null) return { path, create: false };
  const leaf = name.trim();
  if (!validName(leaf)) return null;
  const windows = windowsPath.test(path);
  const separator = windows && path.includes('\\') ? '\\' : '/';
  const parent = path.replace(windows ? /[\\/]+$/ : /\/+$/, '');
  return { path: parent + separator + leaf, create: true };
}

function createWorkspaceForm(submit, cancel, clearNotice) {
  let create = false;
  let busy = false;
  let alternatePath = '';
  let suggestedParent = '';
  const existing = el('button', {
    type: 'button', text: '已有文件夹', onclick: () => setMode(false),
  });
  const fresh = el('button', {
    type: 'button', text: '新建文件夹', onclick: () => setMode(true),
  });
  const name = el('input', {
    class: 'workspace-path', type: 'text', 'aria-label': '工作区名称',
    placeholder: '工作区名称', autocomplete: 'off', spellcheck: 'false',
  });
  const nameField = el('label', { class: 'workspace-field' }, folderIcon(17), name);
  const location = el('span', { class: 'workspace-environment' });
  const source = el('span', { class: 'workspace-field-label' });
  const folder = el('input', {
    class: 'workspace-path', type: 'text', autocomplete: 'off', spellcheck: 'false',
    placeholder: '输入文件夹的完整路径', maxlength: 4096,
  });
  const clear = el('button', {
    type: 'button', 'aria-label': '清除文件夹路径', class: 'btn-ghost icon-only compact',
    onclick: () => {
      folder.value = '';
      clearNotice();
      validate();
      folder.focus();
    },
  }, closeIcon(15));
  const parentName = el('span');
  const useCurrent = el('button', {
    type: 'button', class: 'workspace-use-current',
    onclick: () => {
      folder.value = suggestedParent;
      clearNotice();
      validate();
      (name.value.trim() ? folder : name).focus();
    },
  }, folderIcon(15), '使用当前工作区', parentName);
  const hint = el('div', { class: 'workspace-hint', id: 'workspace-hint-' + ++listId });
  folder.setAttribute('aria-describedby', hint.id);
  name.setAttribute('aria-describedby', hint.id);
  const apply = el('button', { class: 'btn-primary', type: 'submit' });
  const root = el('form', {
    class: 'workspace-editor',
    oninput: () => { clearNotice(); validate(); },
    onsubmit: event => {
      event.preventDefault();
      const input = workspaceRequest(folder.value, create ? name.value : null);
      if (input && !apply.disabled) submit(input);
    },
  },
    el('div', { class: 'workspace-modes', role: 'group', 'aria-label': '工作区来源' }, existing, fresh),
    nameField,
    el('div', { class: 'workspace-source' },
      el('div', { class: 'workspace-source-label' }, source, location),
      el('div', { class: 'workspace-field' }, folderIcon(17), folder, clear), useCurrent, hint),
    el('div', { class: 'workspace-submit' },
      el('button', { class: 'btn-ghost', type: 'button', text: '取消', onclick: cancel }), apply));

  function validate() {
    const input = workspaceRequest(folder.value, create ? name.value : null);
    apply.disabled = busy || !input || input.path.length > 4096;
    clear.hidden = !folder.value;
    const badName = create && name.value && !validName(name.value.trim());
    useCurrent.hidden = !create || !suggestedParent || Boolean(folder.value) || Boolean(badName);
    hint.hidden = !useCurrent.hidden;
    if (badName) {
      hint.textContent = '名称应为单个文件夹名，不能包含路径或使用 . 和 ..。';
    } else if (folder.value && !validFolder(folder.value.trim(), create)) {
      hint.textContent = '请输入宿主上的完整文件夹路径。';
    } else if (input?.path.length > 4096) {
      hint.textContent = '路径过长，请缩短名称或路径。';
    } else if (create) {
      hint.textContent = input ? '工作区路径：' + input.path + '（已存在时直接使用）' : '在已有文件夹内创建工作区。';
    } else {
      hint.textContent = '使用文件夹名称作为工作区名称。';
    }
  }

  function setMode(next) {
    if (create !== next) {
      create = next;
      [folder.value, alternatePath] = [alternatePath, folder.value];
      clearNotice();
    }
    existing.setAttribute('aria-pressed', String(!create));
    fresh.setAttribute('aria-pressed', String(create));
    nameField.hidden = !create;
    name.disabled = !create || busy;
    source.textContent = create ? '上级文件夹' : '源文件夹';
    folder.setAttribute('aria-label', source.textContent);
    apply.textContent = create ? '创建工作区' : '添加工作区';
    validate();
  }

  return {
    root,
    focus() { (create ? name : folder).focus({ preventScroll: true }); },
    reset() {
      root.reset();
      alternatePath = '';
      setMode(false);
    },
    update(store, disabled, current) {
      suggestedParent = workspaceParent(current, store.catalog?.workspaces);
      parentName.textContent = current?.label || '';
      useCurrent.title = suggestedParent;
      useCurrent.disabled = disabled;
      location.textContent = environmentLabel(store.status?.environment || store.catalog?.environment) || '本机';
      busy = disabled;
      existing.disabled = fresh.disabled = folder.disabled = clear.disabled = busy;
      name.disabled = !create || busy;
      validate();
    },
  };
}

// One composer follows the chosen installation. Reconcile from the store only
// when its value changes so a status refresh cannot move the caret or IME.
function createStartComposer(callbacks, folder, addFolder, importHistory) {
  let store, selected, draftKey, target, blocked = true;
  const agent = createPicker('Agent', value => {
    store.newAgent = value;
    callbacks.onAgentChange();
    if (!matchMedia('(pointer: coarse)').matches) input.focus({ preventScroll: true });
  }, { minWidth: 208, optionIcon: label => agentIcon(label, 17) });
  const pick = el('button', {
    type: 'button', class: 'workspace-trigger start-pick',
    onclick: () => store.status?.connections ? callbacks.onPickWorkspace(selected.host) : addFolder(),
  }, folderIcon(17), el('span', { text: '选择工作区' }));
  const imports = el('button', {
    type: 'button', class: 'btn-ghost compact start-history', text: '导入历史', onclick: importHistory,
  });
  const send = el('button', {
    type: 'button', class: 'btn-primary composer-circle-btn start-send',
    'aria-label': '新建并发送', onclick: submit,
  }, sendIcon(20));
  const input = el('textarea', {
    class: 'start-input', rows: 2, spellcheck: 'true',
    oninput: () => {
      if (!draftKey) return;
      if (input.value) store.initialDrafts.set(draftKey, input.value);
      else store.initialDrafts.delete(draftKey);
      send.disabled = blocked || !input.value.trim();
    },
    onkeydown: event => {
      if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (!event.repeat) submit();
    },
  });
  function submit() {
    if (send.disabled || blocked || !selected || !input.value.trim()) return;
    callbacks.onPickWorkspace(selected.host, input.value, target);
  }
  const model = el('span', { class: 'start-model-name' });
  const modelHint = el('span', { class: 'start-model', title: 'Agent 默认模型，创建后以会话为准' }, modelIcon(15), model);
  const reason = el('span', { class: 'start-reason', role: 'status' });
  const controls = el('div', { class: 'start-controls' }, folder.root, pick, agent.root);
  const root = el('div', { class: 'start-composer' }, controls,
    el('div', { class: 'start-input-box' }, input,
      el('div', { class: 'start-toolbar' }, imports, reason, modelHint, send)));
  function update(next, hosts, directory, disabled, allowImport) {
    store = next;
    selected = hosts.find(host => host.host === store.newAgent)
      || hosts.find(host => launchTarget(directory, host).workspaceId) || hosts[0];
    if (!selected) return;
    store.newAgent = selected.host;
    draftKey = firstDraftKey(store.status, selected);
    const text = store.initialDrafts.get(draftKey) ?? '';
    if (input.value !== text) input.value = text;
    const result = launchTarget(directory, selected);
    target = result.workspaceId;
    const managed = Boolean(store.status?.connections);
    const chooseOnSend = managed && !directory && selected.hostRef;
    pick.hidden = Boolean(directory);
    pick.disabled = disabled;
    folder.root.hidden = !directory;
    imports.hidden = !allowImport || Boolean(directory);
    imports.disabled = disabled;
    agent.update(hosts.map(host => ({ value: host.host, label: host.label })), selected.host, disabled);
    input.setAttribute('aria-label', '给 ' + selected.label + ' 发送第一条消息');
    input.placeholder = chooseOnSend ? '输入消息，发送时选择工作目录' : '输入消息，Enter 发送，Shift + Enter 换行';
    input.readOnly = store.selectingSession || store.updatingWorkspaces;
    blocked = disabled || !store.bindingReady || (!target && !chooseOnSend);
    send.disabled = blocked || !text.trim();
    send.title = chooseOnSend ? '选择工作区并发送' : '新建并发送 (Enter)';
    const hint = target || chooseOnSend ? '' : result.reason;
    reason.textContent = hint;
    reason.hidden = !hint;
    model.textContent = selected.catalogModel || '';
    modelHint.hidden = !model.textContent || Boolean(hint);
  }
  return { root, update };
}

export function createSessionLauncher(callbacks, { startPage = false } = {}) {
  let currentStore;
  let step = 'launch';
  let lastNotice;
  const feedback = el('div', { class: 'workspace-feedback', role: 'status' });
  const clearNotice = () => { feedback.textContent = ''; };
  const heading = startPage ? 'Rovewire 工作台' : '新建会话';
  const title = el('span', { text: heading });
  const back = el('button', {
    class: 'btn-ghost icon-only', type: 'button', title: '返回新建会话', hidden: true, onclick: goBack,
  }, backIcon(18));
  const hostsList = el('div', { class: 'launch-hosts' });
  let hostVersion;
  const connect = el('button', {
    type: 'button', class: 'btn-secondary', text: 'Agent 与连接', onclick: () => callbacks.onConnections(connect),
  });
  function addFolder() {
    if (currentStore.status?.connections) callbacks.onDirectory('workspace');
    else showStep('add');
  }
  const hintText = el('span');
  const reload = el('button', { type: 'button', class: 'btn-secondary', text: '刷新目录', onclick: callbacks.onRefresh });
  const diagnose = el('button', {
    type: 'button', id: startPage ? 'launch-diagnose-btn' : null, class: 'btn-ghost', text: '查看诊断',
    onclick: () => callbacks.onToggleDiagnostics('overview', diagnose.id),
  });
  const message = el('div', { class: 'launch-message launch-guidance', role: 'status' },
    hintText, el('div', { class: 'launch-guidance-actions' }, connect, reload, diagnose));
  const folder = createPicker('工作目录', key => {
    currentStore.newWorkspaceKey = key;
    clearNotice();
    render(currentStore);
  }, { searchable: true, onAdd: addFolder });
  const startFolder = createPicker('工作目录', key => {
    currentStore.newWorkspaceKey = key;
    clearNotice();
    render(currentStore);
  }, { searchable: true, minWidth: 304, onAdd: addFolder, onHistory: () => showStep('history') });
  const start = createStartComposer({
    ...callbacks,
    onAgentChange() { clearNotice(); render(currentStore); },
  }, startFolder, addFolder, () => showStep('history'));
  const add = el('button', {
    type: 'button', class: 'workspace-action', onclick: addFolder,
  }, plusIcon(17), '添加工作区');
  const imports = el('button', {
    type: 'button', class: 'workspace-action', onclick: () => showStep('history'),
  }, historyIcon(21), el('span', { text: '导入历史会话' }), chevronIcon(16));
  const actions = el('div', { class: 'workspace-actions' }, add, imports);
  const launch = el('div', { class: 'launch-start' },
    el('div', { class: 'launch-folder' }, folder.root), message, hostsList, start.root, actions);
  const editor = createWorkspaceForm(callbacks.onWorkspaces, goBack, clearNotice);
  const history = el('div', { class: 'workspace-history' },
    el('div', { class: 'workspace-hint', text: '为每个 Agent 选择要导入的会话范围。' }));
  const rows = new Map();
  const root = el('div', { class: 'session-launcher', onkeydown: event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || root.querySelector(':popover-open')) return;
    if (goBack()) {
      event.preventDefault();
      event.stopPropagation();
    }
  } }, launch, editor.root, history, feedback);

  function showStep(next, focus = true) {
    const previous = step;
    step = next;
    root.querySelector(':popover-open')?.hidePopover();
    clearNotice();
    title.textContent = step === 'add' ? '添加工作区' : step === 'history' ? '导入历史会话' : heading;
    back.hidden = step === 'launch';
    launch.hidden = step !== 'launch';
    editor.root.hidden = step !== 'add';
    history.hidden = step !== 'history';
    if (previous === 'add' || step === 'add') editor.reset();
    if (!focus) return;
    const page = step === 'add' ? editor.root : step === 'history' ? history : launch;
    reveal(page, step === 'launch' ? 'translateX(-10px)' : 'translateX(14px)', true);
    const scroller = root.closest('.new-session-body, .empty-stage');
    if (scroller) scroller.scrollTop = 0;
    if (step === 'add') editor.focus();
    else if (step === 'history') history.querySelector('button:enabled')?.focus({ preventScroll: true });
    else {
      const target = !start.root.hidden ? start.root.querySelector(matchMedia('(pointer: coarse)').matches
        ? '.workspace-picker:not([hidden]) .workspace-trigger:enabled, .start-pick:not([hidden]):enabled' : '.start-input')
        : previous === 'history' && !imports.hidden ? imports
        : folder.root.hidden ? add : folder.trigger;
      target?.focus({ preventScroll: true });
    }
  }

  function goBack() {
    if (step === 'launch') return false;
    showStep('launch');
    return true;
  }

  function updateHistory(scopes, hosts, disabled) {
    for (const [host, row] of rows) {
      if (!Object.hasOwn(scopes, host)) {
        row.remove();
        rows.delete(host);
      }
    }
    for (const [host, scope] of Object.entries(scopes)) {
      const label = hosts.find(h => h.host === host)?.label || host;
      let row = rows.get(host);
      if (!row || row.label !== label) {
        row?.remove();
        row = createImportRow(host, label, scope, callbacks.onWorkspaces, clearNotice);
        rows.set(host, row);
        history.append(row.root);
      }
      row.update(scope, disabled);
    }
  }

  function showFeedback(store) {
    const notice = store.workspaceNotice;
    if (notice === lastNotice) return;
    lastNotice = notice;
    if (!notice) return clearNotice();
    if (notice.saved && !notice.host && step === 'add' && !root.closest('[inert]') &&
        getComputedStyle(root).visibility === 'visible') {
      showStep('launch');
    }
    feedback.setAttribute('role', notice.kind === 'error' ? 'alert' : 'status');
    feedback.textContent = notice.text;
    const row = step === 'history' && rows.get(notice.host);
    if (row) row.root.after(feedback);
    else root.append(feedback);
    if (root.getClientRects().length) feedback.scrollIntoView({ block: 'nearest' });
  }

  function render(store) {
    currentStore = store;
    const directories = workspaceChoices(store.catalog?.workspaces);
    const hosts = getHostEntries(store.status, store.catalog);
    const managed = store.status?.connections;
    const disabled = store.selectingSession || store.updatingWorkspaces || managed?.updating ||
      !store.sseConnected || !gatewayReady(store.status);
    const scopes = !managed && callbacks.onWorkspaces && store.catalog?.importScopes;
    if (managed && step !== 'launch') showStep('launch', false);
    const current = directories.find(dir => dir.key === store.newWorkspaceKey);
    const online = hosts.filter(host => host.connected && host.hostRef);
    const canStart = (startPage || !directories.length) && (managed || directories.length || scopes) &&
      callbacks.onPickWorkspace && store.catalog && !store.catalogError && online.length > 0;
    const allowHistory = Boolean(scopes && Object.keys(scopes).length);
    const allowAdd = Boolean(scopes || (managed && callbacks.onDirectory));
    const unavailable = store.catalogError || !directories.length;
    const options = directories.map(dir => ({ value: dir.key, label: dir.label, title: dir.fullPath }));
    start.root.hidden = !canStart;
    folder.root.hidden = unavailable || Boolean(canStart);
    add.hidden = !scopes || !unavailable;
    imports.hidden = !allowHistory;
    actions.hidden = Boolean(canStart) || (add.hidden && imports.hidden);
    add.disabled = imports.disabled = disabled;
    editor.update(store, disabled || !scopes, unavailable ? null : current);
    updateHistory(scopes || {}, hosts, disabled);
    message.hidden = Boolean(canStart) || !unavailable;
    if (canStart) {
      startFolder.update(options, store.newWorkspaceKey, disabled, allowAdd, allowHistory);
      start.update(store, online, current, disabled, allowHistory);
      if (hostVersion) {
        hostVersion = null;
        hostsList.replaceChildren();
      }
      showFeedback(store);
      return;
    }
    startFolder.close();
    if (unavailable) {
      folder.update([], '', true);
      const loading = !store.catalog && !store.catalogError;
      const hint = workbenchHint(store.status);
      const text = hint || (store.catalogError ? '无法获取工作目录' : loading
        ? '正在加载工作目录…' : managed ? '暂无可用的 Agent' : '尚未发现工作目录');
      if (hintText.textContent !== text) hintText.textContent = text;
      connect.hidden = !managed || !callbacks.onConnections || store.catalogError || !gatewayReady(store.status);
      reload.hidden = !connect.hidden || loading || !gatewayReady(store.status);
      diagnose.hidden = !startPage || !callbacks.onToggleDiagnostics || !connect.hidden ||
        !(hint || store.catalogError) || store.status?.gateway?.state === 'starting';
      if (hostVersion) {
        hostVersion = null;
        hostsList.replaceChildren();
      }
      showFeedback(store);
      return;
    }

    folder.update(options, store.newWorkspaceKey, disabled, allowAdd);
    const choices = hosts.map(host => {
      const { workspaceId, reason } = launchTarget(current, host);
      const hint = reason || host.catalogModel || (host.credentials !== null && store.status?.model) || '';
      return { host: host.host, label: host.label, workspaceId, hint };
    });
    const version = JSON.stringify([disabled, choices]);
    if (hostVersion !== version) {
      hostVersion = version;
      const focused = hostsList.querySelector('button:focus')?.dataset.host;
      hostsList.replaceChildren(...choices.map(({ host, label, workspaceId, hint }) => el('button', {
        class: 'launch-host', type: 'button', 'data-host': host,
        title: hint || label, disabled: !workspaceId || disabled,
        onclick: () => callbacks.onCreateSession(host, workspaceId),
      },
      agentIcon(label || host, 21),
      el('span', { class: 'launch-details' },
        el('strong', { text: label }),
        hint && el('span', { text: hint })
      ),
      workspaceId && chevronIcon(16))));
      if (!hosts.length) hostsList.append(el('div', { class: 'launch-message', text: '尚未发现可用的 Agent' }));
      if (focused) [...hostsList.children].find(button => button.dataset.host === focused)?.focus({ preventScroll: true });
    }
    showFeedback(store);
  }

  showStep('launch', false);
  return { root, render, back, title, goBack, reset: () => showStep('launch', false) };
}
