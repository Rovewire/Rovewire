import { canReleaseSession, featureEnabled, sendMode, occupancyLabels, occupancyNotice, occupancyHint } from './session-stream.js';
import { canUpdateQueue } from './session-controls.js';
import { IMAGE_INPUT_DISABLED } from './attachments.js';
/**
 * Decoupled Conversation Detail & Floating Composer View (R3).
 *
 * Strictly decoupled from `sidebar-view.js` so narrow/mobile viewports can drill
 * down from full-screen list <-> full-screen conversation via `onBackToList`.
 */
import { el, noticeButton, retirePanel } from './dom.js';
import {
  agentIcon,
  agentKind,
  alertIcon,
  attachmentIcon,
  backIcon,
  checkIcon,
  chevronIcon,
  closeIcon,
  lockIcon,
  modelIcon,
  refreshIcon,
  rovewireMark,
  sendIcon,
  shieldIcon,
  stopIcon,
} from './icons.js';
import { createMessageMedia } from './markdown.js';
import { createComposerField, navigatePicker, restoreToolbarFocus } from './composer-field.js';
import { composerText } from './session-actions.js';
import { hasSessionPermissionScope } from './session-settings.js';
import { createTimelineView } from './timeline-view.js';
import { createSessionLauncher } from './session-launcher.js';
import { createInteractionView } from './interaction-view.js';
import { createConversationHeader } from './conversation-header.js';
import { modeControl } from './execution-mode.js';
import { createConversationTabs } from './diagnostics-drawer.js';
import {
  canListSessionModels, hostLabel, modelPickerState, nextTurnSettings, resolveModelDisplay, sameModel,
} from './state.js';

