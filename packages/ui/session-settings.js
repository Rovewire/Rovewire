import { retainsAccess, sameScope } from './session-refresh.js';
import { featureEnabled } from './session-stream.js';
import { gatewayReady, modelPickerState, nextTurnSettings, sameModel } from './state.js';

const identity = ['key', 'host', 'hostRef', 'workspaceId', 'sessionId', 'bindingId', 'nativeHandle', 'mode'];
const sameTarget = (a, b) => Boolean(a && b && identity.every(k => a[k] === b[k]));
const stable = (a, b) => sameTarget(a, b) && sameScope(a, b) && a.head === b.head && a.scopeEffect === b.scopeEffect;
const operation = (session, name) => session.capabilities?.operations?.[name];
const level = session => session.thinkingLevel ?? session.model?.thinking_level ?? session.model?.reasoning_effort;
const path = (status, session) => status?.connections?.directories?.find(row => row.id === session.workspaceId)?.path;
const validId = value => typeof value === 'string' && value.trim().length > 0;
const labels = { model: '模型', reasoning: '思考等级', permission: '权限' };
const legacyIntent = session => session.notice === '待下次发送生效' && !session.pendingSettings;

// Older services apply the first advertised scope. Never present a global
// write as a change limited to the current session.
export function hasSessionPermissionScope(session) {
  const scopes = operation(session, 'permission.select')?.scopes;
  return scopes == null || scopes[0] === 'session';
}

function sameChoice(a, b) {
  return stable(a, b) && a.model?.revision === b.model?.revision && level(a) === level(b) &&
    a.model?.model_id === b.model?.model_id &&
    (a.model?.provider_id || a.model?.provider) === (b.model?.provider_id || b.model?.provider) &&
    JSON.stringify(nextTurnSettings(a)) === JSON.stringify(nextTurnSettings(b));
}

function acknowledged(response, id, scope) {
  const receipt = response?.result?.receipt;
  return response?.status === 'ok' && response.requestId === id && receipt?.receipt_id === id &&
    (!response.result.scope_effect || !scope || response.result.scope_effect === scope) &&
    ((receipt.state === 'accepted' && receipt.effect === 'admitted') ||
     (receipt.state === 'completed' && receipt.effect === 'applied'));
}

// A generic next-turn notice on older services does not identify the model.
// A specific pending choice takes precedence over the previous effective value.
function observed(session, field, target) {
  const pending = nextTurnSettings(session);
  if (field === 'permission') return (pending.presetId ?? session.permissions?.current) === target.id;
  if (!sameModel(pending.model ?? session.model, target.model)) return false;
  if (legacyIntent(session)) return false;
  if (field === 'model') return true;
  if (pending.effort) return pending.effort === target.effort;
  return sameModel(session.model, target.model) && level(session) === target.effort;
}

function problem(field, error) {
  const name = labels[field];
  switch (error?.code) {
    case 'grant_denied': case 'permission_denied': case 'revoked': return '此会话不允许更改' + name + '。';
    case 'failed': case 'expired': case 'invalid_request': return '未能更改' + name + '。';
    case 'unsupported_capability': case 'unsupported_semantics': return '当前会话不支持调整' + name + '。';
    case 'model_unavailable': return '此模型暂不可用，请选择其他模型。';
    case 'session_busy': return '本轮结束后才能调整' + name + '。';
    case 'stale_revision': case 'stale_binding': return '会话已变化，请重新选择。';
    default: return error?.effect === 'none' ? '未能更改' + name + '。' : null;
  }
}

