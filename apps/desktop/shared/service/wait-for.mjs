import { setTimeout as delay } from 'node:timers/promises';

// Poll a real readiness condition on legacy host and development control sockets.
export async function waitFor(check, timeout) {
  const deadline = Date.now() + timeout;
  let interval = 40;
  do {
    if (await check()) return true;
    await delay(interval);
    interval = Math.min(interval * 2, 600);
  } while (Date.now() < deadline);
  return false;
}
