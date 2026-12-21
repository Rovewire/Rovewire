/**
 * Slide-over Diagnostics, Protocol Telemetry & Local File Inbox Drawer (L3).
 *
 * Keeps all protocol internals (Features, session/binding IDs, cursors,
 * streaming telemetry table, isolated `gap.recorded` / `adaptation_incomplete`
 * records, Host native homepage link, and Stage 3 file inbox/save controls)
 * neatly organized and strictly OUT of the main conversation canvas.
 */
import { el, reveal } from './dom.js';
import { IMAGE_INPUT_DISABLED } from './attachments.js';
import { agentIcon, closeIcon, plusIcon } from './icons.js';
import { partitionTimelineRows } from './timeline-model.js';
import { getHostEntries, hostLabel } from './state.js';

export function createDiagnosticsDrawer(rootEl, callbacks) {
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
    const capsSummary = [
      `commands=${Boolean(caps.commands)}`,
      `files=${Boolean(caps.files)}`,
      `changes=${Boolean(caps.changes)}`,
      `modelSelect=${Boolean(caps.modelSelect)}`,
    ].join(' · ');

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
        el('dt', { text: 'Capabilities' }), el('dd', { text: capsSummary }),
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
        text: '说明：已对接 R3 动态模型、权限预设、turn 文件变更汇总与三态工具详情；history.revert 与 workspace.restore 未获授权时保持隐藏。',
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
              (session?.mode === 'read' || !(file.kind === 'image' ? session?.attachmentPolicy?.images : session?.attachmentPolicy?.files))),
            onchange: (e) => callbacks.onToggleFileAttachment?.(key, id, e.target.checked),
          }),
          el(
            'div',
            { class: 'drawer-file-info' },
            el('bdi', { class: 'drawer-file-name', text: file.name }),
            el('small', {
              class: 'drawer-file-meta',
              text: `${file.bytes} B · sha256 ${String(file.sha256 || '').slice(0, 10)}`,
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

  let returnFocus;
  let lastTab;
  function render(store) {
    const wasOpen = rootEl.classList.contains('is-open');
    const open = Boolean(store.diagnosticsOpen);
    if (!open && !wasOpen) return;
    rootEl.classList.toggle('is-open', open);
    rootEl.setAttribute('aria-hidden', String(!open));
    rootEl.inert = !open;
    if (!open) {
      document.getElementById(returnFocus)?.focus({ preventScroll: true });
      const panel = rootEl.querySelector('.drawer-panel');
      if (!panel || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        rootEl.replaceChildren();
      } else {
        const animation = panel.animate([{ opacity: 1 }, { transform: 'translateX(22px)', opacity: 0 }],
          { duration: 200, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
        animation.onfinish = () => {
          if (panel.parentElement === rootEl && rootEl.inert) rootEl.replaceChildren();
        };
      }
      return;
    }
    if (!wasOpen) returnFocus = store.diagnosticsTab === 'overview' ? 'settings-btn' : 'chat-diag-btn';

    const tabs = [
      { id: 'overview', label: '宿主状态' },
      { id: 'session', label: '协议与时序' },
      { id: 'files', label: `文件 (${store.inbox.length})` },
    ];

    const body = store.diagnosticsTab === 'session'
      ? renderSessionTab(store)
      : store.diagnosticsTab === 'files'
        ? renderFilesTab(store)
        : renderOverviewTab(store);

    const backdrop = el('div', {
      class: 'drawer-backdrop',
      onclick: () => callbacks.onClose?.(),
    });

    const panel = el(
      'div',
      { class: 'drawer-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': '诊断与调试抽屉' },
      el(
        'div',
        { class: 'drawer-header' },
        el('h2', { class: 'drawer-title', text: '诊断与工具' }),
        el(
          'button',
          {
            id: 'drawer-close-btn',
            class: 'btn-ghost icon-only compact',
            type: 'button',
            title: '关闭抽屉',
            onclick: () => callbacks.onClose?.(),
          },
          closeIcon(15)
        )
      ),
      el(
        'div',
        { class: 'drawer-tabs', role: 'tablist' },
        ...tabs.map((t) =>
          el('button', {
            class: `drawer-tab${store.diagnosticsTab === t.id ? ' is-active' : ''}`,
            type: 'button',
            role: 'tab',
            'aria-selected': String(store.diagnosticsTab === t.id),
            text: t.label,
            onclick: () => callbacks.onSelectTab?.(t.id),
          })
        )
      ),
      el('div', { class: 'drawer-body' }, body)
    );

    const previous = rootEl.querySelector('.drawer-panel');
    if (wasOpen && previous) {
      const scrollTop = previous.querySelector('.drawer-body').scrollTop;
      previous.querySelector('.drawer-tabs').replaceWith(panel.querySelector('.drawer-tabs'));
      const content = panel.querySelector('.drawer-body');
      previous.querySelector('.drawer-body').replaceWith(content);
      if (lastTab === store.diagnosticsTab) content.scrollTop = scrollTop;
      else {
        reveal(content, 'translateY(4px)', true);
        previous.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
      }
    } else {
      rootEl.replaceChildren(backdrop, panel);
      panel.querySelector('#drawer-close-btn').focus({ preventScroll: true });
    }
    lastTab = store.diagnosticsTab;
  }

  return { render };
}
