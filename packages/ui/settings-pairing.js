import { el, reveal, svgEl, syncChildren } from './dom.js';
import { folderIcon, shieldIcon } from './icons.js';
import { createSettingsPage, settingsButton } from './settings-page.js';
import { environmentLabel } from './state.js';

const messages = new Map([
  ['invalid_code', '配对码不正确，请核对大小写后重试。'],
  ['code_expired', '配对码已过期，请使用对方电脑上显示的新配对码。'],
  ['denied', '对方已拒绝配对请求。'],
  ['disconnected', '连接已中断，请重新连接。'],
  ['discovery_unavailable', '暂时无法查找电脑，请检查局域网连接后重试。'],
  ['invalid_identity', '无法核实设备身份，请重新查找电脑。'],
  ['invite_closed', '配对信息已关闭，请重新显示配对信息。'],
  ['pairing_busy', '已有配对请求正在处理，请稍后再试。'],
  ['no_workspaces', '暂无可用工作区，请检查本机的工作区授权。'],
  ['workspace_unavailable', '工作区已变更，请重新选择。'],
  ['stale_revision', '配对或授权已变更，请核对后重试。'],
  ['peer_unavailable', '无法连接这台电脑，请确认双方在同一局域网内。'],
  ['already_paired', '已有配对设备，请先解除原有配对。'],
  ['lan_unavailable', '局域网连接暂不可用，请检查网络后重试。'],
  ['rate_limited', '操作过于频繁，请稍后再试。'],
]);

function message(error) {
  return messages.get(error?.code || error) || '操作未完成，请稍后重试。';
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function identity(device) {
  const id = device.id;
  const short = id.length > 16 ? id.slice(0, 4) + '…' + id.slice(-4) : id;
  return [environmentLabel(device.platform), short].filter(Boolean).join(' · ');
}

function deviceCopy(device) {
  return el('div', { class: 'setting-copy' },
    el('bdi', { class: 'setting-name', text: device.name }),
    el('bdi', { class: 'setting-note', text: identity(device), title: device.id }));
}

function pairingDialog(title, device, note, ...children) {
  const copy = deviceCopy(device);
  copy.id = 'pairing-device';
  const dialog = el('dialog', {
    class: 'agent-dialog pairing-dialog', 'aria-labelledby': 'pairing-title',
    'aria-describedby': 'pairing-device pairing-note',
    oncancel: event => { event.preventDefault(); close(); },
    onclose: close,
  }, el('h2', { id: 'pairing-title', text: title }), copy,
  el('p', { id: 'pairing-note', text: note }), ...children);
  function close() {
    const input = dialog.querySelector('input');
    if (input) input.value = '';
    if (dialog.open) dialog.close();
    dialog.remove();
  }
  document.body.append(dialog);
  dialog.showModal();
  reveal(dialog, 'translateY(6px)');
  return { dialog, close };
}

function grouped(code) {
  return code.replace(/(.{4})(?=.)/g, '$1-');
}

const validCode = /^[a-zA-Z0-9]{16}$/;
const compactCode = value => value.replace(/[\s-]/g, '');

function codeDialog(device, join) {
  const error = el('span', { class: 'setting-feedback', role: 'alert', id: 'pairing-code-error' });
  const input = el('input', {
    class: 'pairing-input', type: 'text', dir: 'ltr', autofocus: true, autocomplete: 'off',
    autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: '••••-••••-••••-••••',
    'aria-label': '配对码', 'aria-describedby': 'pairing-note pairing-code-error',
  });
  const cancel = settingsButton('取消', () => prompt.close(), 'btn-ghost');
  const submit = settingsButton('发送配对请求', () => {
    const code = compactCode(input.value);
    if (!prompt.dialog.open || !validCode.test(code)) return;
    prompt.close();
    join(code);
  }, 'btn-primary');
  submit.disabled = true;
  // A single field accepts both raw and grouped pastes. Keep the caret next
  // to the same character when regrouping an edit in the middle of the code.
  function format() {
    const code = compactCode(input.value);
    submit.disabled = !validCode.test(code);
    const invalid = /[^a-zA-Z0-9]/.test(code) || code.length > 16;
    input.setAttribute('aria-invalid', String(invalid));
    setText(error, invalid ? '请输入 16 位英文字母或数字。' : '');
    if (invalid || input.value === grouped(code)) return;
    const before = compactCode(input.value.slice(0, input.selectionStart));
    input.value = grouped(code);
    const caret = grouped(before).length;
    input.setSelectionRange(caret, caret);
  }
  input.addEventListener('input', event => { if (!event.isComposing) format(); });
  input.addEventListener('compositionend', format);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      submit.click();
    }
  });
  const prompt = pairingDialog('输入配对码', device, '输入对方电脑上显示的 16 位配对码，字母区分大小写。',
    input, error, el('div', { class: 'agent-actions' }, cancel, submit));
  return prompt;
}

