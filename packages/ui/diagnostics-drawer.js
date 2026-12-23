/**
 * Workbench diagnostics, protocol telemetry and the local file inbox.
 *
 * The conversation and settings share inspection content. Session activity
 * and file actions stay in the independent side rail.
 */
import { el, reveal } from './dom.js';
import { attachmentDetails, IMAGE_INPUT_DISABLED } from './attachments.js';
import { agentIcon, backIcon, closeIcon, fileTypeIcon, plusIcon } from './icons.js';
import { partitionTimelineRows } from './timeline-model.js';
import { getHostEntries, getSessionStatus, hostLabel, modelGrants, resolveWorkspaceName, sessionTitle } from './state.js';
import { occupancyLabels } from './session-stream.js';

// A tab group never moves when the host catalog or inbox changes.
const connections = { title: '连接与诊断', layout: 'page', tabs: ['overview', 'session'] };
const sessionDetails = { title: '会话与文件', layout: 'rail', tabs: ['activity', 'files'] };
const fileInbox = { title: '文件收发箱', layout: 'page', tabs: ['files'] };

export function diagnosticsView({ settingsOpen, activeKey, diagnosticsTab }) {
  if (!settingsOpen && activeKey && sessionDetails.tabs.includes(diagnosticsTab)) return sessionDetails;
  return diagnosticsTab === 'files' ? fileInbox : connections;
}

