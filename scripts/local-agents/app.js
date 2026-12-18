const $ = (sel) => document.querySelector(sel);

const STORAGE_ACTIVE = 'rw_local_active_session_v2';
const STORAGE_PENDING_REQ = 'rw_local_pending_req_v2';
const STORAGE_DRAFTS = 'rw_local_drafts_v2';

const LOCAL_COMMANDS = [
  { id: 'new-dsh', label: '/new-dsh', description: '本地界面命令：新建 DSH 对话' },
  { id: 'new-pi', label: '/new-pi', description: '本地界面命令：新建 Pi 对话' },
  { id: 'sync', label: '/sync', description: '本地界面命令：立即同步当前会话状态与历史' },
  { id: 'clear-draft', label: '/clear-draft', description: '本地界面命令：清空当前输入框草稿' },
  { id: 'diag', label: '/diag', description: '本地界面命令：切换流式时序与协议诊断面板' },
];

const store = {
  status: null,
  sseConnected: false,
  catalog: null,
  hostFilter: '',
  workspaceFilter: '',
  searchQuery: '',
  activeTab: 'all',
  sessions: new Map(), // key -> snapshot
  liveDrafts: new Map(), // key -> { drafts, telemetry, frameCount }
  drafts: loadJson(STORAGE_DRAFTS, {}), // key -> string
  pendingRequests: loadJson(STORAGE_PENDING_REQ, {}), // key -> { requestId, text, at }
  activeKey: null,
  selectionGen: 0,
  cancelling: new Set(),
  answeredInteractions: new Set(),
  trigger: { open: false, kind: null, query: '', start: 0, end: 0, items: [], index: 0, note: '' },
  claimedCommand: null, // { id, description }
  commandCache: new Map(), // key -> { supported, candidates, message }
  notice: null, // { kind, text }
};

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota issues.
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

async function apiGet(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || `HTTP ${res.status}`), { code: data.code || 'http_error', data });
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || `HTTP ${res.status}`), { code: data.code || 'http_error', data });
  return data;
}

function setNotice(kind, text) {
  store.notice = text ? { kind, text } : null;
  renderNotice();
}

function renderNotice() {
  const box = $('#composer-notice');
  if (!store.notice) {
    box.className = 'composer-notice hidden';
    box.textContent = '';
    return;
  }
  box.className = `composer-notice ${store.notice.kind}`;
  box.textContent = store.notice.text;
}

function renderStatus() {
  const s = store.status;
  const gwPill = $('#gateway-pill');
  const dshPill = $('#host-dsh-pill');
  const piPill = $('#host-pi-pill');
  const ssePill = $('#sse-pill');

  ssePill.className = `pill ${store.sseConnected ? 'good' : 'warn'}`;
  ssePill.textContent = store.sseConnected ? '● 实时通道已连接' : '○ 实时通道重连中…';

  if (!s) {
    gwPill.className = 'pill danger';
    gwPill.textContent = '本机服务不可达';
    return;
  }

  const gwOk = s.gateway === 'connected';
  gwPill.className = `pill ${gwOk ? 'good' : 'danger'}`;
  gwPill.textContent = gwOk ? `● Gateway 已连接 · ${s.model}` : `Gateway ${s.gateway}`;

  const dsh = s.hosts?.dsh ?? { connected: false, status: s.dsh?.status };
  const pi = s.hosts?.pi ?? { connected: false, status: s.pi?.status };

  dshPill.className = `pill clickable ${dsh.connected ? 'good' : 'danger'}`;
  dshPill.textContent = dsh.connected ? '● DSH 已连接' : `DSH ${dsh.status || '离线'}`;

  piPill.className = `pill clickable ${pi.connected ? 'good' : 'danger'}`;
  piPill.textContent = pi.connected ? '● Pi 已连接' : `Pi ${pi.status || '离线'}`;

  $('#new-dsh-btn').disabled = !dsh.connected;
  $('#new-pi2-btn').disabled = !s.hosts?.pi2?.connected;
  $('#new-pi-btn').disabled = !pi.connected;
  $('#empty-new-dsh').disabled = !dsh.connected;
  $('#empty-new-pi').disabled = !pi.connected;

  renderDiagDrawer();
}

function renderDiagDrawer() {
  const grid = $('#diag-grid');
  const s = store.status;
  if (!s) return;
  const cards = ['dsh', 'pi', 'pi2'].map((key) => {
    const h = s.hosts?.[key] ?? {};
    const proof = h.proof;
    const statusText = h.connected ? '已连接' : (h.status || '离线');
    const proofText = proof?.verified
      ? `已验证 (${proof.marker})`
      : !h.credentials
        ? '缺少本机凭据'
        : proof?.error
          ? `未通过 (${proof.error})`
          : '尚未验证';
    return el(
      'div',
      { class: 'diag-card' },
      el('h3', {}, `${h.label || key.toUpperCase()} ${h.version || ''}`, el('span', { class: `pill ${h.connected ? 'good' : 'danger'}`, text: statusText })),
      el(
        'dl',
        { class: 'diag-kv' },
        el('dt', { text: 'Host Ref' }), el('dd', { text: h.hostRef || '-' }),
        el('dt', { text: '目录模型' }), el('dd', { text: h.catalogModel || s.model }),
        el('dt', { text: '凭据状态' }), el('dd', { text: h.credentials ? '已就绪（本地忽略）' : '缺失' }),
        el('dt', { text: '实测模型回执' }), el('dd', { text: proof?.providerModel || '无' }),
        el('dt', { text: '标记验证' }), el('dd', { text: proofText })
      )
    );
  });
  grid.replaceChildren(...cards);
}

function sessionDisplayState(item) {
  const bound = item.boundKey ? store.sessions.get(item.boundKey) : null;
  const running = bound ? bound.running : item.running;
  const pendingCount = bound ? bound.pending.length : (item.pendingCount || 0);
  const awaiting = bound ? (bound.pending.length > 0 || bound.pendingKinds.length > 0) : item.awaiting;
  const queueCount = bound ? (bound.queue?.length || 0) : (item.queueCount || 0);
  return { running, pendingCount, awaiting, queueCount };
}

