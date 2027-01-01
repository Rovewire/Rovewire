import { randomUUID } from 'node:crypto';
import { lanError } from './lan-trust.mjs';
import { historyProgress } from './history-window.mjs';

const readOnly = new Set(['catalog','snapshot','history','candidates','workspace','exchange','lookup',
  'subscribe','upload','models','modes','permissions','reasoning','changes']);
const safeCode = code => typeof code === 'string' && /^[a-z0-9_-]{1,60}$/i.test(code) ? code : 'failed';
const isRequest = id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id);
const maxRequests = 24;

// Do not forward host exception messages, which can include environment values
// or absolute paths. Preserve only the fields used for receipt reconciliation.
function failure(error) {
  const code = safeCode(error?.code);
  const result = {code};
  const progress = historyProgress(error);
  if (progress) result.historyProgress = progress;
  if (['none','unknown','admitted','applied'].includes(error?.effect)) result.effect = error.effect;
  if (code === 'outcome_unknown' && error.stage === 'refresh') {
    result.stage = 'refresh';
    result.refreshCode = safeCode(error.cause?.code);
    result.confirmed = error.confirmed;
  }
  return result;
}

export class LanChannel {
  #pending = new Map();
  #running = new Map();

  constructor({pairing,handle,notify}) {
    Object.assign(this,{pairing,handle,notify});
  }

  async request(op, payload) {
    if (this.pairing.peer?.role !== 'controller') throw lanError('grant_denied');
    if (!this.pairing.connected) throw lanError('disconnected');
    if (this.#pending.size >= maxRequests) throw lanError('backpressure');
    const id = randomUUID();
    const {resolve,reject,promise} = Promise.withResolvers();
    const mutation = !readOnly.has(op) || payload.body?.action === 'select';
    const fail = code => reject(mutation
      ? Object.assign(lanError('outcome_unknown'), {effect:'unknown',requestId:payload.body?.requestId})
      : lanError(code));
    const timer = setTimeout(() => fail('timeout'), op === 'workspace' ? 15_000 : 125_000).unref();
    this.#pending.set(id,{resolve,reject,fail});
    try {
      this.pairing.send({t:'request',id,op,payload});
      return await promise;
    } finally {
      clearTimeout(timer);
      this.#pending.delete(id);
    }
  }

  receive(frame) {
    const {t,id,op,payload} = frame;
    if (t !== 'request' && this.pairing.peer?.role === 'controller') {
      if (t === 'inventory' || t === 'changed' || t === 'catalog.changed') return this.notify(frame);
      if (t !== 'reply' || !isRequest(id)) throw lanError('invalid_request');
      const waiter = this.#pending.get(id);
      if (!waiter) return;
      if (!frame.error) return waiter.resolve(frame.result);
      const error = failure(frame.error);
      if (error.stage) {
        error.cause = lanError(safeCode(frame.error.refreshCode));
        const progress = historyProgress({code:error.cause.code, historyProgress:frame.error.historyProgress});
        if (progress) error.cause.historyProgress = progress;
      }
      return waiter.reject(Object.assign(lanError(error.code),error));
    }
    if (t !== 'request' || !isRequest(id) || typeof op !== 'string' || !payload ||
        typeof payload !== 'object' || Array.isArray(payload) || this.#running.has(id)) throw lanError('invalid_request');
    if (this.#running.size >= maxRequests) {
      this.pairing.send({t:'reply',id,error:{code:'backpressure'}});
      return;
    }
    const guard = new AbortController();
    this.#running.set(id,guard);
    void this.#respond(id,op,payload,guard);
  }

  async #respond(id,op,payload,guard) {
    try {
      const result = await this.handle(op,payload,guard.signal);
      if (!guard.signal.aborted) this.pairing.send({t:'reply',id,result});
    } catch (error) {
      if (!guard.signal.aborted) {
        try { this.pairing.send({t:'reply',id,error:failure(error)}); }
        catch { /* The channel has closed. Never replay writes on another link. */ }
      }
    } finally {
      if (this.#running.get(id) === guard) this.#running.delete(id);
    }
  }

  reset(code = 'disconnected') {
    for (const waiter of this.#pending.values()) waiter.fail(code);
    this.#pending.clear();
    for (const job of this.#running.values()) job.abort();
    this.#running.clear();
  }
}