function createInspectionPanels() {
  function renderOverviewTab(store) {
    const s = store.status;
    if (!s) {
      return el('div', { class: 'drawer-empty', text: '正在连接本机服务…' });
    }

    const hostEntries = getHostEntries(s, store.catalog);
    const nativeEntry = hostEntries.find((h) => h.nativeUrl);

    const gwOk = s.gateway?.state === 'ready' || s.gateway === 'connected';
    const gatewayText = gwOk ? 'Gateway 已连接'
      : s.gateway?.state === 'starting' ? 'Gateway 正在启动'
      : String(s.gateway?.error || s.gateway?.state || s.gateway || '状态未知');
    const summaryCard = el(
      'div',
      { class: 'diag-card' },
      el(
        'div',
        { class: 'diag-card-head' },
        el('strong', { text: '运行环境' }),
        el('span', { class: `diag-state ${gwOk ? 'is-good' : 'is-danger'}`, text: gatewayText })
      ),
      el(
        'dl',
        { class: 'diag-kv' },
        el('dt', { text: '环境' }), el('dd', { text: s.environment || store.catalog?.environment || '本机' }),
        el('dt', { text: '实时通道' }), el('dd', { text: store.sseConnected ? 'SSE 已连接' : 'SSE 重连中' }),
        ...(hostEntries.some(h => h.credentials !== null)
          ? [el('dt', { text: '默认模型' }), el('dd', { text: s.model || '-' })] : []),
        ...(nativeEntry
          ? [
              el('dt', { text: `${nativeEntry.label} 原首页` }),
              el(
                'dd',
                {},
                el('a', {
                  class: 'md-link',
                  href: nativeEntry.nativeUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  text: `${nativeEntry.nativeUrl} ↗`,
                })
              ),
            ]
          : [])
      )
    );

    const hostCards = hostEntries.map((h) => {
      const key = h.host;
      const label = h.label || hostLabel(key, s);
      const proof = h.proof;
      const managed = h.credentials === null;
      const proofText = managed ? '在会话中验证' : proof?.verified
        ? `已验证 (${proof.marker})`
        : !h.credentials
          ? '缺少本机凭据'
          : proof?.error
            ? `未通过 (${proof.error})`
            : '尚未验证';

      return el(
        'div',
        { class: 'diag-card' },
        el(
          'div',
          { class: 'diag-card-head' },
          el('span', { class: 'diag-host-title' }, agentIcon(label, 16), el('strong', { text: `${label} ${h.version || ''}`.trim() })),
          el('span', {
            class: `diag-state ${h.connected ? 'is-good' : 'is-danger'}`,
            text: h.connected ? '已连接' : (h.status || '离线'),
          })
        ),
        el(
          'dl',
          { class: 'diag-kv' },
          el('dt', { text: 'Host Ref' }), el('dd', { text: h.hostRef || '-' }),
          el('dt', { text: '目录模型' }), el('dd', { text: h.catalogModel || (managed ? '由宿主管理' : s.model || '-') }),
          el('dt', { text: '凭据状态' }), el('dd', { text: managed ? '由宿主管理' : h.credentials ? '已就绪' : '缺失' }),
          el('dt', { text: '实测模型' }), el('dd', { text: proof?.providerModel || '无' }),
          el('dt', { text: '标记验证' }), el('dd', { text: proofText })
        )
      );
    });

    return el('div', { class: 'drawer-stack' }, summaryCard, ...hostCards);
  }

  function renderSessionTab(store) {
    const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
    if (!session) {
      return el('div', { class: 'drawer-empty', text: '请先打开一个会话，以查看协议详情、流式时序与适配记录。' });
    }

    const { diagnosticsGaps } = partitionTimelineRows(session.rows || []);
    const recent = [...(session.telemetry?.recent || [])];
    if (session.telemetry?.active) recent.push({ ...session.telemetry.active, settledBy: 'streaming' });

    const caps = session.capabilities || {};
    const grants = modelGrants(session);
    const capsSummary = [
      `commands=${Boolean(caps.commands)}`,
      `files=${Boolean(caps.files)}`,
      `changes=${Boolean(caps.changes)}`,
      `modelSelect=${grants.select}`,
      `reasoningSelect=${grants.reasoning}`,
    ];

    const modelText = session.model?.model_id
      ? `${session.model.provider ? `${session.model.provider} / ` : ''}${session.model.model_id} (${session.model.source || 'effective'})`
      : '—';

    const permText = session.permissions
      ? `${session.permissions.current || '-'} (live=${Boolean(session.permissions.live)})`
      : '宿主不支持';

    const metaCard = el(
      'div',
      { class: 'diag-card' },
      el('div', { class: 'diag-card-head' }, el('strong', { text: '会话协议标识 (R3)' })),
      el(
        'dl',
        { class: 'diag-kv' },
        el('dt', { text: 'Host' }), el('dd', { text: `${hostLabel(session.host, store.status)} (${session.hostRef || '-'})` }),
        el('dt', { text: 'Session ID' }), el('dd', { text: session.sessionId || '-' }),
        el('dt', { text: 'Binding ID' }), el('dd', { text: session.bindingId || '-' }),
        el('dt', { text: 'Workspace ID' }), el('dd', { text: session.workspaceId || '-' }),
        el('dt', { text: 'Mode / Source' }), el('dd', { text: `${session.mode || '-'} / ${session.source || 'unknown'}` }),
        el('dt', { text: 'Model' }), el('dd', { text: modelText }),
        el('dt', { text: 'Model Scope' }), el('dd', { text: session.scopeEffect || '-' }),
        el('dt', { text: 'Thinking' }), el('dd', { text: session.thinkingLevel ?? '—' }),
        el('dt', { text: 'Permissions' }), el('dd', { text: permText }),
        el('dt', { text: 'Capabilities' }),
        el('dd', { class: 'diag-capabilities' }, ...capsSummary.map(text => el('span', { text }))),
        el('dt', { text: 'Queue State' }), el('dd', { text: `${session.queueStatus || '-'} · active=${(session.queue || []).length} · expired=${(session.expiredQueue || []).length}` }),
        el('dt', { text: 'Active Attempt' }), el('dd', { text: session.activeAttemptId || '(none)' }),
        el('dt', { text: 'History Cut' }), el('dd', { text: String(session.cut ?? '0') })
      )
    );

    const featuresCard = el(
      'div',
      { class: 'diag-card' },
      el(
        'div',
        { class: 'diag-card-head' },
        el('strong', { text: `Negotiated Features (${(session.features || []).length})` })
      ),
      el(
        'div',
        { class: 'diag-feature-list' },
        ...(session.features || []).map((f) => el('code', { class: 'diag-feature-tag', text: f }))
      ),
      el('p', {
        class: 'diag-note',
        text: '此处列出会话协商的能力。具体操作还受工作区授权和宿主当前状态限制。',
      })
    );

    const gapCard = el(
      'div',
      { class: 'diag-card' },
      el(
        'div',
        { class: 'diag-card-head' },
        el('strong', { text: '已隔离适配记录 (gap.recorded)' }),
        el('span', { class: 'diag-state is-muted', text: `${diagnosticsGaps.length} 条` })
      ),
      diagnosticsGaps.length
        ? el(
            'ul',
            { class: 'diag-gap-list' },
            ...diagnosticsGaps.slice(-20).map((g) =>
              el('li', {}, el('code', { text: g.code }), el('span', { text: `cursor ${g.cursor || '-'}` }))
            )
          )
        : el('p', { class: 'diag-note', text: '当前会话无 gap.recorded 记录。' })
    );

    const telemetryCard = el(
      'div',
      { class: 'diag-card' },
      el('div', { class: 'diag-card-head' }, el('strong', { text: '流式时序记录' })),
      el(
        'div',
        { class: 'diag-table-wrap' },
        el(
          'table',
          { class: 'diag-table' },
          el(
            'thead',
            {},
            el('tr', {}, el('th', { text: 'Req' }), el('th', { text: 'Mode' }), el('th', { text: '首段' }), el('th', { text: '帧数' }), el('th', { text: '字符' }), el('th', { text: '状态' }))
          ),
          el(
            'tbody',
            {},
            ...(recent.length
              ? recent.reverse().map((t) =>
                  el(
                    'tr',
                    {},
                    el('td', { text: t.requestId?.slice(0, 8) || '-' }),
                    el('td', { text: t.mode || '-' }),
                    el('td', { text: t.firstDeltaAt ? `${t.firstDeltaAt - t.submitAt}ms` : '-' }),
                    el('td', { text: String(t.deltaCount ?? 0) }),
                    el('td', { text: String(t.totalChars ?? 0) }),
                    el('td', { text: t.settledBy || '-' })
                  )
                )
              : [el('tr', {}, el('td', { colspan: 6, text: '尚未采集到流式记录' }))])
          )
        )
      )
    );

    return el('div', { class: 'drawer-stack' }, metaCard, gapCard, telemetryCard, featuresCard);
  }

  return {
    overview: { label: '宿主', body: renderOverviewTab },
    session: { label: '协议与时序', body: renderSessionTab },
  };
}