function renderCatalog() {
  const data = store.catalog;
  const banners = $('#catalog-banners');
  const list = $('#session-list');
  const moreWrap = $('#catalog-more');
  const wsSelect = $('#workspace-filter');

  if (!data) {
    banners.replaceChildren(el('div', { class: 'catalog-banner empty', text: '正在加载目录…' }));
    list.replaceChildren();
    return;
  }

  // Update workspace dropdown options while preserving current choice.
  const prevWs = store.workspaceFilter;
  const wsOpts = [el('option', { value: '', text: '全部工作区' })];
  for (const w of data.workspaces || []) {
    wsOpts.push(el('option', { value: w.workspaceId, text: `${w.label} (${w.workspaceId.slice(0, 8)})` }));
  }
  wsSelect.replaceChildren(...wsOpts);
  wsSelect.value = prevWs;

  // Render per-host offline / error / empty banners independently.
  const bannerNodes = [];
  for (const hostKey of ['dsh', 'pi', 'pi2']) {
    const info = data.hosts?.[hostKey];
    if (!info) continue;
    const label = hostKey.toUpperCase();
    if (info.state === 'offline') {
      bannerNodes.push(el('div', { class: 'catalog-banner offline', text: `${label} 离线（${info.reason || '不可达'}）— 不影响另一宿主使用` }));
    } else if (info.state === 'error') {
      bannerNodes.push(el('div', { class: 'catalog-banner error', text: `${label} 目录查询失败（${info.error?.code || 'error'}）：${info.error?.message || ''}` }));
    } else if (info.state === 'ready' && info.count === 0 && !(data.sessions || []).some((s) => s.host === hostKey)) {
      bannerNodes.push(el('div', { class: 'catalog-banner empty', text: `${label} 当前无历史会话，可点击上方“+ 新建 ${label}”` }));
    }
  }
  banners.replaceChildren(...bannerNodes);

  // Merge catalog sessions with any local bound sessions.
  const all = (data.sessions || []).map((item) => ({ ...item, ...sessionDisplayState(item) }));
  const awaitingCount = all.filter((s) => s.awaiting).length;
  const runningCount = all.filter((s) => s.running).length;

  const awBadge = $('#count-awaiting');
  awBadge.textContent = String(awaitingCount);
  awBadge.className = `badge ${awaitingCount > 0 ? 'nonzero' : ''}`;

  const runBadge = $('#count-running');
  runBadge.textContent = String(runningCount);
  runBadge.className = `badge ${runningCount > 0 ? 'nonzero' : ''}`;

  let filtered = all;
  if (store.activeTab === 'awaiting') filtered = all.filter((s) => s.awaiting);
  else if (store.activeTab === 'running') filtered = all.filter((s) => s.running);
  else if (store.activeTab === 'recent') filtered = [...all].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0)).slice(0, 15);

  if (store.searchQuery.trim()) {
    const q = store.searchQuery.trim().toLowerCase();
    filtered = filtered.filter((s) =>
      (s.title || '').toLowerCase().includes(q) ||
      (s.sessionId || '').toLowerCase().includes(q) ||
      s.host.toLowerCase().includes(q)
    );
  }

  if (!filtered.length) {
    const emptyMsg = store.activeTab === 'awaiting'
      ? '暂无待答或待授权会话'
      : store.activeTab === 'running'
        ? '当前没有运行中的对话'
        : '当前筛选条件下无匹配会话';
    list.replaceChildren(el('div', { class: 'catalog-banner empty', text: emptyMsg }));
  } else {
    const items = filtered.map((item) => {
      const isActive = Boolean(item.boundKey && item.boundKey === store.activeKey);
      const draftKey = item.boundKey || `${item.host}:${item.nativeHandle}`;
      const hasDraft = Boolean(store.drafts[draftKey]?.trim());
      const statePill = item.awaiting
        ? el('span', { class: 'pill warn', text: `等我处理${item.pendingCount > 0 ? ' (' + item.pendingCount + ')' : ''}` })
        : item.running
          ? el('span', { class: 'pill running', text: item.queueCount > 0 ? `运行中 · 队列 ${item.queueCount}` : '运行中' })
          : el('span', { class: 'pill neutral', text: '空闲' });

      return el(
        'button',
        {
          class: `session-item ${isActive ? 'active' : ''}`,
          type: 'button',
          role: 'listitem',
          onclick: () => openCatalogSession(item),
        },
        el(
          'div',
          { class: 'session-item-top' },
          el('span', { class: `host-badge ${item.host}`, text: item.host.toUpperCase() }),
          el('span', { class: 'session-item-title', text: item.title || '未命名会话' }),
          hasDraft ? el('span', { class: 'draft-tag', text: '草稿' }) : null
        ),
        el(
          'div',
          { class: 'session-item-sub' },
          el('span', { text: item.ephemeral ? '新会话（首轮后落盘）' : `工作区 ${item.workspaceId.slice(0, 12)}` }),
          statePill
        )
      );
    });
    list.replaceChildren(...items);
  }

  // Pagination buttons for hosts with hasMore
  const moreBtns = [];
  for (const hostKey of ['dsh', 'pi', 'pi2']) {
    const info = data.hosts?.[hostKey];
    if (info?.hasMore && info.next) {
      moreBtns.push(
        el('button', {
          class: 'ghost-btn small',
          type: 'button',
          text: `加载更多 ${hostKey.toUpperCase()} 会话`,
          onclick: () => loadMoreCatalog(hostKey, info.next),
        })
      );
    }
  }
  moreWrap.className = moreBtns.length ? 'catalog-more' : 'catalog-more hidden';
  moreWrap.replaceChildren(...moreBtns);
}

async function fetchCatalog() {
  const params = new URLSearchParams();
  if (store.hostFilter) params.set('host', store.hostFilter);
  if (store.workspaceFilter) params.set('workspace', store.workspaceFilter);
  if (store.searchQuery.trim()) params.set('q', store.searchQuery.trim());
  try {
    store.catalog = await apiGet('/api/catalog?' + params.toString());
    renderCatalog();
  } catch (err) {
    setNotice('error', `目录刷新失败：${err.message}`);
  }
}

async function loadMoreCatalog(hostKey, pageToken) {
  try {
    const params = new URLSearchParams({ host: hostKey, page: pageToken });
    if (store.workspaceFilter) params.set('workspace', store.workspaceFilter);
    if (store.searchQuery.trim()) params.set('q', store.searchQuery.trim());
    const nextData = await apiGet('/api/catalog?' + params.toString());
    if (store.catalog) {
      store.catalog.hosts[hostKey] = nextData.hosts[hostKey];
      const existingHandles = new Set(store.catalog.sessions.map((s) => `${s.host}:${s.nativeHandle || s.boundKey}`));
      for (const s of nextData.sessions || []) {
        const id = `${s.host}:${s.nativeHandle || s.boundKey}`;
        if (!existingHandles.has(id)) store.catalog.sessions.push(s);
      }
      renderCatalog();
    }
  } catch (err) {
    setNotice('error', `加载更多失败：${err.message}`);
  }
}

function saveCurrentDraft() {
  if (!store.activeKey) return;
  store.drafts[store.activeKey] = $('#composer-input').value;
  saveJson(STORAGE_DRAFTS, store.drafts);
}

async function createSession(host) {
  saveCurrentDraft();
  const gen = ++store.selectionGen;
  setNotice('info', `正在创建 ${host.toUpperCase()} 新会话…`);
  try {
    const res = await apiPost('/api/sessions/create', { host });
    if (gen !== store.selectionGen) return;
    activateSession(res.session);
    setNotice('good', `已创建 ${host.toUpperCase()} 新会话（绑定 ${res.session.bindingId.slice(0, 12)}）`);
    void fetchCatalog();
  } catch (err) {
    if (gen !== store.selectionGen) return;
    setNotice('error', `新建 ${host.toUpperCase()} 会话失败（${err.code}）：${err.message}`);
  }
}

async function openCatalogSession(item) {
  saveCurrentDraft();
  const gen = ++store.selectionGen;
  setNotice('info', `正在打开 ${item.host.toUpperCase()} 会话…`);
  try {
    let session;
    if (item.boundKey && store.sessions.has(item.boundKey)) {
      const res = await apiGet(`/api/sessions/${encodeURIComponent(item.boundKey)}/snapshot`);
      session = res.session;
    } else if (item.nativeHandle) {
      const res = await apiPost('/api/sessions/bind', {
        host: item.host,
        workspaceId: item.workspaceId,
        nativeHandle: item.nativeHandle,
        title: item.title,
        mode: item.mode,
      });
      session = res.session;
    } else if (item.boundKey) {
      const res = await apiGet(`/api/sessions/${encodeURIComponent(item.boundKey)}/snapshot`);
      session = res.session;
    }
    if (!session || gen !== store.selectionGen) return;
    activateSession(session);
    setNotice(null, '');
    void fetchCatalog();
  } catch (err) {
    if (gen !== store.selectionGen) return;
    setNotice('error', `打开会话失败（${err.code}）：${err.message}`);
  }
}

function activateSession(session) {
  store.sessions.set(session.key, session);
  store.activeKey = session.key;
  store.claimedCommand = null;
  closeTriggerMenu();
  saveJson(STORAGE_ACTIVE, {
    key: session.key,
    host: session.host,
    workspaceId: session.workspaceId,
    nativeHandle: session.nativeHandle,
    mode: session.mode,
    title: session.title,
  });

  $('#empty-stage').classList.add('hidden');
  $('#chat-stage').classList.remove('hidden');

  const input = $('#composer-input');
  input.value = store.drafts[session.key] || '';

  renderActiveSession();
  renderCatalog();
  void checkPendingRecovery(session.key);
}

async function checkPendingRecovery(key) {
  const pending = store.pendingRequests[key];
  const lookupBtn = $('#lookup-btn');
  if (!pending) {
    lookupBtn.classList.add('hidden');
    return;
  }
  lookupBtn.classList.remove('hidden');
  lookupBtn.textContent = `查回执 (${pending.requestId.slice(0, 6)})`;
}

