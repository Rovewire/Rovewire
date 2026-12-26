import { el, reveal, syncChildren } from './dom.js';
import { shieldIcon } from './icons.js';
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
  return [environmentLabel(device.platform), device.id].filter(Boolean).join(' · ');
}

function pairingDialog(title, device, note, ...children) {
  const dialog = el('dialog', {
    class: 'agent-dialog pairing-dialog', 'aria-labelledby': 'pairing-title',
    'aria-describedby': 'pairing-device pairing-note',
    oncancel: event => { event.preventDefault(); close(); },
    onclose: close,
  }, el('h2', { id: 'pairing-title', text: title }),
  el('div', { id: 'pairing-device', class: 'setting-copy' },
    el('bdi', { class: 'setting-name', text: device.name }),
    el('bdi', { class: 'setting-note', text: identity(device) })),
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
      const existing = rows.get(id);
      if (existing?.device.name === name && existing?.device.platform === device.platform) continue;
      const button = settingsButton('连接', () => {
        if (rows.get(id)?.device === device) connect(device);
      });
      button.classList.add('setting-control');
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-label', '连接 ' + name + ' · ' + identity(device));
      const node = el('div', { class: 'setting-row' },
        el('div', { class: 'setting-copy' },
          el('bdi', { class: 'setting-name', text: name }),
          el('bdi', { class: 'setting-note', text: identity(device) })), button);
      rows.set(id, { device, node });
    }
    for (const id of rows.keys()) if (!ids.has(id)) rows.delete(id);
    syncChildren(container, [...rows.values()].map(row => row.node));
    return rows;
  };
}

const descriptions = {
  connected: '断开连接会保留配对记录和工作区授权。',
  retrying: '重试间隔逐次延长，最多自动重试 5 次。',
  exhausted: '已停止自动重试，仍可接听对方的连接。',
  paused: '已手动断开，配对记录和工作区授权仍然保留。',
  disconnected: '请确认两台电脑在同一局域网内，然后重试。',
};

function connectionStatus(peer, seconds) {
  switch (peer.state) {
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
    description: '在同一局域网内连接两台电脑。每台电脑只能配对一台设备。',
  });
  page.keywords = '局域网 电脑 设备';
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

  const paired = page.section('已配对设备');
  const toggle = settingsButton('断开', () => manage(canDisconnect() ? 'disconnect' : 'retry'));
  const status = el('span', { class: 'pairing-status setting-note', role: 'status' });
  const device = paired.row('peer', '设备', '', toggle, '连接状态 断开 重试');
  const name = device.querySelector('.setting-name');
  const details = device.querySelector('.setting-note');
  device.querySelector('.setting-copy').append(status);
  const grants = paired.row('workspaces', '已授权工作区', '', el('span')).querySelector('.setting-note');
  const unpair = settingsButton('解除配对', confirmUnpair, 'btn-secondary is-danger-text');
  unpair.setAttribute('aria-haspopup', 'dialog');
  const note = paired.row('relationship', '配对关系', '', unpair).querySelector('.setting-note');

  let peer, localId, instance, blocked, modal, timer, pending, serviceError;
  let active = false;
  let flow, poll, inspecting;

  function updateActions() {
    discover.disabled = blocked || Boolean(peer);
    discover.setAttribute('aria-expanded', String(Boolean(flow)));
    setText(discover, flow?.target ? '取消连接' : flow ? '停止查找' : '连接其他电脑');
  }

  function stop(cancel = true) {
    clearTimeout(poll);
    const previous = flow;
    flow = null;
    modal?.close();
    modal = null;
    progress.textContent = '';
    computers.replaceChildren();
    updateActions();
    if (cancel && previous) {
      // Cancellation is best effort when the page or the service goes away.
      void callbacks.onPairing({ action: 'cancel' }).catch(() => {});
    }
  }

  function start(action) {
    if (!active || document.hidden || blocked || peer) return;
    if (flow) return stop();
    notice.textContent = '';
    flow = { action, updateList: deviceList(computers, openCode) };
    updateActions();
    progress.textContent = '正在查找局域网内的电脑…';
    void request({ action });
  }

  function openCode(device) {
    const current = flow;
    if (!current || current.target || modal?.dialog.open || !active || document.hidden) return;
    modal = codeDialog(device, code => {
      if (flow !== current || current.target || document.hidden) return;
      current.target = device;
      updateActions();
      computers.replaceChildren();
      progress.textContent = '正在连接 ' + device.name + '…';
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

  function fail(error) {
    stop();
    notice.textContent = message(error);
  }

  // Poll only while a user-initiated flow is visible. A command supersedes
  // any outstanding snapshot, including one from a previous visit.
  function inspect() {
    if (!flow || document.hidden) return;
    if (inspecting) {
      poll = setTimeout(inspect, 1000);
      return;
    }
    void request({ action: 'inspect' });
  }

  async function request(input) {
    clearTimeout(poll);
    const ticket = flow.ticket = {};
    if (input.action === 'inspect') inspecting = ticket;
    let result;
    try {
      result = await callbacks.onPairing(input);
    } catch (error) {
      if (flow?.ticket === ticket) fail(error);
      return;
    } finally {
      if (inspecting === ticket) inspecting = null;
    }
    if (flow?.ticket !== ticket || document.hidden) return;
    if (result?.error) return fail(result.error);
    if (result?.local?.id !== localId) return fail('invalid_identity');
    if (result.peer) {
      stop(false);
      progress.textContent = '配对已完成，正在同步连接状态…';
      return;
    }
    showDiscovery(result);
    if (flow?.ticket === ticket) poll = setTimeout(inspect, 1000);
  }

  function canDisconnect() {
    return peer?.state === 'connected' || peer?.state === 'retrying';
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

  async function manage(action) {
    if (!active || document.hidden || blocked || pending || !peer) return;
    const request = pending = { action };
    notice.textContent = '';
    toggle.disabled = unpair.disabled = true;
    try {
      const result = await callbacks.onPairing(request);
      if (pending === request && result?.error) notice.textContent = message(result.error);
    } catch (error) {
      if (pending === request) notice.textContent = message(error);
    } finally {
      if (pending === request) {
        pending = null;
        toggle.disabled = unpair.disabled = false;
      }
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
    toggle.disabled = unpair.disabled = blocked;
    serviceError = null;
    notice.textContent = '';
  }

  function visibilityChanged() {
    if (!active) return;
    if (document.hidden) reset();
    else updateStatus();
  }
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', () => reset());
  window.addEventListener('pageshow', visibilityChanged);

  page.sync = store => {
    const lan = store.status?.lan;
    page.available = Boolean(lan?.local && callbacks.onPairing);
    paired.group.hidden = !lan?.peer;
    setup.group.hidden = Boolean(lan?.peer);
  };
  page.show = store => {
    const { lan } = store.status;
    const offline = !store.sseConnected || store.status.ready === false || callbacks.connectionView?.sessionReady === false;
    if (localId !== lan.local.id || instance !== store.status.instance || peer?.id !== lan.peer?.id ||
        blocked !== offline) reset(!lan.peer);
    active = true;
    localId = lan.local.id;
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
    setText(grants, peer.workspaces.map(workspace => workspace.name).join('、') || '暂无授权');
    setText(note, descriptions[peer.state] || descriptions.disconnected);
    setText(toggle, canDisconnect() ? '断开' : peer.state === 'paused' ? '连接' : '重试');
    toggle.disabled = unpair.disabled = blocked || Boolean(pending);
    updateStatus();
  };
  page.hide = () => {
    active = false;
    reset();
  };
  return page;
}