const inspectionPanels = createInspectionPanels();

function createDrawerPanels(callbacks) {
  function renderActivityTab(store) {
    const session = store.sessions.get(store.activeKey);
    if (!session) return el('p', { class: 'drawer-empty', text: '打开会话后可查看运行状态。' });
    const status = getSessionStatus({}, session);
    const online = store.sseConnected && store.bindingReady && (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected;
    const label = hostLabel(session.host, store.status);
    const workspace = resolveWorkspaceName(session.workspaceId, session.host, store.catalog?.workspaces || []);
    const activity = store.cancelling.has(session.key) ? '正在停止'
      : status.awaiting ? '待处理' : status.running ? '运行中'
      : session.occupancy === 'detached_idle' ? '空闲' : occupancyLabels[session.occupancy] || '未报告';
    const row = (name, value) => el('div', { class: 'activity-row' },
      el('dt', { text: name }), el('dd', { text: value }));
    const inbox = (store.selectedFiles[session.key] || []).length;
    return el('div', { class: 'drawer-stack' },
      el('div', { class: 'activity-detail' },
        el('div', { class: 'diag-host-title' }, agentIcon(label, 19), label),
        el('h3', { text: sessionTitle(session) }),
        el('p', { text: workspace || '通用会话' }),
        el('dl', {},
          row('连接', !store.sseConnected || !store.bindingReady ? '正在重连' : online ? '已连接' : '未连接'),
          row(online ? '会话状态' : '上次确认', activity),
          row('访问方式', status.isReadOnly ? '只读' : session.mode === 'continue' ? '可续聊' : '未报告'),
          row('当前模型', session.model?.model_id || '未报告'),
          row('待处理', status.pendingCount || (status.awaiting ? '有待处理项' : 0)),
          row('排队消息', session.queueStatus === 'unknown' ? '未知'
            : session.queueStatus || session.queue?.length ? status.queueCount : '未报告'),
          row('已选附件', inbox),
          store.pendingRequests[session.key] && row('发送回执', '等待确认'))),
      (status.awaiting || store.pendingRequests[session.key]) &&
        el('button', { class: 'btn-secondary', type: 'button', onclick: callbacks.onClose,
          text: status.awaiting ? '返回会话查看待处理项' : '返回会话查看回执' }));
  }

  function renderFilesTab(store) {
    const key = store.activeKey;
    const session = store.sessions.get(key);
    const selected = key ? (store.selectedFiles[key] || []) : [];

    const topBar = el(
      'div',
      { class: 'diag-card' },
      el(
        'div',
        { class: 'diag-card-head' },
        el('strong', { text: '本机文件收发箱' }),
        el(
          'button',
          {
            class: 'btn-secondary compact',
            type: 'button',
            disabled: store.uploading,
            onclick: () => callbacks.onPickFiles?.(),
          },
          plusIcon(13),
          el('span', { text: store.uploading ? '送达中…' : '发送到收发箱' })
        )
      ),
      el('p', {
        class: 'diag-note',
        text: '单文件上限 8 MiB。勾选后附加到当前会话，每轮最多 8 个。点击「另存」可将已送达副本校验后保存到本机 Downloads 目录。',
      }),
      store.deliveryStatus
        ? el('div', { id: 'delivery', class: 'drawer-delivery-status', role: 'status', text: store.deliveryStatus })
        : null
    );

    const fileRows = store.inbox.map((file) => {
      const id = file.resource_id;
      const details = attachmentDetails(file);
      const isChecked = selected.includes(id);
      const saveBtn = el('button', {
        class: 'btn-ghost compact',
        type: 'button',
        text: '另存',
        onclick: async () => {
          saveBtn.disabled = true;
          try {
            await callbacks.onSaveFileCopy?.(id);
          } finally {
            saveBtn.disabled = false;
          }
        },
      });

      return el(
        'div',
        { class: 'drawer-file-row' },
        el(
          'label',
          { class: 'drawer-file-check', title: file.kind === 'image' && session?.imageInputDisabled ? IMAGE_INPUT_DISABLED : '' },
          el('input', {
            type: 'checkbox',
            checked: isChecked,
            disabled: store.selectingSession || store.uploading || !key || (!isChecked &&
              (session?.mode === 'read' || session?.running || !(file.kind === 'image'
                ? session?.attachmentPolicy?.images && !session.imageInputDisabled : session?.attachmentPolicy?.files))),
            onchange: (e) => callbacks.onToggleFileAttachment?.(key, id, e.target.checked),
          }),
          fileTypeIcon(details.type, 17),
          el(
            'div',
            { class: 'drawer-file-info' },
            el('bdi', { class: 'drawer-file-name', text: details.name }),
            el('small', {
              class: 'drawer-file-meta',
              text: [details.detail, file.sha256 && 'sha256 ' + file.sha256.slice(0, 10)].filter(Boolean).join(' · '),
            })
          )
        ),
        saveBtn
      );
    });

    const listCard = el(
      'div',
      { class: 'diag-card' },
      el('div', { class: 'diag-card-head' }, el('strong', { text: `已送达文件 (${store.inbox.length})` })),
      fileRows.length
        ? el('div', { id: 'inbox', class: 'drawer-file-list' }, ...fileRows)
        : el('p', { class: 'diag-note', text: '尚无已送达文件，可在输入框左下角点击「+」或上方按钮选择本地文件。' })
    );

    return el('div', { class: 'drawer-stack' }, topBar, listCard);
  }

  return {
    ...inspectionPanels,
    activity: { label: '会话', body: renderActivityTab },
    files: { label: '文件', body: renderFilesTab },
  };
}

function createTabList(select) {
  const bar = el('div', {
    class: 'drawer-tabs', role: 'tablist',
    onkeydown: event => {
      const index = Array.from(bar.children).indexOf(event.target);
      const count = bar.childElementCount;
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: count - 1 }[event.key];
      if (next === undefined || index < 0) return;
      event.preventDefault();
      const target = bar.children[(next + count) % count];
      select(target.dataset.tab);
      target.focus({ preventScroll: true });
    },
  });
  return bar;
}

