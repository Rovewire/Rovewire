import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const admissionMs = 5000;
// The Gateway admits one reader per bound view, including checkpoint writes.
const historyOps = new Set(['history.page', 'sync.pull', 'sync.snapshot', 'sync.ack']);
const titleChanges = new Set(['session.create', 'session.bind', 'session.fork_latest', 'session.rename', 'session.resume']);
const backpressure = () => Object.assign(Error('Gateway busy'), {code:'backpressure'});
const stopping = () => Object.assign(Error('Service stopping'), {code:'gateway_unavailable'});
const abandoned = () => Object.assign(Error('Client disconnected'), {code:'aborted'});

export function createGatewayScheduler(dispatch, now = () => performance.now()) {
  const clients = new AsyncLocalStorage();
  const ordinary = new Set(), cancels = new Set(), catalogs = new Map();
  const reading = new Set();
  let active = 0, activePolls = 0, waiting = 0, closed = false;

  const hasSlot = queue => active < (queue === cancels ? 8 : 7);
  // Leave one ordinary slot for foreground work across all watched sessions.
  const canStart = (poll, binding) => (!poll || activePolls < 6) && !reading.has(binding);

  function forget(job) {
    if (job.key && catalogs.get(job.key) === job) catalogs.delete(job.key);
  }

  // Only execution owns a link slot. Neither a queue timer nor a disconnected
  // client can release it while the Gateway is still processing a request.
  async function execute(job) {
    active++;
    if (job.poll) activePolls++;
    if (job.binding) reading.add(job.binding);
    try {
      const data = await job.task();
      if (titleChanges.has(job.op)) {
        const receipt = data?.receipt ?? data?.result?.receipt;
        if (receipt?.state !== 'failed' && receipt?.state !== 'expired') catalogs.clear();
      }
      return data;
    } finally {
      active--;
      if (job.poll) activePolls--;
      if (job.binding) reading.delete(job.binding);
      forget(job);
      // Check Pause first. Skip blocked polls and views in place to preserve their order.
      for (const queue of [cancels, ordinary]) {
        for (const next of queue) {
          if (closed || !hasSlot(queue)) break;
          // An I/O completion can run before a due timer.
          if (now() >= next.deadline) finishWaiting(next, backpressure());
          else if (canStart(next.poll, next.binding)) finishWaiting(next);
        }
      }
    }
  }

  function finishWaiting(job, error) {
    if (!job.queue.delete(job)) return;
    waiting -= job.waiters.size;
    clearTimeout(job.timer);
    for (const waiter of job.waiters) waiter.signal?.removeEventListener('abort', waiter.abort);
    if (error) forget(job);
    else job.flight = execute(job);
    for (const waiter of job.waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve(job.flight);
    }
    job.waiters.clear();
  }

  function run(op, task, body, {key, signal = clients.getStore(), target} = {}) {
    const binding = historyOps.has(op) ? target?.binding_id : undefined;
    const waitMs = op === 'state.wait' ? body?.timeout_ms : op === 'live.pull' ? body?.wait_ms : 0;
    const poll = Number.isInteger(waitMs) && waitMs > 0;
    if (closed) return Promise.reject(stopping());
    if (signal?.aborted) return Promise.reject(abandoned());
    const queue = op === 'attempt.cancel' ? cancels : ordinary;
    let job = key && catalogs.get(key);
    if (job?.flight) return job.flight;
    if (job && now() >= job.deadline) {
      finishWaiting(job, backpressure());
      job = undefined;
    }
    if (!job && hasSlot(queue) && canStart(poll, binding)) {
      job = {op, task, key, poll, binding};
      if (key) catalogs.set(key, job);
      job.flight = execute(job);
      return job.flight;
    }
    // Count individual waiting clients, even when sharing one catalog read.
    // Reserve one of the 64 positions for Pause until a cancel is queued.
    if (waiting >= (queue === cancels || cancels.size ? 64 : 63))
      return Promise.reject(backpressure());
    if (!job) {
      job = {op, task, key, poll, binding, queue, waiters:new Set(), deadline:now() + admissionMs};
      if (key) catalogs.set(key, job);
      job.timer = setTimeout(() => finishWaiting(job, backpressure()), admissionMs);
      queue.add(job);
    }
    // Tabs may share a queued catalog read. Remove only the departing tab.
    const waiter = Promise.withResolvers();
    waiter.signal = signal;
    waiter.abort = () => {
      if (!job.waiters.delete(waiter)) return;
      waiting--;
      const error = abandoned();
      waiter.reject(error);
      if (!job.waiters.size) finishWaiting(job, error);
    };
    job.waiters.add(waiter);
    waiting++;
    signal?.addEventListener('abort', waiter.abort, {once:true});
    return waiter.promise;
  }

  function call(op, target, body = {}, request_id = randomUUID(), if_match, signal) {
    const key = op === 'catalog.list' ? JSON.stringify([target, body, if_match]) : undefined;
    return run(op, () => dispatch(op, target, body, request_id, if_match), body, {key, signal, target});
  }

  function close() {
    closed = true;
    for (const queue of [cancels, ordinary]) {
      for (const job of queue) finishWaiting(job, stopping());
    }
    catalogs.clear();
  }

  function forClient(res, handle) {
    const controller = new AbortController();
    if (res.destroyed) controller.abort();
    else res.once('close', () => { if (!res.writableFinished) controller.abort(); });
    return clients.run(controller.signal, handle);
  }

  // Shared reads still use normal admission. Only their initiating HTTP
  // request's cancellation signal is out of scope, including across awaits.
  function runShared(handle) {
    return clients.run(undefined, handle);
  }

  function withSignal(signal, handle) {
    return clients.run(signal, handle);
  }
  return {call, run, close, forClient, runShared, withSignal, get busy() { return !!(active || waiting); }};
}