function renderActiveSession() {
  renderFiles();
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session) return;

  const badge = $('#active-host-badge');
  badge.className = `host-badge ${session.host}`;
  badge.textContent = session.host.toUpperCase();
  $('#active-title').textContent = session.title || '会话';
  $('#active-meta').textContent =
    `工作区 ${session.workspaceId} · 会话 ${session.sessionId.slice(0, 14)} · 绑定 ${session.bindingId.slice(0, 12)} · 模式 ${session.mode}`;

  const runPill = $('#active-run-pill');
  const isCancelling = store.cancelling.has(session.key);
  if (isCancelling) {
    runPill.className = 'pill warn';
    runPill.textContent = '停止中…';
  } else if (session.pending?.length > 0 || session.pendingKinds?.length > 0) {
    runPill.className = 'pill warn';
    runPill.textContent = `等我处理 (${session.pending?.length || session.pendingKinds.length})`;
  } else if (session.running) {
    runPill.className = 'pill running';
    runPill.textContent = '运行中';
  } else {
    runPill.className = 'pill good';
    runPill.textContent = '空闲';
  }

  renderTimeline(session);
  renderLiveSlot(session);
  renderQueuePanel(session);
  renderInteractionsPanel(session);
  renderComposerState(session);
  renderTelemetryPanel(session);
}

function renderTimeline(session) {
  const olderWrap = $('#older-wrap');
  olderWrap.className = session.hasMore ? 'older-wrap' : 'older-wrap hidden';

  const container = $('#timeline');
  const nodes = [];

  for (const row of session.rows || []) {
    if (row.kind === 'user') {
      nodes.push(
        el(
          'div',
          { class: 'msg-row user' },
          el('div', { class: 'msg-meta', text: `你 · cursor ${row.cursor}` }),
          el('div', { class: 'msg-bubble', text: row.text || '[空消息]' })
        )
      );
    } else if (row.kind === 'assistant') {
      const metaParts = [session.host.toUpperCase()];
      if (row.model?.model_id) metaParts.push(row.model.model_id);
      if (row.finish && row.finish !== 'stop' && row.finish !== 'end_turn') metaParts.push(`结束:${row.finish}`);
      metaParts.push(`cursor ${row.cursor}`);

      const bubbleChildren = [];
      if (row.reasoning) {
        bubbleChildren.push(
          el(
            'details',
            { class: 'reasoning-details' },
            el('summary', { text: '思考过程' }),
            el('pre', { text: row.reasoning })
          )
        );
      }
      if (row.text) {
        bubbleChildren.push(el('div', { text: row.text }));
      } else if (row.toolCalls?.length) {
        bubbleChildren.push(el('div', { class: 'protocol-hint', text: `调用了 ${row.toolCalls.length} 个工具` }));
      } else {
        bubbleChildren.push(el('div', { text: '[无文本正文]' }));
      }

      nodes.push(
        el(
          'div',
          { class: 'msg-row assistant' },
          el('div', { class: 'msg-meta', text: metaParts.join(' · ') }),
          el('div', { class: 'msg-bubble' }, ...bubbleChildren)
        )
      );
    } else if (row.kind === 'tool') {
      const statusClass = row.status === 'failed' ? 'danger' : row.status === 'completed' ? 'good' : 'running';
      const detail = [row.arguments, row.output, row.error, row.details].filter(Boolean)
        .map(v => typeof v === 'string' ? v : JSON.stringify(v, null, 2)).join('\n');
      const body = detail
        ? el('details', {}, el('summary', { text: '查看详情' }), el('pre', { class: 'tool-output', text: detail }))
        : row.restricted
          ? el('div', { class: 'protocol-hint', text: '工具结果详情按宿主策略受限（已记录调用与状态）' })
          : null;
      nodes.push(
        el(
          'div',
          { class: 'tool-card' },
          el(
            'div',
            { class: 'tool-card-head' },
            el('span', { text: `工具 · ${row.name}` }),
            el('span', { class: `pill ${statusClass}`, text: row.status })
          ),
          body
        )
      );
    } else if (row.kind === 'event') {
      nodes.push(
        el('div', {
          class: 'event-card',
          text: `事件 [${row.eventKey}] ${JSON.stringify(row.value)}`,
        })
      );
    } else if (row.kind === 'gap') {
      nodes.push(el('div', { class: 'event-card', text: `历史片段不可用 (${row.code})` }));
    }
  }

  for (const cmd of session.commands || []) {
    const cls = cmd.state === 'failed' ? 'danger' : cmd.state === 'completed' ? 'good' : 'running';
    nodes.push(
      el(
        'div',
        { class: 'command-card' },
        el(
          'div',
          { class: 'command-card-head' },
          el('span', { text: `后端命令 /${cmd.commandId}${cmd.arguments ? ' ' + cmd.arguments : ''}` }),
          el('span', { class: `pill ${cls}`, text: cmd.state })
        ),
        el('div', { class: 'protocol-hint', text: `request_id=${cmd.requestId.slice(0, 12)}${cmd.taskId ? ' · task=' + cmd.taskId.slice(0, 12) : ''}` })
      )
    );
  }

  if (!nodes.length) {
    nodes.push(el('div', { class: 'catalog-banner empty', text: '尚无历史消息，可在下方输入并发送第一条消息。' }));
  }

  const wrap = $('#timeline-wrap');
  const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 120;
  container.replaceChildren(...nodes);
  if (nearBottom) wrap.scrollTop = wrap.scrollHeight;
}

function renderLiveSlot(session) {
  const slot = $('#live-slot');
  const live = store.liveDrafts.get(session.key);
  const drafts = session.running ? (live?.drafts ?? session.drafts ?? []) : [];
  const textDraft = drafts.filter((d) => d.kind === 'agent').map((d) => d.text).join('');
  const reasoningDraft = drafts.filter((d) => d.kind === 'reasoning').map((d) => d.text).join('');

  if (!session.running && !textDraft && !reasoningDraft) {
    slot.className = 'live-slot hidden';
    slot.replaceChildren();
    return;
  }

  const tel = live?.telemetry ?? session.telemetry?.active;
  const statsText = tel
    ? `已收 ${tel.deltaCount} 段正文增量${tel.firstDeltaMs != null ? ` · 首段 ${tel.firstDeltaMs}ms` : ''} · ${[...textDraft].length} 字符`
    : '等待宿主返回首个流式增量…';

  slot.className = 'live-slot';
  slot.replaceChildren(
    el('div', { class: 'live-head' }, el('span', { text: `${session.host.toUpperCase()} 实时流式输出` }), el('span', { text: statsText })),
    ...(reasoningDraft ? [el('div', { class: 'protocol-hint', text: `思考：${reasoningDraft}` })] : []),
    el('div', { class: 'live-body' }, textDraft || '', el('span', { class: 'live-cursor' }))
  );

  const wrap = $('#timeline-wrap');
  wrap.scrollTop = wrap.scrollHeight;
}