function deviceList(container, connect) {
  const rows = new Map();
  return (devices, localId) => {
    const ids = new Set();
    for (const device of devices) {
      const { id, name } = device;
      if (!id || id === localId || ids.has(id)) continue;
      ids.add(id);
      const existing = rows.get(id)?.device;
      if (existing && existing.name === name && existing.platform === device.platform) continue;
      const button = settingsButton('连接', () => {
        if (container.contains(button) && rows.get(id)?.device === device) connect(device);
      });
      button.classList.add('setting-control');
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-label', '连接 ' + name + ' · ' + identity(device));
      const node = el('div', { class: 'setting-row' }, deviceCopy(device), button);
      rows.set(id, { device, node });
    }
    for (const id of rows.keys()) if (!ids.has(id)) rows.delete(id);
    syncChildren(container, [...rows.values()].map(row => row.node));
    return rows;
  };
}

// Draw the matrix locally. A white margin of four modules surrounds every
// edge, independent of the theme and of the display's pixel ratio.
function pairingQR(rows) {
  const size = rows?.length;
  if (!Array.isArray(rows) || !size || size > 177 ||
      rows.some(row => typeof row !== 'string' || row.length !== size || /[^01]/.test(row))) return null;
  const path = [];
  rows.forEach((row, y) => {
    for (const run of row.matchAll(/1+/g)) {
      path.push('M' + (run.index + 4) + ' ' + (y + 4) + 'h' + run[0].length + 'v1h-' + run[0].length + 'z');
    }
  });
  const width = size + 8;
  return svgEl('svg', {
    class: 'pairing-qr', viewBox: '0 0 ' + width + ' ' + width, 'shape-rendering': 'crispEdges',
    role: 'img', 'aria-label': '本机配对二维码',
  }, svgEl('rect', { width, height: width, fill: 'white' }), svgEl('path', { d: path.join(''), fill: 'black' }));
}

function workspaceChoices(onChange) {
  const list = el('div');
  const hint = el('span', { class: 'setting-note' });
  const element = el('fieldset', { class: 'pairing-choices' },
    el('legend', { class: 'setting-name', text: '允许访问的工作区' }), list, hint);
  const choices = new Map();
  function selected() {
    return [...choices.keys()].filter(id => choices.get(id).input.checked);
  }
  function explain() {
    const ids = selected();
    setText(hint, ids.length ? '对方可查看所选工作区的文件和会话，使用本机 Agent 发送消息和确认操作。请只授权信任的电脑。' :
      (choices.size ? '未选择工作区。' : '暂无可用工作区。') + '对方无法访问任何目录。');
    onChange?.(ids);
  }
  function update(workspaces, granted = []) {
    const ids = new Set(workspaces.map(row => row.id));
    for (const id of choices.keys()) if (!ids.has(id)) choices.delete(id);
    for (const { id, name } of workspaces) {
      if (choices.get(id)?.name === name) continue;
      const input = el('input', { type: 'checkbox', value: id, onchange: explain });
      input.checked = granted.some(row => row.id === id);
      const label = el('label', { class: 'setting-directory' }, input, folderIcon(16),
        el('bdi', { class: 'setting-path', text: name }));
      choices.set(id, { name, label, input });
    }
    syncChildren(list, [...choices.values()].map(choice => choice.label));
    explain();
  }
  return { element, selected, update };
}

function sameGrants(workspaces, ids) {
  const current = new Set(workspaces.map(({ id }) => id));
  return current.size === ids.length && ids.every(id => current.has(id));
}

const descriptions = {
  connecting: '正在连接已配对的电脑。',
  connected: '断开连接会保留配对记录和工作区授权。',
  retrying: '重试间隔逐次延长，最多自动重试 5 次。',
  exhausted: '已停止自动重试，仍可接听对方的连接。',
  paused: '已手动断开，配对记录和工作区授权仍然保留。',
  disconnected: '请确认两台电脑在同一局域网内，然后重试。',
};

