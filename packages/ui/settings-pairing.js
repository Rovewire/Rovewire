import { el, reveal } from './dom.js';
import { shieldIcon } from './icons.js';
import { createSettingsPage, settingsButton } from './settings-page.js';
import { environmentLabel } from './state.js';

const messages = new Map([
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
    if (dialog.open) dialog.close();
    dialog.remove();
  }
  document.body.append(dialog);
  dialog.showModal();
  reveal(dialog, 'translateY(6px)');
  return { dialog, close };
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
  const empty = el('p', { class: 'setting-feedback', text: '尚未配对其他电脑。' });
  page.content.append(empty);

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

  function reset() {
    clearTimeout(timer);
    modal?.close();
    modal = pending = null;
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
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', visibilityChanged);

  page.sync = store => {
    const lan = store.status?.lan;
    page.available = Boolean(lan?.local && callbacks.onPairing);
    paired.group.hidden = !lan?.peer;
    empty.hidden = Boolean(lan?.peer);
  };
  page.show = store => {
    const { lan } = store.status;
    const offline = !store.sseConnected || store.status.ready === false || callbacks.connectionView?.sessionReady === false;
    if (localId !== lan.local.id || instance !== store.status.instance || peer?.id !== lan.peer?.id ||
        blocked !== offline) reset();
    active = true;
    localId = lan.local.id;
    instance = store.status.instance;
    peer = lan.peer;
    blocked = offline;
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