function renderQueuePanel(session) {
  const panel = $('#queue-panel');
  const queue = Array.isArray(session.queue) ? session.queue : [];
  const expired = Array.isArray(session.expiredQueue) ? session.expiredQueue : [];
  if (!queue.length && !expired.length && session.queueStatus !== 'unknown') {
    panel.className = 'queue-panel hidden';
    panel.replaceChildren();
    return;
  }
  const queueText = (item) => (item.content || []).filter((p) => p.type === 'text')
    .map((p) => p.text).join(' ') || '[队列消息]';
  const canUpdate = session.features?.includes('queue.update');
  const rows = queue.map((item) => {
    const text = queueText(item);
    return el(
      'div',
      { class: 'queue-item' },
      el('span', { class: 'pill neutral', text: item.placement === 'next_step' ? '引导' : '排队' }),
      el('span', { class: 'queue-text', text: text || '[队列消息]' }),
      canUpdate
        ? el(
            'div',
            { class: 'queue-actions' },
            item.placement === 'next_turn'
              ? el('button', { class: 'ghost-btn small', type: 'button', text: '引导', onclick: () => queueAction(session.key, 'steer', item.queue_id) })
              : null,
            el('button', { class: 'ghost-btn small', type: 'button', text: '移除', onclick: () => queueAction(session.key, 'remove', item.queue_id) })
          )
        : null
    );
  });
  const expiredRows = expired.map((item) => el(
    'div',
    { class: 'queue-item' },
    el('span', { class: 'pill neutral', text: '已失效' }),
    el('span', { class: 'queue-text', text: queueText(item) })
  ));
  const title = queue.length
    ? `待处理队列（${queue.length} 条，按此顺序执行）— 暂停当前轮不会自动清空队列`
    : '原运行实例的待处理队列已失效';
  const hint = session.queueStatus === 'unknown'
    ? el('div', { class: 'protocol-hint', text: '当前无法确认运行时队列状态，发送前请先刷新会话。' })
    : null;
  panel.className = 'queue-panel';
  panel.replaceChildren(...[
    el('div', { class: 'queue-title', text: title }),
    ...rows,
    ...expiredRows,
    expired.length
      ? el('div', { class: 'protocol-hint', text: `${expired.length} 条旧队列记录已失效，不会自动执行。` })
      : null,
    hint,
  ].filter(Boolean));
}

async function queueAction(key, action, itemId) {
  try {
    const res = await apiPost(`/api/sessions/${encodeURIComponent(key)}/queue`, { action, itemId });
    store.sessions.set(key, res.snapshot);
    renderActiveSession();
    setNotice('good', action === 'remove' ? '已移除队列项' : '已切换为引导');
  } catch (err) {
    setNotice('error', `队列操作失败（${err.code}）：${err.message}`);
  }
}

function renderInteractionsPanel(session) {
  const panel = $('#interactions-panel');
  const pending = (session.pending || []).filter((item) => !store.answeredInteractions.has(item.interaction_id));
  if (!pending.length) {
    panel.className = 'interactions-panel hidden';
    panel.replaceChildren();
    return;
  }

  const cards = pending.map((item) => {
    const id = item.interaction_id;
    const rev = item.revision;

    if (item.kind === 'approval') {
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el('div', { class: 'interaction-head' }, el('span', { text: `工具授权请求 · ${item.scope?.tool || 'Tool'}` }), el('span', { class: 'pill warn', text: '待授权' })),
        item.display_reason || item.reason ? el('div', { class: 'interaction-reason', text: item.display_reason || item.reason }) : null,
        el(
          'div',
          { class: 'interaction-actions' },
          el('button', { class: 'primary-btn', type: 'button', text: '允许一次', onclick: (e) => submitInteraction(session.key, item, { decision: 'allow_once' }, e.currentTarget) }),
          el('button', { class: 'danger-btn', type: 'button', text: '拒绝', onclick: (e) => submitInteraction(session.key, item, { decision: 'reject' }, e.currentTarget) }),
          el('button', { class: 'ghost-btn', type: 'button', text: '取消', onclick: (e) => submitInteraction(session.key, item, { decision: 'cancel' }, e.currentTarget) })
        )
      );
    }

    if (item.kind === 'question') {
      const formState = new Map();
      const blocks = (item.questions || []).map((q) => {
        const st = { selected: new Set(), custom: '' };
        formState.set(q.id, st);
        const inputType = q.multiple ? 'checkbox' : 'radio';
        const groupName = `q_${id}_${q.id}`;
        const opts = (q.options || []).map((opt) =>
          el(
            'label',
            { class: 'question-opt' },
            el('input', {
              type: inputType,
              name: groupName,
              value: opt.id,
              onchange: (e) => {
                if (!q.multiple) st.selected.clear();
                if (e.target.checked) st.selected.add(opt.id);
                else st.selected.delete(opt.id);
              },
            }),
            el('span', {}, el('strong', { text: opt.label }), opt.description ? ` — ${opt.description}` : '')
          )
        );
        const customInput = q.allow_custom
          ? el('input', {
              class: 'interaction-input',
              type: 'text',
              placeholder: '或输入自定义回答…',
              oninput: (e) => { st.custom = e.target.value; },
            })
          : null;
        return el(
          'div',
          { class: 'question-block' },
          q.header ? el('div', { class: 'protocol-hint', text: q.header }) : null,
          el('div', { class: 'interaction-reason', text: q.text }),
          q.detail ? el('div', { class: 'protocol-hint', text: q.detail }) : null,
          ...opts,
          customInput
        );
      });
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el('div', { class: 'interaction-head' }, el('span', { text: '宿主提问（DSH 原生问题）' }), el('span', { class: 'pill warn', text: '等我回答' })),
        ...blocks,
        el(
          'div',
          { class: 'interaction-actions' },
          el('button', {
            class: 'primary-btn',
            type: 'button',
            text: '提交回答',
            onclick: (e) => {
              const answers = (item.questions || []).map((q) => {
                const st = formState.get(q.id);
                const custom = st.custom.trim();
                return {
                  id: q.id,
                  selected_ids: [...st.selected],
                  ...(custom ? { custom } : {}),
                };
              });
              void submitInteraction(session.key, item, { answers }, e.currentTarget);
            },
          })
        )
      );
    }

    // Pi extension_ui_request: confirm / select / input / editor
    if (item.kind === 'confirm') {
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el('div', { class: 'interaction-head' }, el('span', { text: `Pi 确认 · ${item.title || '确认操作'}` }), el('span', { class: 'pill warn', text: '待确认' })),
        item.reason ? el('div', { class: 'interaction-reason', text: item.reason }) : null,
        el(
          'div',
          { class: 'interaction-actions' },
          el('button', { class: 'primary-btn', type: 'button', text: '确认', onclick: (e) => submitInteraction(session.key, item, { value: true }, e.currentTarget) }),
          el('button', { class: 'danger-btn', type: 'button', text: '拒绝', onclick: (e) => submitInteraction(session.key, item, { value: false }, e.currentTarget) }),
          el('button', { class: 'ghost-btn', type: 'button', text: '取消', onclick: (e) => submitInteraction(session.key, item, { decision: 'cancel' }, e.currentTarget) })
        )
      );
    }

    if (item.kind === 'select') {
      return el(
        'div',
        { class: 'interaction-card', 'data-interaction-id': id },
        el('div', { class: 'interaction-head' }, el('span', { text: `Pi 选择 · ${item.title || '请选择'}` }), el('span', { class: 'pill warn', text: '待选择' })),
        item.reason ? el('div', { class: 'interaction-reason', text: item.reason }) : null,
        el(
          'div',
          { class: 'interaction-actions' },
          ...(item.choices || []).map((c) =>
            el('button', { class: 'primary-soft-btn', type: 'button', text: c.label, onclick: (e) => submitInteraction(session.key, item, { value: c.id }, e.currentTarget) })
          ),
          el('button', { class: 'ghost-btn', type: 'button', text: '取消', onclick: (e) => submitInteraction(session.key, item, { decision: 'cancel' }, e.currentTarget) })
        )
      );
    }

    // input / editor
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
      el('div', { class: 'interaction-head' }, el('span', { text: `Pi 输入 · ${item.title || '请输入'}` }), el('span', { class: 'pill warn', text: '待输入' })),
      item.reason ? el('div', { class: 'interaction-reason', text: item.reason }) : null,
      field,
      el(
        'div',
        { class: 'interaction-actions' },
        el('button', { class: 'primary-btn', type: 'button', text: '提交', onclick: (e) => submitInteraction(session.key, item, { value: field.value }, e.currentTarget) }),
        el('button', { class: 'ghost-btn', type: 'button', text: '取消', onclick: (e) => submitInteraction(session.key, item, { decision: 'cancel' }, e.currentTarget) })
      )
    );
  });

  panel.className = 'interactions-panel';
  panel.replaceChildren(...cards);
}