const effortNames = new Map([
  ['minimal', '最低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '超高'],
  ['off', '关闭'], ['none', '关闭'], ['default', '默认'], ['auto', '自动'],
]);
const effortName = value => effortNames.get(value) || value;

const permissionNames = new Map([
  ['codex:read-only', '只读'], ['codex:readOnly', '只读'],
  ['codex:workspace-write', '工作区可写'], ['codex:workspaceWrite', '工作区可写'],
  ['codex:danger-full-access', '完全访问'], ['dsh:custom', '自定义'],
  ['claude-code:manual', '手动审批'], ['claude-code:acceptEdits', '自动接受编辑'],
  ['antigravity:request-review', '请求审核'], ['antigravity:always-proceed', '始终允许'],
]);
function permissionName(host, id, item) {
  const label = item?.label;
  if (label && label !== id && !(host === 'dsh' && id === 'custom' && label === 'Custom')) return label;
  return permissionNames.get(host + ':' + id) || id || '由 Agent 管理';
}
function permissionDescription(host, item) {
  if (host === 'dsh' && item.id === 'custom' &&
      item.description === 'Current sandbox and approval settings do not match a preset.') {
    return '当前的沙盒与审批设置不属于已有的权限预设。';
  }
  if (host === 'codex' && item.description === 'on-request') return '需要时请求批准';
  return item.description;
}

function settingsNotice(session, store) {
  const { model, effort, presetId, modeId } = nextTurnSettings(session);
  // Older services attach internal intent transitions to every snapshot.
  // Keep only changes the person needs to know about.
  const notice = session.notice === '待下次发送生效' ? '设置将在下次发送时生效'
    : session.notice === '已交回，未生效设置已作废' ? '已交回会话，下次发送的设置已取消'
    : '';
  if (!model && !presetId && !modeId) return notice;
  const target = model && resolveModelDisplay({ model }, store.modelCatalog.get(session.key));
  const presets = store.permissionsCatalog.get(session.key)?.data?.items || session.permissions?.items;
  const permission = presetId && permissionName(session.host, presetId, presets?.find(item => item.id === presetId));
  const changes = [target?.label, effort && '思考 ' + effortName(effort),
    permission && '权限 ' + permission, modeId && '模式 ' + modeId];
  const next = '下次发送 · ' + changes.filter(Boolean).join(' · ');
  return notice && session.notice !== '待下次发送生效' ? next + ' · ' + notice : next;
}

export function createConversationView(rootEl, callbacks) {
  const mediaView = createMessageMedia(rootEl, callbacks.mediaReader);
  let stageMounted = false;
  let header;
  let conversationTabs;
  const readingPositions = new Map();
  let transcript;
  let dockCardsHostEl = null;
  let dockStatus, interactions;
  let composerHostEl = null;
  let textareaEl = null;
  let composerObserver;
  let draftField;
  let modelScroll = 0;
  let effortScroll = 0;
  let effortOwner;
  let lastRenderedSessionKey = null;

  function scrollToBottom(smooth) {
    transcript?.scrollToBottom(smooth);
  }

  function placeModelMenu(panel, trigger, bar) {
    const gap = 8;
    const minLevelsWidth = 144;
    // Measure relative to the pane so its entrance animation cancels out.
    const pane = rootEl.getBoundingClientRect();
    const drillIn = pane.width < 500 || bar.clientWidth < 390;
    const barEdge = bar.getBoundingClientRect().right;
    const edge = Math.min(drillIn ? barEdge : trigger.getBoundingClientRect().right, pane.right - gap);
    const roomRight = pane.right - edge - 2 * gap;
    const openLeft = !drillIn && panel.classList.contains('has-levels') && roomRight < minLevelsWidth;
    // Keep the model list anchored even when the level list opens or closes.
    const roomLeft = edge - pane.left - 2 * gap;
    const maxWidth = openLeft ? roomLeft - Math.min(minLevelsWidth, roomLeft / 2) : edge - pane.left - gap;
    panel.classList.toggle('is-stacked', drillIn);
    panel.style.right = (barEdge - edge) + 'px';
    panel.style.maxWidth = Math.max(0, maxWidth) + 'px';
    panel.style.transformOrigin = 'right bottom';

    const levels = panel.querySelector('.model-levels');
    if (levels && drillIn) {
      levels.style.left = levels.style.right = '';
    } else if (levels) {
      const available = openLeft ? 'calc(' + roomLeft + 'px - 100%)' : roomRight + 'px';
      panel.style.setProperty('--effort-width', 'min(190px, ' + available + ')');
      levels.style.left = openLeft ? 'auto' : '';
      levels.style.right = openLeft ? 'calc(100% + ' + gap + 'px)' : '';
    }
  }

  function placePicker() {
    const panel = composerHostEl?.querySelector('.composer-bar .popover-panel');
    if (panel) {
      // Menus share the bar as their offset parent. Follow the actual button
      // after a wrap, viewport change or a change in the model name.
      const trigger = panel.previousElementSibling;
      const bar = panel.offsetParent;
      if (bar && trigger) {
        if (panel.classList.contains('model-popover')) {
          placeModelMenu(panel, trigger, bar);
        } else {
          const edge = trigger.offsetLeft + trigger.offsetWidth;
          const left = Math.max(0, Math.min(edge + 8, bar.clientWidth) - panel.offsetWidth);
          panel.style.left = left + 'px';
          panel.style.transformOrigin = (edge - trigger.offsetWidth / 2 - left) + 'px bottom';
        }
        panel.style.bottom = (bar.clientHeight - trigger.offsetTop + 14) + 'px';
      }
    }
  }

  let launcher;
  function renderEmptyStage(store) {
    if (!launcher) {
      launcher = createSessionLauncher(callbacks, { startPage: true });
      rootEl.replaceChildren(el('div', { class: 'empty-stage' },
        el('button', {
          type: 'button', class: 'btn-ghost icon-only compact mobile-back-btn start-back',
          title: '返回会话列表', 'aria-label': '返回会话列表', onclick: () => callbacks.onBackToList?.(),
        }, backIcon(19)),
        el('div', { class: 'launch-panel' },
          el('div', { class: 'launch-heading' }, launcher.back, rovewireMark(34), el('h1', {}, launcher.title)),
          launcher.root)));
    }
    launcher.render(store);
    const panel = launcher.root.parentElement;
    panel.querySelector('.launch-notice')?.remove();
    if (store.notice) panel.append(el('div', {
      class: 'launch-message launch-notice',
      role: store.notice.kind === 'error' ? 'alert' : 'status',
    }, el('span', { text: store.notice.text }), noticeButton(store.notice)));
  }

  function renderQueueBar(session) {
    const queue = (session.queue || []).filter(item => item.placement !== 'next_step');
    const expired = Array.isArray(session.expiredQueue) ? session.expiredQueue : [];
    const unknownStatus = session.queueStatus === 'unknown';

    if (!queue.length && !expired.length && !unknownStatus) return null;

    const updating = callbacks.sessionControls?.pending(session.key, 'queue');
    const blocks = [];

    if (unknownStatus) {
      blocks.push(el('div', { class: 'queue-unknown-banner', role: 'status' }, alertIcon(13),
        el('span', { class: 'queue-unknown-text', text: '排队消息暂不可用，草稿会保留。' })));
    }

    if (queue.length) {
      blocks.push(
        ...queue.map(item => {
          const text = (item.content || []).filter((p) => p.type === 'text').map((p) => p.text).join(' ');
          const steer = canUpdateQueue(session, 'steer', item.queue_id);
          const remove = canUpdateQueue(session, 'remove', item.queue_id);
          return el(
            'div',
            { class: 'queue-card-row' },
            el('span', { class: 'queue-placement', text: '后续' }),
            el('span', { class: 'queue-row-text', text: text || '[队列消息]' }),
            steer || remove
              ? el(
                  'div',
                  { class: 'queue-row-actions' },
                  steer
                    ? el('button', {
                        class: 'btn-ghost compact',
                        type: 'button',
                        text: '引导', disabled: updating,
                        onclick: () => callbacks.onQueueAction?.(session.key, 'steer', item.queue_id, session),
                      })
                    : null,
                  remove && el('button', {
                    class: 'btn-ghost compact',
                    type: 'button',
                    text: '移除', disabled: updating,
                    onclick: () => callbacks.onQueueAction?.(session.key, 'remove', item.queue_id, session),
                  })
                )
              : null
          );
        })
      );
    }

    if (expired.length) {
      blocks.push(el('div', { class: 'queue-expired-section', role: 'status',
        text: '上次排队的 ' + expired.length + ' 条消息已失效，不会自动发送。' }));
    }

    return el('div', { class: 'queue-card', id: 'queue-panel' }, ...blocks);
  }

  function renderQueueConfirmCard(session, store) {
    const qc = store.queueConfirm;
    if (!qc || qc.sessionKey !== session.key) return null;

    return el(
      'div',
      { class: 'interaction-card queue-confirm-card', id: 'queue-confirm-card', role: 'alertdialog', 'aria-label': '确认保留待处理队列' },
      el(
        'div',
        { class: 'interaction-head' },
        el('span', { class: 'interaction-title', text: '保留之前的排队消息？' })
      ),
      el('div', {
        class: 'interaction-body',
        text: `还有 ${qc.queueCount} 条消息在排队。发送后，这些消息可能会继续按顺序执行。`,
      }),
      el(
        'div',
        { class: 'interaction-actions' },
        el('button', {
          id: 'confirm-queue-send-btn',
          class: 'btn-primary',
          type: 'button',
          text: '保留并发送',
          onclick: () => callbacks.onConfirmQueueSend?.(),
        }),
        el('button', {
          id: 'cancel-queue-send-btn',
          class: 'btn-ghost',
          type: 'button',
          text: '取消',
          onclick: () => callbacks.onCancelQueueSend?.(),
        })
      )
    );
  }

  let renderedCandidates;
  function renderTrigger(store) {
    const shell = composerHostEl?.querySelector('.composer-shell');
    if (!shell) return;
    const current = shell.querySelector('.trigger-popover');
    const { open, items, index } = store.trigger;
    if (!open) {
      if (!current) return;
      renderedCandidates = null;
      textareaEl?.removeAttribute('aria-controls');
      textareaEl?.removeAttribute('aria-activedescendant');
      retirePanel(current, document.body);
      if (current?.parentNode === shell) current.remove();
      return;
    }
    const active = items[index] && 'composer-option-' + index;
    textareaEl?.setAttribute('aria-controls', 'composer-candidates');
    if (active) textareaEl?.setAttribute('aria-activedescendant', active);
    else textareaEl?.removeAttribute('aria-activedescendant');
    if (current && renderedCandidates === items) {
      const previous = current.querySelector('.is-active');
      if (!active || previous?.id === active) return;
      previous?.classList.remove('is-active');
      previous?.setAttribute('aria-selected', 'false');
      const chosen = current.querySelector('#' + active);
      chosen?.classList.add('is-active');
      chosen?.setAttribute('aria-selected', 'true');
      chosen?.scrollIntoView({ block: 'nearest' });
    } else {
      const next = renderTriggerMenu(store);
      renderedCandidates = items;
      if (current) {
        current.replaceChildren(...next.children);
        current.scrollTop = 0;
      } else shell.prepend(next);
    }
  }

  function renderTriggerMenu(store) {
    const tr = store.trigger;
    if (!tr.open) return null;

    const children = [];
    if (tr.note) children.push(el('div', { class: 'trigger-note', text: tr.note }));

    const groups = tr.kind === 'slash'
      ? [
          { key: 'backend', title: 'Agent 命令' },
          { key: 'local', title: '工作台命令' },
        ]
      : [
          { key: 'file', title: '工作区文件' },
          { key: 'session', title: '工作区会话' },
        ];

    let flatIdx = 0;
    for (const g of groups) {
      const sub = tr.items.filter((i) => i.group === g.key);
      if (!sub.length) continue;
      children.push(el('div', { class: 'popover-label', text: g.title }));
      for (const item of sub) {
        const idx = flatIdx++;
        children.push(
          el(
            'button',
            {
              class: `trigger-option${idx === tr.index ? ' is-active' : ''}`,
              id: 'composer-option-' + idx, type: 'button', tabindex: '-1',
              role: 'option',
              'aria-selected': String(idx === tr.index),
              onmousedown: e => e.preventDefault(),
              onclick: () => callbacks.onPickTrigger?.(item),
            },
            el('span', { class: 'trigger-option-name', text: item.label }),
            el('span', { class: 'trigger-option-desc', text: item.description || '' })
          )
        );
      }
    }

    return el('div', { id: 'composer-candidates', class: 'popover-panel trigger-popover', tabindex: '-1',
      role: 'listbox', 'aria-label': '候选菜单' }, ...children);
  }

  function renderPermissionsControl(session, store) {
    const ops = session.capabilities?.operations;
    const supported = (session.permissions || featureEnabled(session, 'permission.list')) &&
      ops?.['permission.list']?.enabled !== false;
    const catState = supported && store.permissionsCatalog.get(session.key);
    const perm = catState?.data || (supported && session.permissions) || {};
    const items = Array.isArray(perm.items) ? perm.items : [];
    const currentItem = items.find((i) => i.id === perm.current);
    const currentLabel = permissionName(session.host, perm.current, currentItem);
    const pending = nextTurnSettings(session).presetId;

    const disabled = session.running || session.mode === 'read' || !supported || ops?.['permission.select']?.enabled === false ||
      !hasSessionPermissionScope(session) || session.permissions?.live === false ||
      (session.permissions?.current != null && session.permissions.current !== perm.current);
    const isLive = perm.live === true && !disabled;
    const unavailable = {
      pi:'工具权限由 Pi 管理，Rovewire 不会额外限制工具执行。',
    };
    const reason = !supported ? unavailable[session.host] || '权限由 Agent 管理，无法在这里更改。'
      : session.mode === 'read' ? '只读会话，仅可查看。'
      : session.running ? '回合结束后可切换。' : '当前只能查看权限。';
    const popover = store.permissionsPopoverOpen
      ? el(
          'div',
          {
            id: 'permissions-popover',
            class: 'popover-panel permissions-popover',
            role: 'menu',
            'aria-label': '切换权限预设',
            onclick: (e) => e.stopPropagation(),
          },
          el('div', { class: 'popover-label', text: hostLabel(session.host, store.status) + ' · ' + currentLabel }),
          !isLive
            ? el('div', { class: 'popover-warn-banner', text: reason })
            : null,
          isLive && ['claude-code','antigravity'].includes(session.host)
            ? el('div', { class: 'trigger-note', text: '切换仅影响此会话，从下一回合生效。' })
            : null,
          !supported ? null : catState?.loading
            ? el('div', { class: 'trigger-note', text: '正在加载权限选项…' })
            : catState?.error
              ? el('div', { class: 'trigger-note', text: '暂时无法读取权限选项。' })
              : !items.length
                ? el('div', { class: 'trigger-note', text: '没有可切换的权限选项' })
                : el(
                    'div',
                    { class: 'model-option-list' },
                    ...items.map((item) => {
                      const isCurrent = item.id === perm.current;
                      const isPending = item.id === pending;
                      const canSelect = isLive && !catState?.loading && !(pending ? isPending : isCurrent) && item.selectable === true;
                      return el(
                        'button',
                        {
                          class: `popover-option perm-option${isCurrent ? ' is-selected' : ''}${canSelect ? '' : ' is-disabled'}`,
                          type: 'button',
                          role: 'menuitemradio',
                          disabled: !canSelect,
                          'data-perm-id': item.id,
                          'aria-checked': String(isCurrent),
                          onclick: () => callbacks.onSelectPermission?.(session.key, item),
                        },
                        el(
                          'div',
                          { class: 'model-option-main' },
                          el('span', { class: 'popover-option-title', text: permissionName(session.host, item.id, item) }),
                          item.description
                            ? el('span', { class: 'perm-option-desc', text: permissionDescription(session.host, item) })
                            : null
                        ),
                        isPending ? el('span', { class: 'model-level-label', text: '下次发送' }) : isCurrent
                          ? checkIcon(13)
                          : !canSelect && item.selectable === false
                            ? el('span', { class: 'option-disabled-tag', text: '不可选' })
                            : null
                      );
                    })
                  )
        )
      : null;

    return el(
      'div',
      { class: 'model-capsule-wrap' },
      el(
        'button',
        {
          id: 'permissions-selector-btn',
          'aria-haspopup': 'menu', 'aria-controls': popover ? 'permissions-popover' : null,
          'aria-label': `权限预设：${currentLabel}`,
          class: `btn-ghost compact model-capsule${store.permissionsPopoverOpen ? ' is-active' : ''}`,
          type: 'button',
          title: '权限预设 · ' + currentLabel,
          'aria-expanded': String(Boolean(popover)),
          onclick: (e) => {
            e.stopPropagation();
            callbacks.onTogglePermissionsPopover?.(session.key, Boolean(supported));
          },
        },
        shieldIcon(17),
        supported && el('span', { class: 'model-chip-text', text: currentLabel })
      ),
      popover
    );
  }

  function renderModelControl(session, store) {
    const hostStatus = (store.status?.agents ?? store.status?.hosts)?.[session.host];
    const modelState = store.modelCatalog.get(session.key);
    const resolved = resolveModelDisplay(session, modelState, hostStatus);
    const providerHint = [resolved?.name, resolved?.provider].filter(Boolean).join(' · ');
    const models = modelState?.models || [];
    const { canSwitch, canSetEffort, current, pending, available, hasLevels, offersLevels, effortNote } =
      modelPickerState(session, models);
    const scopeEffect = session.scopeEffect;
    const isHostDefaultScope = scopeEffect === 'session_and_host_default';
    const level = session.thinkingLevel?.trim();
    if (!canSwitch && !canSetEffort && !resolved?.modelId && !level) return el('span', {
      class: 'model-readonly-chip', text: session.mode === 'read' ? '模型只读' : '模型不可切换'
    });
    const label = resolved?.label || (canSwitch ? '选择模型' : '模型');
    const providerMark = provider => agentKind(provider) ? agentIcon(provider, 16) : null;
    const detail = hasLevels && available.find(m => m === store.effortModel && offersLevels(m));
    const effortLabel = level ? '思考：' + effortName(level) : '';
    const selectedLevel = pending.effort || (pending.model && !sameModel(pending.model, session.model) ? null : level);
    const selectedLabel = pending.model ? ['下次发送', effortName(selectedLevel)].filter(Boolean).join(' · ') : effortLabel || '当前';
    const effortChip = level === 'off' || level === 'none'
      ? resolved?.current?.efforts?.length > 1 && '思考关闭'
      : level && effortName(level);
    const confirmTarget = store.pendingModelConfirm?.sessionKey === session.key
      ? store.pendingModelConfirm
      : null;

    let popoverBody = null;
    let effortPanel = null;
    if (store.modelPopoverOpen) {
      if (confirmTarget) {
        const targetModel = confirmTarget.model;
        popoverBody = el(
          'div',
          {
            id: 'model-popover',
            class: 'popover-panel model-popover',
            role: 'alertdialog',
            'aria-label': '确认更改 Agent 的默认模型',
            onclick: (e) => e.stopPropagation(),
          },
          el('div', { class: 'popover-label', text: '同时更改默认模型？' }),
          el(
            'div',
            { class: 'popover-warn-banner' },
            alertIcon(13),
            el('span', {
              text: `${targetModel.name || targetModel.model_id}${confirmTarget.effort ? ' · 思考等级 ' + effortName(confirmTarget.effort) : ''}。此次调整也会影响该 Agent 的新会话。`,
            })
          ),
          el(
            'div',
            { class: 'popover-confirm-actions' },
            el('button', {
              id: 'confirm-model-select-btn',
              class: 'btn-primary compact',
              type: 'button',
              text: '切换并设为默认',
              onclick: () => callbacks.onConfirmSelectModel?.(confirmTarget),
            }),
            el('button', {
              id: 'cancel-model-select-btn',
              class: 'btn-ghost compact',
              type: 'button',
              text: '取消',
              onclick: () => callbacks.onCancelSelectModel?.(),
            })
          )
        );
      } else {
        if (detail) {
          const selected = detail === current ? selectedLevel : null;
          const choose = effort => callbacks.onRequestSelectModel?.(session.key, detail, scopeEffect, effort, detail === current);
          effortPanel = el('div', {
            id: 'effort-panel', class: 'model-levels',
            role: 'group', 'aria-label': '思考等级',
            onkeydown: event => {
              if (event.key !== 'ArrowLeft') return;
              event.preventDefault();
              callbacks.onShowEfforts?.(null);
            },
          },
          el('button', {
            id: 'model-back-btn', class: 'popover-option model-back', type: 'button', title: '返回模型列表',
            onclick: () => callbacks.onShowEfforts?.(null),
          }, backIcon(16), el('span', { class: 'popover-option-title', text: detail.name || detail.model_id })),
          el('div', { class: 'popover-label', text: '思考等级' }),
          ...detail.efforts.map(value => el('button', {
            type: 'button', class: 'popover-option effort-option' + (selected === value ? ' is-selected' : ''),
            'data-effort': value, 'aria-pressed': String(selected === value),
            onclick: () => choose(value),
          }, el('span', { class: 'popover-option-title', text: effortName(value) }),
          value === detail.default_effort && el('span', { class: 'model-level-label', text: '默认' }),
          value === selected && checkIcon(15))),
          detail !== current && el('button', {
            id: 'model-only-btn', class: 'popover-option model-only', type: 'button', text: '仅切换模型', onclick: () => choose(),
          }));
        }
        const canLoadMore = Boolean(modelState?.hasMore && modelState.next);
        const showOptions = available.length > 0 || canLoadMore;
        const changesDefault = showOptions && canSwitch && isHostDefaultScope &&
          available.some(model => model !== current && model.available !== false);
        const message = modelState?.loading ? '正在读取模型…'
          : modelState?.error ? '暂时无法读取模型列表。'
          : session.running ? '运行中，暂不可调整'
          : !canSwitch && !canSetEffort ? '当前模型只读'
          : !available.length && canLoadMore ? '当前页没有可选模型，可继续加载。'
          : !models.length ? '暂无可切换的模型'
          : !available.length ? '当前模型不在可用列表中'
          : effortNote;
        popoverBody = el('div', {
          id: 'model-popover', class: 'popover-panel model-popover' + (hasLevels ? ' has-levels' : ''), role: 'group',
          'aria-label': '模型与思考等级', onclick: e => e.stopPropagation(),
        },
        el('div', { class: 'model-picker' },
          el('div', { class: 'popover-label', text: hostLabel(session.host, store.status) + ' · 模型' }),
          changesDefault && el('div', { class: 'popover-warn-banner' },
            alertIcon(13), el('span', { text: '切换后，此 Agent 新建会话也会使用这个模型。' })),
          showOptions && el('div', { class: 'model-option-list' },
            ...available.map(m => {
              const selected = m === current;
              const levels = offersLevels(m);
              const disabled = m.available === false || (!levels && (selected || !canSwitch));
              return el('button', {
                type: 'button', disabled, 'data-model-id': m.model_id, 'aria-pressed': String(selected),
                'data-provider': m.provider_id || m.provider || '',
                'aria-expanded': levels ? String(detail === m) : null,
                'aria-controls': detail === m ? 'effort-panel' : null,
                class: 'popover-option model-option' + (selected ? ' is-selected' : ''),
                onkeydown: event => {
                  if (!levels || event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  callbacks.onShowEfforts?.(m);
                },
                onclick: () => levels ? callbacks.onShowEfforts?.(m)
                  : callbacks.onRequestSelectModel?.(session.key, m, scopeEffect, undefined, selected),
              },
              providerMark(m.provider_id || m.provider),
              el('span', { class: 'model-choice' },
                el('span', { class: 'model-option-main' },
                  el('span', { class: 'popover-option-title', text: m.name || m.model_id, title: m.name || m.model_id }),
                  (m.provider_id || m.provider) && models.some(other => other !== m &&
                    (other.model_id === m.model_id || (m.name && other.name === m.name))) &&
                    el('span', { class: 'model-option-provider', text: m.provider || m.provider_id })),
                m.available === false ? el('span', { class: 'option-disabled-tag', text: '不可用' })
                  : selected ? el('span', { class: 'model-level-label' }, selectedLabel, checkIcon(13))
                  : pending.model && sameModel(m, session.model) && el('span', { class: 'model-level-label', text: '当前' })),
              !disabled && levels && chevronIcon(13));
            }),
            canLoadMore && el('button', {
              id: 'more-models-btn', class: 'popover-option', type: 'button', text: modelState.error ? '重试加载更多' : '加载更多模型',
              onclick: () => callbacks.onMoreModels?.(session.key, modelState.next),
            })),
          modelState?.failures?.length > 0 &&
            el('div', { class: 'trigger-note', text: '部分提供方的模型未能加载' }),
          !available.length && !canSwitch && el('div', { class: 'popover-label', text: [label, effortLabel].filter(Boolean).join(' · ') }),
          message && el('div', { class: 'trigger-note', text: message })), effortPanel);
      }
    }

    return el(
      'div',
      { class: 'model-thinking-group' },
      el(
        'div',
        { class: 'model-capsule-wrap' },
        el(
          'button',
          {
            id: 'model-selector-btn',
            'aria-label': [`模型：${providerHint || label}`, effortLabel].filter(Boolean).join('，'),
            class: `btn-ghost compact model-capsule${store.modelPopoverOpen ? ' is-active' : ''}`,
            type: 'button',
            title: !canSwitch
              ? [label, effortLabel].filter(Boolean).join(' · ')
              : isHostDefaultScope
                ? '切换模型并更改此 Agent 的默认模型'
                : '切换当前会话模型（仅当前会话生效）',
            'aria-expanded': String(Boolean(popoverBody)),
            onclick: (e) => {
              e.stopPropagation();
              callbacks.onToggleModelPopover?.(session.key, canSwitch || canSetEffort || canListSessionModels(session));
            },
          },
          providerMark(resolved?.provider) || modelIcon(15),
          el('span', { class: 'model-chip-text', text: label }),
          effortChip && el('span', { class: 'model-chip-effort', text: effortChip, title: effortLabel }),
          chevronIcon(16, store.modelPopoverOpen ? 'is-open' : '')
        ),
        popoverBody
      )
    );
  }

  function renderOccupancyNotice(session, store) {
    const notice = occupancyNotice(session);
    if (!notice) return null;
    const busy = store.forking?.has(session.key) || store.selectingSession;
    const actions = session.mode === 'read' ? [] : [
      el('button', {
        id: 'occupancy-retry-btn',
        class: 'btn-secondary compact',
        type: 'button',
        text: notice.retryLabel,
        title: '外部任务结束后继续对话，不会发送草稿',
        disabled: busy,
        onclick: (e) => { e.stopPropagation(); callbacks.onRetryOccupied?.(); },
      }),
    ];
    if (notice.canFork) {
      actions.push(el('button', {
        id: 'fork-session-btn',
        class: 'btn-secondary compact',
        type: 'button',
        text: notice.forkLabel,
        title: notice.forkTitle,
        disabled: busy,
        onclick: (e) => { e.stopPropagation(); callbacks.onForkSession?.(); },
      }));
    }
    return el('section', { class: 'occupancy-notice', role: 'status', 'aria-label': notice.label },
      el('div', { class: 'occupancy-notice-head' },
        lockIcon(14),
        el('span', { class: 'occupancy-notice-title', text: notice.title })
      ),
      el('div', { class: 'occupancy-notice-body', text: notice.hint }),
      notice.independence && el('div', { class: 'occupancy-notice-body is-subtle', text: notice.independence }),
      actions.length > 0 && el('div', { class: 'occupancy-notice-actions' }, ...actions)
    );
  }

  function renderNotice(store) {
    return store.notice
      ? el(
          'div',
          { class: `composer-notice is-${store.notice.kind}`, role: 'status' },
          el('span', { class: 'composer-notice-text', text: store.notice.text }),
          noticeButton(store.notice),
          el(
            'button',
            {
              class: 'btn-ghost icon-only tiny',
              type: 'button',
              title: '关闭提示',
              onclick: () => callbacks.onDismissNotice?.(),
            },
            closeIcon(12)
          )
        )
      : null;
  }

  function renderComposer(session, store) {
    const hostOnline = (store.status?.agents ?? store.status?.hosts)?.[session.host]?.connected !== false;
    const isReadOnly = session.mode === 'read';
    const isRunning = Boolean(session.running);
    const isCancelling = store.cancelling.has(session.key);
    const canCancel = isRunning && session.controls?.can_cancel && featureEnabled(session, 'attempt.cancel');

    const selectedIds = store.selectedFiles[session.key] || [];
    const attachedFiles = selectedIds.map(id => store.inbox.find(f => f.resource_id === id)
      ?? { resource_id: id, name: '附件已失效，请移除后重新选择' });
    const uploadingHere = store.uploading && store.uploadKey === session.key;
    const attachments = session.attachmentPolicy;
    const sending = store.sending.has(session.key);
    const pendingReq = Boolean(store.pendingRequests[session.key]);
    const queueBlocked = !isRunning && session.queueRevision && session.queueStatus === 'unknown';

    const caps = session.capabilities || {};
    const hints = ['输入消息', caps.files && '@ 引用文件', caps.commands && '/ 查看命令'].filter(Boolean);

    if (isReadOnly) {
      draftField?.disconnect();
      draftField = null;
      textareaEl = null;
      const label = session.occupancy === 'external_locked' ? '外部占用 · 只读' : '只读会话';
      return el('div', { class: 'composer-shell' },
        el('div', { class: 'composer-box is-readonly' },
          el('div', { class: 'composer-bar' },
            renderPermissionsControl(session, store),
            el('span', { class: 'readonly-strip', role: 'status' }, lockIcon(16), label))));
    }

    const draftValue = composerText(store, session.key);
    const mode = sendMode(session);
    const alternate = isRunning && sendMode(session, true);
    const hasChoice = alternate && alternate !== mode;
    const labelFor = action => action === 'steer' ? '引导插话' : action === 'queue' ? '排到下一轮' : '发送后续消息';
    let queueActions;
    const statusHint = session.occupancy !== 'detached_idle' && occupancyHint(session);
    const hint = statusHint || (store.claimedCommand
      ? `输入 /${store.claimedCommand.id} 的参数（可选），按 Enter 执行…`
      : hints.join('，'));

    const rightActions = [];
    if (canCancel || isCancelling) {
      rightActions.push(
        el(
          'button',
          {
            id: 'cancel-btn',
            class: 'btn-primary composer-circle-btn is-stop',
            type: 'button',
            disabled: !hostOnline || isCancelling,
            title: isCancelling ? '正在停止当前轮…' : '停止当前生成',
            'aria-label': isCancelling ? '停止中' : '停止',
            onclick: () => callbacks.onCancel?.(session),
          },
          stopIcon(22)
        )
      );
    }
    if (isRunning && (mode || alternate) && hostOnline && !isCancelling) {
      const title = labelFor(mode || alternate);
      const disabled = store.selectingSession || uploadingHere || sending || pendingReq;
      queueActions = el('div', { class: 'queue-actions', hidden: !draftValue.trim() },
        mode && hasChoice && el('button', {
          id: 'send-options-btn', class: 'btn-ghost compact icon-only', type: 'button', disabled,
          title: '发送方式', 'aria-label': '发送方式', 'aria-expanded': String(store.sendPopoverOpen),
          onclick: e => { e.stopPropagation(); callbacks.onToggleSendPopover?.(); },
        }, chevronIcon(15, 'is-open')),
        mode && hasChoice && store.sendPopoverOpen && el('div', {
          id: 'send-popover', class: 'popover-panel send-options', 'aria-label': '发送方式', role: 'group',
        }, ...[[title, 'Enter'], [labelFor(alternate), 'Ctrl + Enter']].map(([text, shortcut], index) =>
          el('button', { class: 'popover-option', type: 'button', disabled,
            dataset: { sendMode: index ? alternate : mode },
            onclick: () => callbacks.onSend?.(index === 1) }, text, el('kbd', { text: shortcut })))),
        el('button', {
          id: 'queue-send-btn', class: 'btn-primary composer-circle-btn', type: 'button', disabled,
          title: !mode ? title + ' (Ctrl + Enter)' :
            title + ' (Enter)' + (hasChoice ? ' · ' + labelFor(alternate) + ' (Ctrl + Enter)' : ''),
          'aria-label': title, onclick: e => callbacks.onSend?.(!mode || e.ctrlKey || e.metaKey),
        }, sendIcon(20)));
      rightActions.push(queueActions);
    } else if (!canCancel && !isCancelling) {
      const sendTitle = store.claimedCommand ? '执行命令'
        : session.occupancy === 'external_locked' ? occupancyLabels.external_locked
        : queueBlocked ? '排队消息暂不可用' : pendingReq ? '正在发送…'
        : '发送 (Enter)';
      rightActions.push(
        el(
          'button',
          {
            id: 'send-btn',
            class: 'btn-primary composer-circle-btn',
            type: 'button',
            disabled: !hostOnline || !mode || session.occupancy === 'external_locked' ||
              uploadingHere || store.selectingSession || sending || pendingReq || queueBlocked,
            title: sendTitle,
            'aria-label': store.claimedCommand ? '执行命令' : '发送',
            onclick: () => callbacks.onSend?.(),
          },
          sendIcon(20)
        )
      );
    }

    const bottomBar = el(
      'div',
      { class: 'composer-bar', onkeydown: navigatePicker },
      el(
        'div',
        { class: 'composer-bar-left' },
        attachments && el(
          'button',
          {
            id: 'attach-btn',
            dataset: { running: String(isRunning) },
            'aria-label': uploadingHere ? '正在添加附件' : '添加附件',
            'aria-busy': String(uploadingHere),
            class: 'btn-ghost icon-only compact',
            type: 'button',
            disabled: store.selectingSession || store.uploading || isRunning ||
              (!attachments.files && session.imageInputDisabled),
            title: isRunning ? '当前轮次结束后可添加附件'
              : session.imageInputDisabled ? (attachments?.files ? '添加普通文件，当前模型未启用图片输入' : IMAGE_INPUT_DISABLED)
              : store.uploading ? '文件送达中…'
              : attachments.files ? '添加本地文件附件' : '添加 PNG、JPEG、GIF 或 WebP 图片',
            onclick: () => callbacks.onPickFiles?.(),
          },
          uploadingHere ? refreshIcon(19) : attachmentIcon(19)
        ),
        renderPermissionsControl(session, store),
        modeControl(session, callbacks.onOpenModes),
        el('span', { class: 'composer-space', 'aria-hidden': 'true' }),
        renderModelControl(session, store)
      ),
      el('div', { class: 'composer-bar-right' }, ...rightActions)
    );

    draftField ??= createComposerField(callbacks);
    textareaEl = draftField.input;
    draftField.update({
      value: draftValue, hint, disabled: Boolean(store.selectingSession),
      session, mediaView, attachedFiles, command: store.claimedCommand, bottomBar, queueActions,
    });
    return draftField.shell;
  }

  function ensureStageMounted() {
    if (stageMounted) return;
    header = createConversationHeader(callbacks);
    dockStatus = el('div', { class: 'dock-status' });
    composerHostEl = el('div', { class: 'composer-host' });
    dockCardsHostEl = el('div', { class: 'composer-dock-cards' }, dockStatus);
    interactions = createInteractionView(callbacks, (expanded, edit) => {
      setDockMode(expanded);
      if (edit) textareaEl?.focus({ preventScroll: true });
    });

    transcript = createTimelineView(callbacks, mediaView, readingPositions);
    conversationTabs = createConversationTabs(transcript.element, callbacks.onMainTab);
    const dock = el('div', { class: 'composer-dock' },
      el('div', { class: 'composer-column' }, dockCardsHostEl, interactions.element, composerHostEl)
    );
    const stage = el(
      'div',
      { class: 'chat-stage' },
      el('div', { class: 'chat-header-host' }, header.element, conversationTabs.bar),
      conversationTabs.body,
      dock
    );
    rootEl.replaceChildren(stage);
    stageMounted = true;
  }

  function setDockMode(expanded) {
    composerHostEl.hidden = expanded;
    dockCardsHostEl.hidden = expanded || !dockStatus.childElementCount;
  }

  // Catalog-only updates can add or remove a namesake while the composer has focus.
  function refreshSessionHint(store) {
    if (!header || lastRenderedSessionKey !== store.activeKey) return;
    header.update(store.sessions.get(store.activeKey), store);
    if (store.mainTab !== 'chat') conversationTabs.render(store, transcript.gapCount);
  }

  // Leave the previous transcript and its scroll anchor alone while opening
  // a session. The heading shows progress and the old editor is noninteractive.
  function beginSelection(store) {
    if (!stageMounted || !store.activeKey || lastRenderedSessionKey !== store.activeKey) return render(store);
    composerHostEl.closest('.composer-dock').inert = true;
    if (textareaEl) textareaEl.disabled = true;
    refreshSessionHint(store);
  }

  // The optional lookup can finish after the reader has started typing.
  // A new provider label should not refresh a transcript or its pending forms.
  function refreshModel(store) {
    const session = store.sessions.get(store.activeKey);
    if (!session || !stageMounted || session.key !== lastRenderedSessionKey) return;
    if (store.modelPopoverOpen) return render(store);
    const control = composerHostEl.querySelector('.model-thinking-group, .model-readonly-chip');
    if (!control) return;
    const next = renderModelControl(session, store);
    if (control.isEqualNode(next)) return;
    const focused = control.contains(document.activeElement);
    control.replaceWith(next);
    if (focused) next.querySelector('button')?.focus({ preventScroll: true });
  }

  function renderLive(store) {
    const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
    if (!session || !stageMounted || lastRenderedSessionKey !== session.key) {
      render(store);
      return;
    }

    const gapCount = transcript.update(session, store, true);
    if (store.mainTab === 'session') conversationTabs.render(store, gapCount);
  }

  function render(store) {
    const session = store.activeKey ? store.sessions.get(store.activeKey) : null;
    if (!session || !store.bindingReady || store.settingsOpen || lastRenderedSessionKey !== session.key) mediaView.close();
    if (!session) {
      composerObserver?.disconnect();
      draftField?.disconnect();
      draftField = null;
      transcript?.disconnect();
      transcript = null;
      stageMounted = false;
      lastRenderedSessionKey = null;
      header?.disconnect();
      header = null;
      conversationTabs = null;
      dockCardsHostEl = dockStatus = interactions = null;
      composerHostEl = null;
      textareaEl = null;
      renderEmptyStage(store);
      return;
    }

    if (launcher) {
      launcher.root.querySelector(':popover-open')?.hidePopover();
      launcher = null;
    }
    const switchingSession = lastRenderedSessionKey !== session.key;
    lastRenderedSessionKey = session.key;

    if (switchingSession) {
      draftField?.disconnect();
      draftField = null;
    }
    ensureStageMounted();
    // Retain navigation if the gateway disconnects. A stale binding must not
    // accept edits, invoke tools or acknowledge a pending request.
    const offline = !store.bindingReady;
    conversationTabs.body.toggleAttribute('inert', offline);
    composerHostEl.closest('.composer-dock').toggleAttribute('inert', offline || store.selectingSession);

    const gapCount = transcript.update(session, store);
    header.update(session, store);
    conversationTabs.render(store, gapCount);

    if (store.mainTab !== 'chat' || store.settingsOpen) transcript.dismiss();
    const pendingButton = interactions.update(session, store, {
      editing: !switchingSession && (composerHostEl.contains(document.activeElement) ||
        store.modelPopoverOpen || store.permissionsPopoverOpen || store.sendPopoverOpen || store.trigger?.open ||
        store.uploadKey === session.key),
      hasDraft: Boolean(store.drafts[session.key] || store.selectedFiles[session.key]?.length),
    });
    const release = canReleaseSession(session);
    const deferred = nextTurnSettings(session);
    const cancelChanges = release && (session.notice === '待下次发送生效' ||
      deferred.model || deferred.effort || deferred.presetId || deferred.modeId);
    const notice = settingsNotice(session, store);
    const ownershipNode = el('div', { class: 'session-ownership' },
      notice && el('span', { role: 'status', text: notice }),
      cancelChanges && el('span', { text: '交回后将取消下次发送的设置' }),
      release && el('button', { class: 'btn-secondary', type: 'button', text: '交回原应用',
        title: '交回后可在原应用中继续对话', disabled: callbacks.sessionControls?.pending(session.key, 'release'),
        onclick: () => callbacks.onControl?.(session.key, 'release', session) }),
      pendingButton);
    dockStatus.replaceChildren(...[
      renderNotice(store),
      renderOccupancyNotice(session, store),
      (ownershipNode.textContent || ownershipNode.querySelector('button, select')) && ownershipNode,
      renderQueueBar(session),
      renderQueueConfirmCard(session, store),
    ].filter(Boolean));
    setDockMode(interactions.expanded);

    const focused = document.activeElement;
    const focus = !switchingSession && focused?.tagName === 'BUTTON' &&
      composerHostEl.contains(focused) && focused.closest('.composer-bar') && focused;
    const priorMenu = !switchingSession && composerHostEl.querySelector('.composer-bar .popover-panel');
    if (priorMenu && !store.modelPopoverOpen && !store.permissionsPopoverOpen && !store.sendPopoverOpen) {
      retirePanel(priorMenu, document.body);
    }
    composerObserver?.disconnect();
    // The scope confirmation replaces both panels temporarily. Keep the two
    // scroll positions separate and discard them on close or session change.
    const previous = priorMenu?.id === 'model-popover' ? priorMenu : null;
    const menuScroll = !previous && priorMenu ? priorMenu.scrollTop : 0;
    const preserve = store.modelPopoverOpen && !switchingSession;
    modelScroll = preserve ? previous?.querySelector('.model-picker')?.scrollTop ?? modelScroll : 0;
    effortScroll = preserve && store.effortModel === effortOwner
      ? previous?.querySelector('.model-levels')?.scrollTop ?? effortScroll : 0;
    effortOwner = store.effortModel;
    const hadLevels = previous?.querySelector('.model-levels') || previous?.role === 'alertdialog';
    const composer = renderComposer(session, store);
    // Replacing the composer is not a new entrance for an already visible menu.
    if (composerHostEl.firstElementChild !== composer) composerHostEl.replaceChildren(composer);

    if (textareaEl) {
      renderTrigger(store);
      const menu = composerHostEl.querySelector('.composer-bar .popover-panel');
      if (menu) {
        if (menu.id === priorMenu?.id) {
          menu.classList.add('is-retained');
          if (hadLevels) menu.querySelector('.model-levels')?.classList.add('is-retained');
          if (menuScroll) menu.scrollTop = menuScroll;
        }
        placePicker();
        composerObserver ??= new ResizeObserver(placePicker);
        composerObserver.observe(menu);
        composerObserver.observe(menu.previousElementSibling);
        composerObserver.observe(rootEl);
      }
      const picker = menu?.querySelector('.model-picker');
      const levels = menu?.querySelector('.model-levels');
      if (picker) picker.scrollTop = modelScroll;
      if (levels) levels.scrollTop = effortScroll;
      restoreToolbarFocus(focus, composerHostEl, menu);
    }

    transcript.afterLayout(switchingSession);
  }

  function focusComposer() {
    interactions?.showDraft(true);
    textareaEl?.focus();
  }

  function getTextarea() {
    return textareaEl;
  }

  function locateMessage(cursor, ordinal) {
    return transcript?.locateMessage(cursor, ordinal);
  }

  function locateEvent(target) {
    return transcript?.locateEvent(target) ?? false;
  }

  function backFromLauncher() {
    return Boolean(launcher && !launcher.root.closest('[inert], [hidden]') && launcher.goBack());
  }

  return { render, renderLive, renderTrigger, beginSelection, refreshSessionHint, refreshModel, focusComposer,
    focusInteraction: () => interactions?.showRequest(true), collapseInteraction: () => interactions?.showDraft(),
    getTextarea, scrollToBottom, locateMessage, locateEvent, backFromLauncher };
}