function connectionStatus(peer, seconds) {
  switch (peer.state) {
    case 'connecting': return '正在连接…';
    case 'connected': return '已连接';
    case 'retrying': {
      const attempt = peer.attempt ? '第 ' + peer.attempt + ' / 5 次' : '自动';
      return seconds > 0 ? seconds + ' 秒后进行' + attempt + '重试' : '正在进行' + attempt + '重试';
    }
    case 'exhausted': return '已重试 5 次';
    case 'paused': return '已断开';
    default: return '未连接';
  }
}

export function createPairingPage(callbacks) {
  const page = createSettingsPage({
    id: 'pairing', title: '配对与连接', category: '工作台', icon: () => shieldIcon(18),
    description: '每台电脑只能配对一台设备。',
  });
  const local = el('bdi', { class: 'pairing-local' });
  page.intro.append(local);
  const notice = el('p', { class: 'setting-feedback', role: 'alert' });
  page.content.append(notice);
  const setup = page.section('局域网配对');
  const discover = settingsButton('连接其他电脑', () => start('discover'));
  setup.row('discover', '作为控制端', '自动查找同一局域网内正在显示配对信息的电脑。', discover,
    '连接其他电脑 发现设备 输入配对码');
  const progress = el('p', { class: 'setting-feedback pairing-progress', role: 'status' });
  const computers = el('div', { id: 'pairing-computers' });
  discover.setAttribute('aria-controls', computers.id);
  setup.group.append(progress, computers);
  const invite = settingsButton('显示配对信息', () => start('invite'));
  setup.row('invite', '允许其他电脑连接本机', '请先核对设备，再选择允许对方访问的工作区。', invite,
    '被控端 配对码 配对信息 二维码 授权');
  const hosting = el('div', { id: 'pairing-host' });
  const hostStatus = el('p', { class: 'setting-feedback pairing-progress', role: 'status' });
  const countdown = el('span', { class: 'setting-note pairing-countdown', role: 'timer' });
  invite.setAttribute('aria-controls', hosting.id);
  setup.group.append(hostStatus, hosting);

  const paired = page.section('已配对设备');
  const toggle = settingsButton('断开', () => manage(canDisconnect() ? 'disconnect' : 'retry'));
  const status = el('span', { class: 'pairing-status setting-note', role: 'status' });
  const device = paired.row('peer', '设备', '', toggle, '连接状态 断开 重试');
  const name = device.querySelector('.setting-name');
  const details = device.querySelector('.setting-note');
  device.querySelector('.setting-copy').append(status);
  const adjust = settingsButton('调整授权', () => editor ? closeEditor() : manage('inspect'));
  const grants = paired.row('workspaces', '已授权工作区', '', adjust).querySelector('.setting-note');
  const grantPanel = el('div', { id: 'pairing-grants' });
  adjust.setAttribute('aria-controls', grantPanel.id);
  paired.group.append(grantPanel);
  const unpair = settingsButton('解除配对', confirmUnpair, 'btn-secondary is-danger-text');
  unpair.setAttribute('aria-haspopup', 'dialog');
  const note = paired.row('relationship', '配对关系', '', unpair).querySelector('.setting-note');

  let peer, localId, instance, blocked, modal, timer, pending, serviceError, editor;
  let active, flow, poll, syncing;
  let sequence = 0;

  function updateActions() {
    const searching = flow?.action === 'discover';
    const showing = flow?.action === 'invite';
    const unavailable = blocked || Boolean(peer) || syncing;
    discover.disabled = unavailable || showing;
    invite.disabled = unavailable || searching;
    discover.setAttribute('aria-expanded', String(searching));
    invite.setAttribute('aria-expanded', String(showing));
    setText(discover, flow?.target ? '取消连接' : searching ? '停止查找' : '连接其他电脑');
    setText(invite, showing ? '隐藏配对信息' : '显示配对信息');
  }

  async function cancelInteraction(id) {
    try {
      await callbacks.onPairing({ action: 'cancel', flow: id });
    } catch {
      if (id === sequence && active && !document.hidden && !peer && !flow && !notice.textContent) {
        notice.textContent = '未能确认配对已停止，请检查本机服务。';
      }
    }
  }

  function stop(cancel = true) {
    clearTimeout(poll);
    const previous = flow;
    clearInvitation();
    flow = null;
    syncing = false;
    modal?.close();
    modal = null;
    progress.textContent = '';
    hostStatus.textContent = '';
    computers.replaceChildren();
    updateActions();
    if (cancel && previous) void cancelInteraction(previous.id);
  }

  function start(action) {
    if (!active || document.hidden || blocked || peer || syncing) return;
    if (flow) return stop();
    notice.textContent = '';
    flow = { action, id: ++sequence };
    updateActions();
    if (action === 'discover') {
      flow.updateList = deviceList(computers, openCode);
      progress.textContent = '正在查找局域网内的电脑…';
    } else {
      hostStatus.textContent = '正在生成配对信息…';
    }
    void request({ action });
  }

  function openCode(device) {
    const current = flow;
    if (current?.action !== 'discover' || current.target || modal?.dialog.open || !active || document.hidden) return;
    notice.textContent = '';
    modal = codeDialog(device, code => {
      if (flow !== current || current.target || document.hidden) return;
      current.target = device;
      updateActions();
      computers.replaceChildren();
      progress.textContent = '正在连接 ' + device.name + '…';
      discover.focus({ preventScroll: true });
      void request({ action: 'join', id: device.id, code });
    });
    modal.device = device;
  }

  function showDiscovery(result) {
    if (flow.target) {
      if (result.joining && result.joining.id !== flow.target.id) return fail('invalid_identity');
      setText(progress, '已发送配对请求，正在等待 ' + flow.target.name + ' 确认。');
      return;
    }
    const rows = flow.updateList(result.discovered || [], localId);
    if (modal?.dialog.open && rows.get(modal.device.id)?.device !== modal.device) {
      modal.close();
      notice.textContent = message('peer_unavailable');
    }
    setText(progress, rows.size ? '已发现 ' + rows.size + ' 台电脑' :
      '正在查找电脑…请在对方电脑上打开「显示配对信息」。');
  }

  function clearInvitation() {
    clearTimeout(timer);
    // The article stays mounted even when leaving settings. Drop both
    // representations, including the timer's reference to the old subtree.
    countdown.remove();
    hosting.replaceChildren();
    if (flow) {
      flow.expiresAt = null;
      flow.approval = null;
    }
  }

  function tickInvitation() {
    clearTimeout(timer);
    const remaining = flow.expiresAt - Date.now();
    if (remaining <= 0) {
      clearInvitation();
      hostStatus.textContent = '正在更新配对信息…';
      return;
    }
    const seconds = Math.ceil(remaining / 1000);
    const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    setText(countdown, flow.approval ? '请在 ' + time + ' 内确认' : time + ' 后自动更新');
    timer = setTimeout(tickInvitation, (remaining - 1) % 1000 + 1);
  }

  function showRequest(device, workspaces) {
    const { id, approvalId } = device;
    if (flow.approval?.approvalId !== approvalId || flow.approval.id !== id) {
      const picker = workspaceChoices();
      const approval = flow.approval = { id, approvalId, picker };
      function respond(action) {
        if (flow?.approval !== approval || document.hidden || Date.now() >= flow.expiresAt) return;
        const input = { action, id, approvalId };
        if (action === 'accept') input.workspaces = picker.selected();
        clearInvitation();
        hostStatus.textContent = action === 'accept' ? '正在确认配对…' : '正在拒绝请求…';
        void request(input);
      }
      const actions = el('div', { class: 'setting-actions' },
        settingsButton('拒绝', () => respond('deny')),
        settingsButton('确认配对', () => respond('accept'), 'btn-primary'));
      hosting.replaceChildren(el('div', { class: 'setting-row' }, deviceCopy(device), countdown),
        picker.element, actions);
      hostStatus.textContent = '收到配对请求，请核对对方的电脑名称和设备标识。';
      reveal(hosting, 'translateY(4px)', true);
    }
    flow.approval.picker.update(workspaces);
  }

  function showInvitation({ invite, pending, workspaces = [] }) {
    const expiresAt = invite?.expiresAt ?? (pending && flow.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      clearInvitation();
      setText(hostStatus, '正在更新配对信息…');
      return;
    }
    if (expiresAt !== flow.expiresAt) clearInvitation();
    flow.expiresAt = expiresAt;
    if (pending) {
      if (!pending.approvalId) return fail('invite_closed');
      showRequest(pending, workspaces);
    } else if (flow.approval || !hosting.firstElementChild) {
      flow.approval = null;
      const qr = pairingQR(invite.qr);
      if (!qr || !validCode.test(invite.code)) return fail('invite_closed');
      hostStatus.textContent = '';
      const copy = el('div', { class: 'setting-copy' },
        el('span', { class: 'setting-name', text: '一次性配对码' }),
        el('code', { class: 'pairing-code', dir: 'ltr', text: grouped(invite.code) }),
        el('span', { class: 'setting-note', text: '字母区分大小写。配对码和二维码每 3 分钟同时更新。' }),
        countdown);
      hosting.replaceChildren(el('div', { class: 'setting-row pairing-credentials' }, copy, qr));
    }
    tickInvitation();
  }

  function fail(error) {
    stop();
    notice.textContent = message(error);
  }

  // Poll only while a user-initiated flow is visible. A command supersedes
  // any outstanding snapshot, including one from a previous visit.
  function inspect() {
    if (!flow || document.hidden) return;
    void request({ action: 'inspect' });
  }

  async function request(input) {
    clearTimeout(poll);
    const ticket = flow.ticket = {};
    let result;
    try {
      result = await callbacks.onPairing({ ...input, flow: flow.id });
    } catch (error) {
      if (flow?.ticket !== ticket) return;
      if (error?.code === 'stale_revision' && (input.action === 'accept' || input.action === 'deny')) {
        notice.textContent = '配对请求已变更，请重新核对。';
        return inspect();
      }
      fail(error);
      return;
    }
    if (flow?.ticket !== ticket || document.hidden) return;
    if (result?.error) return fail(result.error);
    if (result?.local?.id !== localId) return fail('invalid_identity');
    if (result.peer) {
      // The command can finish before the workbench receives its status.
      // Retire the secret now and keep both entry points closed until then.
      const feedback = flow.action === 'invite' ? hostStatus : progress;
      stop(false);
      syncing = true;
      updateActions();
      feedback.textContent = '配对已完成，正在同步连接状态…';
      return;
    }
    if (flow.action === 'invite') showInvitation(result);
    else showDiscovery(result);
    if (flow?.ticket === ticket) poll = setTimeout(inspect, 1000);
  }

  function canDisconnect() {
    return ['connected', 'connecting', 'retrying'].includes(peer?.state);
  }

  function confirmUnpair() {
    if (!active || document.hidden || blocked || pending || !peer || modal?.dialog.open) return;
    const target = peer.id;
    const cancel = settingsButton('取消', () => prompt.close(), 'btn-ghost');
    cancel.setAttribute('autofocus', '');
    const confirm = settingsButton('确认解除配对', () => {
      if (!prompt.dialog.open) return;
      prompt.close();
      if (peer?.id === target && modal === prompt) void manage('unpair');
    }, 'btn-secondary is-danger-text');
    const prompt = pairingDialog('解除配对', peer, '将断开连接并移除配对记录。再次连接需要重新配对。',
      el('div', { class: 'agent-actions' }, cancel, confirm));
    modal = prompt;
  }

  function updateManagement() {
    const busy = blocked || Boolean(pending);
    toggle.disabled = unpair.disabled = busy || Boolean(editor);
    adjust.disabled = busy;
    adjust.hidden = peer?.role !== 'host';
    adjust.setAttribute('aria-expanded', String(Boolean(editor)));
    setText(adjust, editor ? '取消调整' : pending?.action === 'inspect' ? '正在读取…' : '调整授权');
  }

  function closeEditor() {
    editor = null;
    grantPanel.replaceChildren();
    updateManagement();
  }

  function editGrants(result) {
    if (result?.peer?.id !== peer.id || result.peer.revision !== peer.revision ||
        result.peer.role !== 'host' || result.local?.id !== localId ||
        !Array.isArray(result.workspaces)) {
      notice.textContent = message('workspace_unavailable');
      return;
    }
    const granted = result.peer.workspaces;
    const save = settingsButton('保存授权', () => {
      if (editor !== picker || peer.role !== 'host') return;
      void manage('grants', picker.selected());
    }, 'btn-primary');
    const picker = workspaceChoices(ids => { save.disabled = sameGrants(granted, ids); });
    picker.update(result.workspaces, granted);
    editor = picker;
    grantPanel.replaceChildren(picker.element, el('div', { class: 'setting-actions' }, save));
    reveal(grantPanel, 'translateY(4px)', true);
  }

  async function manage(action, workspaces) {
    if (!active || document.hidden || blocked || pending || !peer || modal?.dialog.open) return;
    if ((action === 'inspect' || action === 'grants') && peer.role !== 'host') return;
    const request = pending = action === 'inspect' ? { action } : { action, revision: peer.revision };
    if (action === 'grants') request.workspaces = workspaces;
    notice.textContent = '';
    closeEditor();
    try {
      const result = await callbacks.onPairing(request);
      if (pending !== request) return;
      if (result?.error) notice.textContent = message(result.error);
      else if (action === 'inspect') editGrants(result);
    } catch (error) {
      if (pending === request) notice.textContent = message(error);
    } finally {
      if (pending === request) pending = null;
      if (active && peer) updateManagement();
    }
  }

  // The service owns the retry schedule. Only the remaining time ticks here.
  function updateStatus() {
    clearTimeout(timer);
    if (!active || !peer || document.hidden) return;
    const remaining = peer.state === 'retrying' && peer.nextRetryAt - Date.now();
    setText(status, blocked ? '正在重新连接本机服务' : connectionStatus(peer, Math.ceil(remaining / 1000)));
    status.classList.toggle('is-connected', !blocked && peer.state === 'connected');
    if (!blocked && remaining > 0) timer = setTimeout(updateStatus, (remaining - 1) % 1000 + 1);
  }

  function reset(cancel = true) {
    clearTimeout(timer);
    stop(cancel);
    pending = null;
    closeEditor();
    serviceError = null;
    notice.textContent = '';
  }

  function visibilityChanged() {
    if (!active) return;
    if (document.hidden) reset();
    else updateStatus();
  }
  page.sync = store => {
    const lan = store.status?.lan;
    page.available = Boolean(lan?.local && typeof callbacks.onPairing === 'function');
    page.keywords = lan?.peer?.role === 'host' ? '局域网 电脑 设备 调整授权' : '局域网 电脑 设备';
    paired.group.hidden = !lan?.peer;
    setup.group.hidden = Boolean(lan?.peer);
  };
  page.show = store => {
    const { lan } = store.status;
    const offline = !store.sseConnected || store.status.ready === false || callbacks.connectionView?.sessionReady === false;
    if (localId !== lan.local.id || instance !== store.status.instance || peer?.id !== lan.peer?.id ||
        peer?.role !== lan.peer?.role || blocked !== offline) reset(!lan.peer);
    const revised = peer && lan.peer && peer.revision !== lan.peer.revision;
    const editing = editor || pending?.action === 'inspect';
    if (revised || (editing && !sameGrants(lan.peer.workspaces, peer.workspaces.map(row => row.id)))) {
      pending = null;
      modal?.close();
      modal = null;
      closeEditor();
      if (editing) notice.textContent = '授权已变更，请重新打开「调整授权」。';
    }
    if (!active) {
      active = new AbortController();
      const options = { signal: active.signal };
      document.addEventListener('visibilitychange', visibilityChanged, options);
      window.addEventListener('pagehide', () => reset(), options);
      window.addEventListener('pageshow', visibilityChanged, options);
    }
    localId = lan.local.id;
    setText(local, '本机 · ' + lan.local.name + ' · ' + identity(lan.local));
    local.setAttribute('title', localId);
    instance = store.status.instance;
    peer = lan.peer;
    blocked = offline;
    updateActions();
    if (blocked || lan.error !== serviceError) {
      serviceError = lan.error;
      setText(notice, blocked ? '本机服务连接已断开，恢复后可继续操作。' : lan.error ? message(lan.error) : '');
    }
    if (!peer) return;
    setText(name, peer.name);
    setText(details, identity(peer) + (peer.role === 'host' ? ' · 本机是被控端' : ' · 本机是控制端'));
    details.setAttribute('title', peer.id);
    setText(grants, peer.workspaces.map(workspace => workspace.name).join('、') || '暂无授权');
    setText(note, peer.state === 'exhausted' && peer.listening === false
      ? '已停止自动重试，正在恢复本机监听。' : descriptions[peer.state] || descriptions.disconnected);
    setText(toggle, canDisconnect() ? '断开' : peer.state === 'paused' ? '连接' : '重试');
    updateManagement();
    updateStatus();
  };
  page.hide = () => {
    active?.abort();
    active = null;
    reset();
  };
  return page;
}