async function submitInteraction(key, item, payload, triggerBtn) {
  const card = triggerBtn?.closest('.interaction-card');
  if (card) card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const res = await apiPost(`/api/sessions/${encodeURIComponent(key)}/respond`, {
      interactionId: item.interaction_id,
      revision: item.revision,
      ...payload,
    });
    store.answeredInteractions.add(item.interaction_id);
    store.sessions.set(key, res.snapshot);
    renderActiveSession();
    renderCatalog();
    setNotice('good', `已提交答复（回执状态：${res.result?.receipt?.state || 'completed'}），该请求已锁定不可重复操作`);
  } catch (err) {
    if (err.code === 'interaction_expired') {
      store.answeredInteractions.add(item.interaction_id);
      setNotice('warn', '该请求已处理、已在原生窗口回答或已过期，不可重复操作');
      void syncActiveSession();
    } else {
      if (card) card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      setNotice('error', `答复失败（${err.code}）：${err.message}`);
    }
  }
}

function renderComposerState(session) {
  const hostOnline = store.status?.hosts?.[session.host]?.connected !== false;
  const modeSelect = $('#submit-mode');
  const prevMode = modeSelect.value;

  const opts = session.host === 'dsh'
    ? [
        { value: 'queue', label: '排队 (queue)' },
        { value: 'steer', label: '引导 (steer)' },
      ]
    : session.running && session.activeAttemptId
      ? [
          { value: 'follow_up', label: '后续 (follow_up)' },
          { value: 'steer', label: '引导 (steer)' },
        ]
      : [{ value: 'start', label: '开始 (start)' }];

  modeSelect.replaceChildren(...opts.map((o) => el('option', { value: o.value, text: o.label })));
  if (opts.some((o) => o.value === prevMode)) modeSelect.value = prevMode;

  const chip = $('#command-chip');
  if (store.claimedCommand) {
    chip.className = 'command-chip';
    chip.replaceChildren(
      el('span', { text: '/' + store.claimedCommand.id }),
      el('button', {
        type: 'button',
        text: '×',
        title: '取消命令',
        onclick: () => {
          store.claimedCommand = null;
          renderComposerState(session);
        },
      })
    );
  } else {
    chip.className = 'command-chip hidden';
    chip.replaceChildren();
  }

  const hint = $('#protocol-hint');
  if (session.host === 'dsh') {
    hint.textContent = 'DSH 支持 queue/steer、实时增量、原生授权与提问；命令和文件候选以当前宿主为准';
  } else {
    hint.textContent = 'Pi 支持 @ 文件/会话候选、/ 扩展命令、实时增量与原生交互；请选择候选后再发送';
  }

  const canCancel = session.running && session.features?.includes('attempt.cancel');
  const cancelBtn = $('#cancel-btn');
  const isCancelling = store.cancelling.has(session.key);
  cancelBtn.className = canCancel || isCancelling ? 'danger-btn' : 'danger-btn hidden';
  cancelBtn.disabled = !hostOnline || isCancelling;
  cancelBtn.textContent = isCancelling ? '停止中…' : '暂停';

  const sendBtn = $('#send-btn');
  if (session.mode === 'read' && session.host !== 'dsh') {
    hint.textContent = '只读历史。Pi 无法确认独立终端是否仍在运行，请在原终端控制。';
  }
  sendBtn.disabled = !hostOnline || session.mode === 'read';
  sendBtn.textContent = store.claimedCommand ? '执行命令' : '发送';
}

function renderTelemetryPanel(session) {
  const panel = $('#telemetry-panel');
  if (panel.classList.contains('hidden')) return;
  const recent = [...(session.telemetry?.recent || [])];
  if (session.telemetry?.active) recent.push({ ...session.telemetry.active, settledBy: 'streaming' });

  const tableRows = recent.reverse().map((t) =>
    el(
      'tr',
      {},
      el('td', { text: t.requestId?.slice(0, 10) || '-' }),
      el('td', { text: t.mode || '-' }),
      el('td', { text: t.firstDeltaAt ? `${t.firstDeltaAt - t.submitAt}ms` : '-' }),
      el('td', { text: String(t.deltaCount ?? 0) }),
      el('td', { text: String(t.totalChars ?? 0) }),
      el('td', { text: t.committedAt ? `${t.committedAt - t.submitAt}ms` : '进行中' }),
      el('td', { text: t.settledBy || '-' })
    )
  );

  panel.replaceChildren(
    el('div', { text: `Host=${session.host} · 来源=${session.source || "unknown"} · Attempt=${session.activeAttemptId || '(none)'} · Features=[${(session.features || []).join(', ')}]` }),
    el(
      'table',
      { class: 'telemetry-table' },
      el('thead', {}, el('tr', {}, el('th', { text: 'Request' }), el('th', { text: 'Mode' }), el('th', { text: '首段增量' }), el('th', { text: '增量帧数' }), el('th', { text: '流式字符' }), el('th', { text: '落盘耗时' }), el('th', { text: '状态' }))),
      el('tbody', {}, ...(tableRows.length ? tableRows : [el('tr', {}, el('td', { colspan: 7, text: '尚未采集到流式记录' }))]))
    )
  );
}

async function syncActiveSession() {
  if (!store.activeKey) return;
  const key = store.activeKey;
  const gen = store.selectionGen;
  try {
    const res = await apiGet(`/api/sessions/${encodeURIComponent(key)}/snapshot`);
    if (gen !== store.selectionGen || store.activeKey !== key) return;
    store.sessions.set(key, res.session);
    renderActiveSession();
    renderCatalog();
  } catch (err) {
    setNotice('error', `同步失败（${err.code}）：${err.message}`);
  }
}

async function loadOlderHistory() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || !session.hasMore || !session.next) return;
  const key = session.key;
  const gen = store.selectionGen;
  try {
    const res = await apiGet(`/api/sessions/${encodeURIComponent(key)}/history?before=${encodeURIComponent(session.next)}&through=${encodeURIComponent(session.cut)}`);
    if (gen !== store.selectionGen || store.activeKey !== key) return;
    const existingCursors = new Set((session.rows || []).map((r) => r.cursor));
    const older = (res.rows || []).filter((r) => !existingCursors.has(r.cursor));
    session.rows = [...older, ...(session.rows || [])];
    session.hasMore = res.hasMore;
    session.next = res.next;
    renderTimeline(session);
  } catch (err) {
    setNotice('error', `加载更早历史失败（${err.code}）：${err.message}`);
  }
}