export function createSessionSettings({ store, transport, install, render, notify, closeMenus }) {
  let active, ownNotice;
  const sessionOf = key => store.sessions.get(key);

  function ready(session) {
    const status = store.status;
    return session?.mode === 'continue' && !session.running && store.activeKey === session.key &&
      store.bindingReady && store.sseConnected && !store.selectingSession && transport.sessionReady !== false &&
      status?.instance && status.ready !== false && (!status.gateway?.state || gatewayReady(status)) &&
      retainsAccess(session, status) && (status.agents ?? status.hosts)?.[session.host]?.connected !== false;
  }

  function current(job) {
    const session = sessionOf(job.key);
    return active === job && store.selectionGen === job.selection && store.status?.instance === job.instance &&
      sameTarget(job.session, session) && ready(session) && path(store.status, session) === job.path;
  }

  function retire(key) {
    // Installing a new permission scope synchronously retires the old caches.
    if (!active || (key != null && (key !== active.key || active.installing))) return;
    active.controller?.abort();
    active = null;
  }

  function apply(job, snapshot, base) {
    const latest = sessionOf(job.key);
    // Some hosts record the setting itself in history. A newer head can
    // document a completed change, but cannot authorize a second write.
    if (!current(job) || !sameTarget(latest, snapshot) || !retainsAccess(snapshot, store.status) ||
        !stable(base, latest) || !Number.isSafeInteger(snapshot.generation) ||
        snapshot.generation <= latest.generation ||
        snapshot.running !== false || (latest.controls && !snapshot.controls) ||
        (latest.model && !snapshot.model) || (latest.permissions?.current && !snapshot.permissions?.current) ||
        (latest.head != null && snapshot.head == null) || (latest.viewId && !snapshot.viewId) ||
        (latest.epoch && !snapshot.epoch) || (snapshot.cut != null && !/^\d+$/.test(snapshot.cut))) return;
    job.installing = true;
    try {
      install(snapshot);
      if (snapshot.permissions && sessionOf(job.key) === snapshot && job.field === 'permission') {
        store.permissionsCatalog.set(job.key, { loaded: true, loading: false, data: snapshot.permissions, error: '' });
      }
    } finally { job.installing = false; }
  }

  async function read(job) {
    const base = sessionOf(job.key);
    const controller = job.controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const result = await transport.getSnapshot(job.key, controller.signal);
      if (!controller.signal.aborted) apply(job, result?.session, base);
    } catch {
      // A failed read cannot prove the write failed. Leave the selection intact.
    } finally { clearTimeout(timer); }
  }

  // Each user choice writes each field at most once. A newer stream update
  // may already have settled it by the time the HTTP response arrives.
  async function change(job, field, target, scope, send) {
    job.field = field;
    const base = sessionOf(job.key);
    const id = crypto.randomUUID();
    let response, error;
    try { response = await send(id); } catch (cause) { error = cause; }
    if (!current(job)) return false;
    const receipt = response?.result?.receipt;
    const rejected = response?.requestId === id && receipt?.receipt_id === id && receipt.effect === 'none';
    const failed = problem(field, rejected ? receipt : error);
    const confirmed = () => sessionOf(job.key) !== base && observed(sessionOf(job.key), field, target);
    if (!failed && !confirmed() && acknowledged(response, id, scope)) apply(job, response.snapshot, base);
    if (!current(job)) return false;
    if (!failed && !confirmed() && stable(base, sessionOf(job.key))) await read(job);
    if (!current(job)) return false;
    if (!failed && confirmed()) return true;
    const skipped = field === 'model' && target.effort ? '思考等级未更改。' : '';
    const pending = legacyIntent(sessionOf(job.key)) && response?.result?.receipt?.state === 'accepted' &&
      acknowledged(response, id, scope);
    const text = failed || (pending ? '' : '暂时无法确认' + labels[field] + '是否已更改。');
    if (store.notice === job.notice && (text || skipped)) {
      notify(failed ? 'error' : 'warn', text + skipped);
      ownNotice = store.notice;
    }
    return false;
  }

  async function run(session, perform) {
    if (active && current(active)) return;
    retire();
    if (ownNotice && store.notice === ownNotice) notify(null, '');
    ownNotice = null;
    const job = active = { session, key: session.key, selection: store.selectionGen, instance: store.status.instance,
      path: path(store.status, session), notice: store.notice };
    closeMenus();
    try {
      await perform(job);
    } finally {
      if (active === job) {
        const visible = current(job);
        retire();
        if (visible) render();
      }
    }
  }

  async function confirmSelectModel(choice) {
    const { sessionKey: key, model, scopeEffect, effort, current: selected, expected } = choice;
    const session = sessionOf(key);
    if (!ready(session)) return;
    const catalog = store.modelCatalog.get(key);
    const picker = modelPickerState(session, Array.isArray(catalog?.models) ? catalog.models : []);
    const effortScopes = operation(session, 'reasoning.select')?.scopes;
    const reasoningScope = effortScopes?.[0];
    const scopes = operation(session, 'model.select')?.scopes;
    const global = (!selected && scopeEffect === 'session_and_host_default') ||
      (effort && reasoningScope === 'session_and_host_default');
    if ((global || store.pendingModelConfirm) && store.pendingModelConfirm !== choice) return;
    const provider = model?.provider_id || model?.provider;
    if (!sameChoice(expected, session) ||
        session.scopeEffect !== scopeEffect || !validId(model?.model_id) || !validId(provider) || catalog?.loading ||
        !picker.available.includes(model) || model.available === false || model.selectable === false ||
        selected !== (picker.current === model) ||
        (!selected && (!picker.canSwitch || (scopes && !scopes.includes(scopeEffect)))) ||
        (effort && (!validId(effort) || effortScopes?.length === 0 || !picker.offersLevels(model) || !model.efforts.includes(effort)))) {
      return notify('warn', '可用模型或思考等级已变化，请重新选择。');
    }
    const target = { model: { provider, model_id: model.model_id }, effort };
    return run(session, async job => {
      if (!selected && !await change(job, 'model', target, scopeEffect, requestId =>
        transport.selectModel(key, { model: target.model, scope: scopeEffect, requestId, confirm: true }))) return;
      if (!effort || !current(job)) return;
      const latest = sessionOf(key);
      const options = store.modelCatalog.get(key);
      const picker = modelPickerState(latest, options?.models);
      if (!stable(session, latest) || options?.loading || picker.current !== model || !sameModel(model, target.model) ||
          operation(latest, 'reasoning.select')?.scopes?.[0] !== reasoningScope || model.selectable === false ||
          !picker.offersLevels(model) || !model.efforts.includes(effort)) {
        if (store.notice === job.notice) notify('warn', '思考等级未更改。');
        return;
      }
      if (observed(latest, 'reasoning', target)) return;
      await change(job, 'reasoning', target, reasoningScope, requestId =>
        transport.control(key, 'reasoning', { action: 'select', model: target.model,
          scope: reasoningScope, confirm: true, effort, requestId }));
    });
  }

  async function handleSelectPermission(key, item) {
    const session = sessionOf(key);
    if (!ready(session)) return;
    const catalog = store.permissionsCatalog.get(key);
    const policy = catalog?.data ?? session.permissions;
    const op = operation(session, 'permission.select');
    const pending = nextTurnSettings(session).presetId;
    if (!hasSessionPermissionScope(session))
      return notify('warn', '当前无法单独更改此会话的权限。');
    if (!validId(item?.id) || catalog?.loading || catalog?.error || !Array.isArray(policy?.items) || !policy.items.includes(item) ||
        item.selectable !== true || policy.live !== true || session.permissions?.live === false ||
        op?.enabled === false ||
        operation(session, 'permission.list')?.enabled === false ||
        (!session.permissions && !featureEnabled(session, 'permission.list')) ||
        (session.permissions?.current != null && policy.current !== session.permissions.current)) {
      return notify('warn', '可用权限已变化，请重新选择。');
    }
    if (item.id === (pending ?? policy.current)) return;
    const target = { id: item.id };
    return run(session, job => change(job, 'permission', target, 'session', requestId =>
      transport.selectPermission(key, { id: target.id, scope: 'session', requestId, confirm: true })));
  }

  return { confirmSelectModel, handleSelectPermission, retire };
}