function markSelected(bar, tab) {
  for (const button of bar.children) {
    const selected = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
}

// The transcript stays mounted so inspection never discards its scroll position.
export function createConversationTabs(timeline, select) {
  const bar = createTabList(select);
  bar.classList.add('conversation-tabs');
  bar.setAttribute('aria-label', '会话视图');
  const details = el('div', {
    id: 'conversation-inspection', class: 'drawer-body conversation-inspection',
    role: 'tabpanel', tabindex: '0',
  });
  const body = el('div', { class: 'conversation-content' }, timeline, details);
  const buttons = ['chat', ...connections.tabs].map(id => el('button', {
    id: 'main-tab-' + id, class: 'drawer-tab', type: 'button', role: 'tab',
    'data-tab': id, 'aria-controls': id === 'chat' ? timeline.id : details.id,
    text: id === 'chat' ? '对话' : inspectionPanels[id].label, onclick: () => select(id),
  }));
  bar.append(...buttons);
  const protocol = bar.querySelector('[data-tab="session"]');
  let lastTab;
  let lastKey;

  function render(store, gapCount) {
    const tab = store.mainTab;
    const changed = lastTab !== tab || lastKey !== store.activeKey;
    markSelected(bar, tab);
    protocol.title = gapCount ? `协议与时序（含 ${gapCount} 条已隔离适配记录）` : '协议与时序';
    timeline.inert = tab !== 'chat';
    details.hidden = tab === 'chat';
    if (details.hidden) {
      if (changed) details.replaceChildren();
    } else {
      const scroll = changed ? 0 : details.scrollTop;
      details.setAttribute('aria-labelledby', 'main-tab-' + tab);
      details.replaceChildren(inspectionPanels[tab].body(store));
      details.scrollTop = scroll;
      if (changed) reveal(details, 'translateY(4px)', true);
    }
    lastTab = tab;
    lastKey = store.activeKey;
  }

  return { bar, body, render };
}

export function createDiagnosticsDrawer(rootEl, callbacks) {
  const tabs = createDrawerPanels(callbacks);
  const back = el('button', {
    type: 'button', class: 'btn-ghost icon-only compact settings-back',
    'aria-label': '返回设置', title: '返回设置 (Esc)', onclick: callbacks.onClose,
  }, backIcon(19));
  const heading = el('h1', { class: 'chat-title' });
  const pageHeader = el('header', { class: 'chat-topbar page-heading' },
    el('div', { class: 'chat-topbar-left' }, back, heading));
  const close = el('button', {
    id: 'drawer-close-btn', class: 'btn-ghost icon-only', type: 'button', onclick: callbacks.onClose,
  }, closeIcon(20));
  const bar = createTabList(callbacks.onSelectTab);
  const toolbar = el('div', { class: 'drawer-toolbar' }, bar, close);
  const content = el('div', { class: 'drawer-body', id: 'diagnostics-content', tabindex: '0' });
  const panel = el('div', { class: 'drawer-panel' }, toolbar, content);
  let lastView;
  let lastTab;

  function render(store) {
    if (!store.diagnosticsOpen) {
      if (!lastView) return;
      rootEl.classList.remove('is-open');
      rootEl.setAttribute('aria-hidden', 'true');
      rootEl.replaceChildren();
      content.replaceChildren();
      lastView = lastTab = null;
      return;
    }
    const view = diagnosticsView(store);
    const tab = view.tabs.includes(store.diagnosticsTab) ? store.diagnosticsTab : view.tabs[0];
    const context = store.settingsOpen ? 'settings' : store.activeKey ? 'conversation' : 'workbench';
    const entering = lastView !== view || rootEl.dataset.context !== context;
    const tabbed = view.tabs.length > 1;
    if (entering) {
      rootEl.dataset.layout = view.layout;
      rootEl.dataset.context = context;
      rootEl.setAttribute('aria-label', view.title);
      rootEl.setAttribute('aria-hidden', 'false');
      rootEl.classList.add('is-open');
      heading.textContent = view.title;
      close.hidden = store.settingsOpen;
      close.setAttribute('aria-label', '关闭' + view.title);
      close.title = '关闭' + view.title + ' (Esc)';
      bar.setAttribute('aria-label', view.title);
      bar.replaceChildren(...(tabbed ? view.tabs : []).map(id => el('button', {
        id: 'tab-' + id, class: 'drawer-tab', type: 'button', role: 'tab',
        'data-tab': id, 'aria-controls': 'diagnostics-content',
        text: tabs[id].label, onclick: () => callbacks.onSelectTab(id),
      })));
      toolbar.hidden = !tabbed && store.settingsOpen;
      bar.hidden = !tabbed;
      content.setAttribute('role', tabbed ? 'tabpanel' : 'region');
      if (tabbed) content.removeAttribute('aria-label');
      else content.setAttribute('aria-label', view.title);
      if (store.settingsOpen) rootEl.replaceChildren(pageHeader, panel);
      else rootEl.replaceChildren(panel);
    }
    markSelected(bar, tab);
    const files = bar.querySelector('[data-tab="files"]');
    if (files) files.textContent = '文件 (' + store.inbox.length + ')';
    const changed = entering || lastTab !== tab;
    const scroll = changed ? 0 : content.scrollTop;
    if (tabbed) content.setAttribute('aria-labelledby', 'tab-' + tab);
    else content.removeAttribute('aria-labelledby');
    content.replaceChildren(tabs[tab].body(store));
    content.scrollTop = scroll;
    if (changed) {
      reveal(content, view.layout === 'rail' ? 'none' : 'translateY(4px)', true);
      const target = tabbed ? bar.querySelector('[aria-selected="true"]') : store.settingsOpen ? back : close;
      target.focus({ preventScroll: true });
    }
    lastView = view;
    lastTab = tab;
  }

  return { render };
}