async function handleSend() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session) return;
  const input = $('#composer-input');
  const raw = input.value;
  const trimmed = raw.trim();

  const files = selections[session.key] || [];
  if (uploading) return setNotice('warn', '请等待文件送达');
  if (files.length && (store.claimedCommand || trimmed.startsWith('/'))) return setNotice('warn', '命令不接受附件，请先取消勾选文件');
  // Case 1: Claimed backend command (with optional arguments in input)
  if (store.claimedCommand) {
    const cmd = store.claimedCommand;
    const reqId = crypto.randomUUID();
    setNotice('info', `正在派发后端命令 /${cmd.id}${trimmed ? ' ' + trimmed : ''}…`);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(session.key)}/command`, {
        commandId: cmd.id,
        arguments: trimmed,
        requestId: reqId,
      });
      if (res.status !== 'ok') {
        setNotice('error', `命令派发被拒绝（${res.code}）：${res.message}`);
        return;
      }
      store.claimedCommand = null;
      input.value = '';
      store.drafts[session.key] = '';
      saveJson(STORAGE_DRAFTS, store.drafts);
      setNotice('good', `命令 /${cmd.id} 已受理（状态：${res.command?.state || 'accepted'}）`);
      renderComposerState(session);
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmd.id} 执行失败（${err.code}）：${err.message}`);
    }
    return;
  }

  if (!trimmed) return;

  // Case 2: Leading slash typed directly
  if (trimmed.startsWith('/')) {
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    const cmdName = match?.[1] || '';
    const cmdArgs = (match?.[2] || '').trim();

    // Check local UI commands first
    const local = LOCAL_COMMANDS.find((c) => c.id === cmdName);
    if (local) {
      input.value = '';
      store.drafts[session.key] = '';
      saveJson(STORAGE_DRAFTS, store.drafts);
      closeTriggerMenu();
      await runLocalCommand(local.id);
      return;
    }

    // Check backend host commands
    const cached = await ensureBackendCommands(session.key);
    if (!cached.supported) {
      setNotice('warn', `${cached.message}（已拦截 /${cmdName}，未擅自发给模型）`);
      return;
    }
    const found = (cached.candidates || []).find((c) => c.id === cmdName);
    if (!found) {
      setNotice('warn', `未知命令 /${cmdName}：不在当前宿主命令列表中，已拦截且不会发给模型。`);
      return;
    }

    // Confirmed backend command typed directly -> invoke via command.invoke!
    const reqId = crypto.randomUUID();
    setNotice('info', `正在通过 command.invoke 执行 /${cmdName}${cmdArgs ? ' ' + cmdArgs : ''}…`);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(session.key)}/command`, {
        commandId: cmdName,
        arguments: cmdArgs,
        requestId: reqId,
      });
      if (res.status !== 'ok') {
        setNotice('error', `命令被拒绝（${res.code}）：${res.message}`);
        return;
      }
      input.value = '';
      store.drafts[session.key] = '';
      saveJson(STORAGE_DRAFTS, store.drafts);
      closeTriggerMenu();
      setNotice('good', `命令 /${cmdName} 已受理（状态：${res.command?.state || 'accepted'}）`);
      void syncActiveSession();
    } catch (err) {
      setNotice('error', `命令 /${cmdName} 失败（${err.code}）：${err.message}`);
    }
    return;
  }

  if (session.host !== 'dsh' && !session.running && session.queue?.length &&
      !confirm('当前仍有待处理指令，新消息后可能继续执行。确认保留以上队列并发送？')) return;
  // Case 3: Normal message submit
  const reqId = crypto.randomUUID();
  const mode = $('#submit-mode').value;
  store.pendingRequests[session.key] = { requestId: reqId, text: raw, at: Date.now() };
  saveJson(STORAGE_PENDING_REQ, store.pendingRequests);
  void checkPendingRecovery(session.key);

  try {
    const res = await apiPost(`/api/sessions/${encodeURIComponent(session.key)}/submit`, {
      requestId: reqId,
      text: raw, files,
      acknowledgedQueueRevision: session.queueRevision,
      mode,
      attemptId: session.activeAttemptId,
    });
    input.value = '';
    store.drafts[session.key] = '';
    saveJson(STORAGE_DRAFTS, store.drafts);
    closeTriggerMenu();
    delete store.pendingRequests[session.key];
    saveJson(STORAGE_PENDING_REQ, store.pendingRequests);
    void checkPendingRecovery(session.key);

    session.running = true;
    if (res.activeAttemptId) session.activeAttemptId = res.activeAttemptId;
    if (files.length) {
      selections[session.key] = [];
      saveJson('rw_selected', selections);
      renderFiles();
    }
    setNotice('info', `消息已受理，尚无宿主读取证据（mode=${res.mode}，state=${res.receipt?.state || 'queued'}，request=${reqId.slice(0, 8)}）`);
    renderActiveSession();
    renderCatalog();
  } catch (err) {
    // Explicit rejection keeps user draft intact and leaves composer usable!
    if (err.code && err.code !== 'http_error') {
      delete store.pendingRequests[session.key];
      saveJson(STORAGE_PENDING_REQ, store.pendingRequests);
      void checkPendingRecovery(session.key);
    }
    setNotice('error', `${files.length ? '文件已送达，宿主未接受附件。取消勾选后可另发文本。' : ''}发送被拒绝（${err.code}）：${err.message} — 草稿已保留，可直接修改后重发`);
  }
}

async function handleLookup() {
  const key = store.activeKey;
  const pending = key ? store.pendingRequests[key] : null;
  if (!key || !pending) return;
  try {
    const res = await apiPost(`/api/sessions/${encodeURIComponent(key)}/lookup`, { requestId: pending.requestId });
    store.sessions.set(key, res.snapshot);
    renderActiveSession();
    if (res.lookup?.found) {
      delete store.pendingRequests[key];
      saveJson(STORAGE_PENDING_REQ, store.pendingRequests);
      void checkPendingRecovery(key);
      setNotice('good', `已找回原请求回执：state=${res.lookup.outcome?.state || 'unknown'}（未重复发送）`);
    } else {
      setNotice('warn', '未找到该请求回执，宿主尚未受理该次发送');
    }
  } catch (err) {
    setNotice('error', `查询回执失败（${err.code}）：${err.message}`);
  }
}

async function handleCancel() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session) return;
  const key = session.key;
  store.cancelling.add(key);
  renderActiveSession();
  setNotice('warn', '正在停止当前轮，等待宿主中止确认…');
  try {
    const res = await apiPost(`/api/sessions/${encodeURIComponent(key)}/cancel`, {
      attemptId: session.activeAttemptId,
    });
    if (res.snapshot) store.sessions.set(key, res.snapshot);
    if (res.status === 'cancelled') {
      const qLen = res.snapshot?.queue?.length || 0;
      const ev = res.evidence?.agent_settled_aborted ? 'agent_settled_aborted=true' : '';
      const stillBusy = res.snapshot?.running ? '；会话仍有后续任务运行中' : '';
      const queueNote = qLen > 0 ? `；队列仍保留 ${qLen} 条待处理消息` : '';
      setNotice('good', `本轮已停止（${ev}${queueNote}${stillBusy}），历史已保留，可继续发送`);
    } else if (res.status === 'already_settled') {
      setNotice('info', res.message || '当前轮已自然结束');
    } else if (res.status === 'target_changed') {
      setNotice('warn', res.message || '目标轮次已变化');
    } else if (res.status === 'outcome_unknown') {
      setNotice('warn', res.message || '尚未收到宿主中止确认');
    }
  } catch (err) {
    setNotice('error', `暂停失败（${err.code}）：${err.message}`);
  } finally {
    store.cancelling.delete(key);
    renderActiveSession();
    renderCatalog();
  }
}

async function runLocalCommand(id) {
  if (id === 'new-dsh') return createSession('dsh');
  if (id === 'new-pi') return createSession('pi');
  if (id === 'sync') return syncActiveSession();
  if (id === 'clear-draft') {
    $('#composer-input').value = '';
    if (store.activeKey) {
      store.drafts[store.activeKey] = '';
      saveJson(STORAGE_DRAFTS, store.drafts);
    }
    setNotice('info', '已清空当前草稿');
    return;
  }
  if (id === 'diag') {
    $('#telemetry-panel').classList.toggle('hidden');
    if (store.activeKey) renderTelemetryPanel(store.sessions.get(store.activeKey));
  }
}

async function ensureBackendCommands(key) {

  const res = await apiGet(`/api/sessions/${encodeURIComponent(key)}/candidates?kind=command&query=`);
  store.commandCache.set(key, res);
  return res;
}

// --- @ and / Trigger Menu ---
let triggerReqId = 0;

function closeTriggerMenu() {
  store.trigger.open = false;
  store.trigger.items = [];
  $('#trigger-menu').className = 'trigger-menu hidden';
  $('#trigger-menu').replaceChildren();
}

async function updateTriggerMenu() {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  if (!session || store.claimedCommand) return closeTriggerMenu();
  const input = $('#composer-input');
  const text = input.value;
  const pos = input.selectionStart ?? text.length;
  const before = text.slice(0, pos);

  // Leading / command trigger
  if (/^\/[^\s]*$/.test(before)) {
    const query = before.slice(1).toLowerCase();
    const myReq = ++triggerReqId;
    const localItems = LOCAL_COMMANDS
      .filter((c) => c.id.includes(query))
      .map((c) => ({ group: 'local', id: c.id, label: c.label, description: c.description }));

    let backendItems = [];
    let note = '';
    try {
      const res = await apiGet(`/api/sessions/${encodeURIComponent(session.key)}/candidates?kind=command&query=${encodeURIComponent(query)}`);
      if (myReq !== triggerReqId) return;
      if (!res.supported) {
        note = res.message || '当前宿主 R2 未暴露后端命令候选。';
      } else {
        backendItems = (res.candidates || []).map((c) => ({
          group: 'backend',
          id: c.id,
          label: '/' + (c.label || c.id),
          description: c.description || '宿主命令',
        }));
        if (!backendItems.length) {
          note = '宿主已返回空命令列表（Pi 隔离模式下仅显式加载的扩展/模板会出现在此处）。';
        }
      }
    } catch (err) {
      if (myReq !== triggerReqId) return;
      note = `查询后端命令失败：${err.message}`;
    }

    store.trigger = {
      open: true,
      kind: 'slash',
      query,
      start: 0,
      end: pos,
      items: [...backendItems, ...localItems],
      index: 0,
      note,
    };
    renderTriggerMenu();
    return;
  }

  // @ mention trigger (start of text or after whitespace)
  const atMatch = /(^|\s)@([^\s]*)$/.exec(before);
  if (atMatch) {
    const query = atMatch[2] || '';
    const start = pos - query.length - 1;
    const myReq = ++triggerReqId;
    let items = [];
    let note = '';
    try {
      const [fileRes, sesRes] = await Promise.all([
        apiGet(`/api/sessions/${encodeURIComponent(session.key)}/candidates?kind=file&query=${encodeURIComponent(query)}`),
        apiGet(`/api/sessions/${encodeURIComponent(session.key)}/candidates?kind=session&query=${encodeURIComponent(query)}`),
      ]);
      if (myReq !== triggerReqId) return;
      if (!fileRes.supported) {
        note = fileRes.message || '当前宿主未暴露 @ 候选接口，可直接输入工作区相对路径。';
      } else {
        items = [
          ...(fileRes.candidates || []).map((c) => ({
            group: 'file',
            id: c.id,
            label: '@' + (c.label || c.id),
            description: '工作区文件',
          })),
          ...(sesRes.candidates || []).map((c) => ({
            group: 'session',
            id: c.id,
            label: '@' + (c.label || c.id),
            description: '工作区会话',
          })),
        ];
        if (!items.length) note = '未匹配到工作区文件或会话。';
      }
    } catch (err) {
      if (myReq !== triggerReqId) return;
      note = `查询 @ 候选失败：${err.message}`;
    }

    store.trigger = {
      open: true,
      kind: 'at',
      query,
      start,
      end: pos,
      items,
      index: 0,
      note,
    };
    renderTriggerMenu();
    return;
  }

  closeTriggerMenu();
}

function renderTriggerMenu() {
  const menu = $('#trigger-menu');
  const tr = store.trigger;
  if (!tr.open) {
    menu.className = 'trigger-menu hidden';
    menu.replaceChildren();
    return;
  }

  const children = [];
  if (tr.note) children.push(el('div', { class: 'trigger-note', text: tr.note }));

  const groups = tr.kind === 'slash'
    ? [
        { key: 'backend', title: '后端宿主命令（command.invoke）' },
        { key: 'local', title: '本地界面命令' },
      ]
    : [
        { key: 'file', title: '工作区文件（input.candidates · file）' },
        { key: 'session', title: '工作区会话（input.candidates · session）' },
      ];

  let flatIdx = 0;
  for (const g of groups) {
    const sub = tr.items.filter((i) => i.group === g.key);
    if (!sub.length) continue;
    children.push(el('div', { class: 'trigger-section', text: g.title }));
    for (const item of sub) {
      const idx = flatIdx++;
      children.push(
        el(
          'button',
          {
            class: `trigger-item ${idx === tr.index ? 'active' : ''}`,
            type: 'button',
            role: 'option',
            onmousedown: (e) => {
              e.preventDefault();
              pickTriggerItem(item);
            },
          },
          el('span', { class: 'trigger-item-name', text: item.label }),
          el('span', { class: 'trigger-item-desc', text: item.description || '' })
        )
      );
    }
  }

  menu.className = 'trigger-menu';
  menu.replaceChildren(...children);
}

function pickTriggerItem(item) {
  const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
  const input = $('#composer-input');
  if (!session) return;

  if (store.trigger.kind === 'slash') {
    if (item.group === 'local') {
      input.value = '';
      closeTriggerMenu();
      void runLocalCommand(item.id);
      return;
    }
    store.claimedCommand = { id: item.id, description: item.description };
    input.value = '';
    store.drafts[session.key] = '';
    saveJson(STORAGE_DRAFTS, store.drafts);
    closeTriggerMenu();
    renderComposerState(session);
    input.focus();
    setNotice('info', `已选中宿主命令 /${item.id}（${item.description}），可在输入框填写参数后按回车执行`);
    return;
  }

  // @ file or session pick:
  // Candidates insert text only. No implicit file or session expansion.
  const text = input.value;
  const before = text.slice(0, store.trigger.start);
  const after = text.slice(store.trigger.end);
  const atStart = before.trim().length === 0;
  const inserted = session.host !== 'dsh' && atStart
    ? `${item.id} `
    : `@${item.id} `;
  input.value = before + inserted + after;
  const caret = before.length + inserted.length;
  input.setSelectionRange(caret, caret);
  store.drafts[session.key] = input.value;
  saveJson(STORAGE_DRAFTS, store.drafts);
  closeTriggerMenu();
  input.focus();
  if (session.host !== 'dsh' && atStart) {
    setNotice('info', `已插入工作区路径 ${item.id}，只插入文本，不自动附加内容`);
  }
}

// --- SSE Event Stream ---
function connectSse() {
  const es = new EventSource('/api/events');
  es.onopen = () => {
    store.sseConnected = true;
    renderStatus();
    void fetchCatalog();
    if (store.activeKey) void syncActiveSession();
  };
  es.onerror = () => {
    store.sseConnected = false;
    renderStatus();
  };
  es.addEventListener('status', (e) => {
    try {
      store.status = JSON.parse(e.data);
      renderStatus();
    } catch {}
  });
  es.addEventListener('session.state', (e) => {
    try {
      const msg = JSON.parse(e.data);
      const ses = store.sessions.get(msg.sessionKey);
      let sidebarChanged = false;
      if (ses) {
        const prevSig = `${ses.running}|${ses.pending?.length || 0}|${ses.pendingKinds?.length || 0}|${ses.queue?.length || 0}`;
        ses.running = msg.running;
        ses.expiredQueue = msg.expiredQueue ?? [];
        ses.queueStatus = msg.queueStatus ?? ses.queueStatus;
        ses.model = msg.model ?? ses.model;
        ses.thinkingLevel = msg.thinkingLevel ?? ses.thinkingLevel;
        ses.permissions = msg.permissions ?? ses.permissions;
        ses.capabilities = msg.capabilities ?? ses.capabilities;
        ses.liveTools = msg.liveTools ?? ses.liveTools;
        ses.activeAttemptId = msg.activeAttemptId;
        ses.source = msg.source;
        ses.queue = msg.queue ?? ses.queue;
        ses.queueRevision = msg.queueRevision ?? ses.queueRevision;
        ses.pending = msg.pending ?? [];
        ses.pendingKinds = msg.pendingKinds ?? [];
        const nextSig = `${ses.running}|${ses.pending?.length || 0}|${ses.pendingKinds?.length || 0}|${ses.queue?.length || 0}`;
        sidebarChanged = prevSig !== nextSig;
        if (!ses.running) store.liveDrafts.delete(msg.sessionKey);
        if (msg.sessionKey === store.activeKey) renderActiveSession();
      } else {
        sidebarChanged = true;
      }
      if (sidebarChanged) renderCatalog();
    } catch {}
  });
  es.addEventListener('live.delta', (e) => {
    try {
      const msg = JSON.parse(e.data);
      store.liveDrafts.set(msg.sessionKey, {
        drafts: msg.drafts || [],
        telemetry: msg.telemetry || null,
        frameCount: msg.frameCount || 0,
      });
      const ses = store.sessions.get(msg.sessionKey);
      if (ses) {
        ses.drafts = msg.drafts ?? [];
        ses.live = msg.live;
        ses.liveTools = msg.liveTools ?? ses.liveTools;
      }
      if (msg.sessionKey === store.activeKey && ses) {
        renderLiveSlot(ses);
        renderTelemetryPanel(ses);
      }
    } catch {}
  });
  es.addEventListener('live.reset', (e) => {
    try {
      const msg = JSON.parse(e.data);
      store.liveDrafts.set(msg.sessionKey, { drafts: msg.drafts || [], telemetry: null, frameCount: 0 });
      const ses = store.sessions.get(msg.sessionKey);
      if (msg.sessionKey === store.activeKey && ses) renderLiveSlot(ses);
    } catch {}
  });
  es.addEventListener('history.update', (e) => {
    try {
      const msg = JSON.parse(e.data);
      const ses = store.sessions.get(msg.sessionKey);
      if (!ses) return;
      ses.rows = msg.rows || [];
      ses.cut = msg.cut ?? ses.cut;
      ses.hasMore = msg.hasMore === true;
      ses.next = msg.next ?? null;
      ses.drafts = msg.drafts || [];
      if (msg.telemetry) ses.telemetry = msg.telemetry;
      if (msg.sessionKey === store.activeKey) {
        renderTimeline(ses);
        renderLiveSlot(ses);
        renderTelemetryPanel(ses);
      }
    } catch {}
  });
  es.addEventListener('command.update', (e) => {
    try {
      const msg = JSON.parse(e.data);
      const ses = store.sessions.get(msg.sessionKey);
      if (!ses) return;
      const idx = (ses.commands || []).findIndex((c) => c.requestId === msg.command.requestId);
      if (idx >= 0) ses.commands[idx] = msg.command;
      else ses.commands.push(msg.command);
      if (msg.sessionKey === store.activeKey) renderTimeline(ses);
    } catch {}
  });
}

// --- Event Wiring ---
function bindUiEvents() {
  const toggleDiag = () => $('#diag-drawer').classList.toggle('hidden');
  $('#diag-toggle').addEventListener('click', toggleDiag);
  $('#host-dsh-pill').addEventListener('click', toggleDiag);
  $('#host-pi-pill').addEventListener('click', toggleDiag);

  $('#host-filter').addEventListener('change', (e) => {
    store.hostFilter = e.target.value;
    void fetchCatalog();
  });
  $('#workspace-filter').addEventListener('change', (e) => {
    store.workspaceFilter = e.target.value;
    void fetchCatalog();
  });
  $('#search-input').addEventListener('input', (e) => {
    store.searchQuery = e.target.value;
    renderCatalog();
  });
  $('#refresh-catalog-btn').addEventListener('click', () => void fetchCatalog());

  $('#new-dsh-btn').addEventListener('click', () => void createSession('dsh'));
  $('#new-pi2-btn').addEventListener('click', () => void createSession('pi2'));
  $('#new-pi-btn').addEventListener('click', () => void createSession('pi'));
  $('#empty-new-dsh').addEventListener('click', () => void createSession('dsh'));
  $('#empty-new-pi').addEventListener('click', () => void createSession('pi'));

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      store.activeTab = btn.dataset.tab;
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderCatalog();
    });
  });

  $('#sync-session-btn').addEventListener('click', () => void syncActiveSession());
  $('#telemetry-toggle-btn').addEventListener('click', () => {
    $('#telemetry-panel').classList.toggle('hidden');
    if (store.activeKey) renderTelemetryPanel(store.sessions.get(store.activeKey));
  });
  $('#load-older-btn').addEventListener('click', () => void loadOlderHistory());
  $('#send-btn').addEventListener('click', () => void handleSend());
  $('#cancel-btn').addEventListener('click', () => void handleCancel());
  $('#lookup-btn').addEventListener('click', () => void handleLookup());

  const input = $('#composer-input');
  input.addEventListener('input', () => {
    saveCurrentDraft();
    void updateTriggerMenu();
  });
  input.addEventListener('click', () => void updateTriggerMenu());
  input.addEventListener('keydown', (e) => {
    if (store.trigger.open && store.trigger.items.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index + 1) % store.trigger.items.length;
        renderTriggerMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        store.trigger.index = (store.trigger.index - 1 + store.trigger.items.length) % store.trigger.items.length;
        renderTriggerMenu();
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        pickTriggerItem(store.trigger.items[store.trigger.index]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeTriggerMenu();
        return;
      }
    }
    if (e.key === 'Escape' && store.trigger.open) {
      closeTriggerMenu();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  });
}

async function restorePreviousSession() {
  const saved = loadJson(STORAGE_ACTIVE, null);
  if (!saved) return;
  try {
    const res = await apiGet(`/api/sessions/${encodeURIComponent(saved.key)}/snapshot`);
    activateSession(res.session);
    return;
  } catch {
    // Backend may have restarted; re-bind by nativeHandle if available.
  }
  if (saved.nativeHandle && saved.host && saved.workspaceId) {
    try {
      const res = await apiPost('/api/sessions/bind', {
        host: saved.host,
        workspaceId: saved.workspaceId,
        nativeHandle: saved.nativeHandle,
        mode: saved.mode,
        title: saved.title,
      });
      activateSession(res.session);
    } catch {
      // Ignore if session no longer exists.
    }
  }
}

async function init() {
  bindUiEvents();
  try {
    store.status = await apiGet('/status');
    renderStatus();
  } catch {
    renderStatus();
  }
  connectSse();
  await fetchCatalog();
  await restorePreviousSession();
}

const inbox = loadJson('rw_deliveries', []);
const selections = loadJson('rw_selected', {});
let uploading = false;
function renderFiles() {
  const key = store.activeKey;
  const selected = selections[key] || [];
  const rows = inbox.map(file => {
    const id = file.resource_id;
    const checkbox = el('input', { type: 'checkbox', checked: selected.includes(id), disabled: !key,
      onchange() {
        selections[key] = checkbox.checked ? [...selected, id] : selected.filter(x => x !== id);
        saveJson('rw_selected', selections);
        renderFiles();
      } });
    const save = el('button', { class: 'ghost-btn', text: '另存', async onclick() {
      save.disabled = true;
      try {
        const result = await apiPost('/api/save', { resource_id: id });
        $('#delivery').textContent = '已另存到 ' + result.directory + '/' + result.name;
      } catch (err) { $('#delivery').textContent = err.message; }
      finally { save.disabled = false; }
    } });
    return el('div', { class: 'delivery' }, el('label', {}, checkbox, el('bdi', { text: file.name })),
      el('small', { text: '已送达 · ' + file.bytes + ' B · ' + file.sha256.slice(0, 10) }), save);
  });
  $('#inbox').replaceChildren(...rows);
  $('#attached').textContent = inbox.filter(f => selected.includes(f.resource_id)).map(f => '附件 · ' + f.name).join('，');
}
$('#attach-btn').onclick = () => { $('#files').open = true; $('#picker').click(); };
$('#picker').onchange = async event => {
  const key = store.activeKey;
  const source = event.target;
  uploading = source.disabled = true;
  try {
    for (const file of source.files) {
      if (file.size > 8388608) throw Error('单文件不能超过 8 MiB');
      $('#delivery').textContent = '正在送达 ' + file.name;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      const blocks = [];
      for (let n = 0; n < bytes.length; n += 24576) blocks.push(btoa(String.fromCharCode(...bytes.subarray(n, n + 24576))));
      const meta = await apiPost('/api/files', { name: file.name, transfer_id: crypto.randomUUID(), sha256, data: blocks.join('') });
      if (meta.sha256 !== sha256 || Number(meta.bytes) !== bytes.length) throw Error('交付校验失败');
      inbox.unshift(meta);
      if (key) selections[key] = [...(selections[key] || []), meta.resource_id];
      saveJson('rw_deliveries', inbox);
      saveJson('rw_selected', selections);
      $('#delivery').textContent = '文件已送达。勾选后随消息提交。';
      renderFiles();
    }
  } catch (err) { $('#delivery').textContent = err.message; }
  finally { uploading = source.disabled = false; source.value = ''; }
};
renderFiles();
void init();
