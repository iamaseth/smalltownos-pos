import assert from 'node:assert/strict';

// Sentry BACKSTREET-POS-B / -N / -M: order loading retries a server restart (GET only),
// and fill-in reminders stay out of Sentry while real failures are still reported.
function load<T>(rel: string): T {
  const path = require('node:path') as typeof import('node:path');
  const moduleApi = require('node:module') as { _resolveFilename: (...args: any[]) => string };
  const original = moduleApi._resolveFilename;
  moduleApi._resolveFilename = function (request: string, parent: any, isMain: boolean, options?: any) {
    const r = request.startsWith('@/') ? path.resolve(__dirname, '../frontend/src', request.slice(2)) : request;
    return original.call(this, r, parent, isMain, options);
  };
  try { return require(rel); } finally { moduleApi._resolveFilename = original; }
}

let checks = 0;
const ok = (cond: boolean, msg: string) => { assert.ok(cond, msg); checks += 1; };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

async function run(): Promise<void> {
  const { getOrderWithRetry, ORDER_LOAD_RETRY_WAITS_MS } = load<typeof import('../frontend/src/lib/order-load')>('../frontend/src/lib/order-load');
  const { isInputReminder } = load<typeof import('../frontend/src/lib/sentry')>('../frontend/src/lib/sentry');
  const fast = [1, 1, 1];

  ok(JSON.stringify(ORDER_LOAD_RETRY_WAITS_MS) === '[1000,2000,4000]', 'waits are about 1s, 2s, 4s');

  // 502 twice, then the order: staff see nothing.
  let calls: string[] = [];
  let res = await getOrderWithRetry(7, { waitsMs: fast, get: async (url) => { calls.push(url); if (calls.length < 3) throw httpError(502); return { data: { order: { id: 7 } } } as any; } });
  ok(res.data.order.id === 7 && calls.length === 3 && calls.every((u) => u === '/orders/7'), '502, 502, then success: 3 GETs of /orders/7');

  for (const status of [503, 504]) {
    calls = [];
    res = await getOrderWithRetry(8, { waitsMs: fast, get: async (url) => { calls.push(url); if (calls.length === 1) throw httpError(status); return { data: { order: { id: 8 } } } as any; } });
    ok(calls.length === 2, `${status} is retried`);
  }

  // Always 502: 1 + 3 tries, then the error.
  calls = [];
  await assert.rejects(getOrderWithRetry(9, { waitsMs: fast, get: async (url) => { calls.push(url); throw httpError(502); } }), /HTTP 502/);
  ok(calls.length === 4, 'gives up after 3 retries (4 tries in all) and shows the error');

  // Other errors fail at once.
  for (const status of [404, 403, 500, 400]) {
    calls = [];
    await assert.rejects(getOrderWithRetry(9, { waitsMs: fast, get: async (url) => { calls.push(url); throw httpError(status); } }));
    ok(calls.length === 1, `${status} is not retried`);
  }
  calls = [];
  await assert.rejects(getOrderWithRetry(9, { waitsMs: fast, get: async (url) => { calls.push(url); throw new Error('Network Error'); } }));
  ok(calls.length === 1, 'no answer at all is not retried');

  // Aborted while waiting: stops, no more GETs.
  const controller = new AbortController();
  calls = [];
  const pending = getOrderWithRetry(10, { signal: controller.signal, waitsMs: [200, 200, 200], get: async (url) => { calls.push(url); throw httpError(502); } });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, (e: any) => e.name === 'AbortError');
  ok(calls.length === 1, 'closing the window during the wait stops the retries');

  // Aborted request itself: no retry.
  calls = [];
  await assert.rejects(getOrderWithRetry(10, { waitsMs: fast, get: async (url) => { calls.push(url); throw Object.assign(new Error('canceled'), { name: 'CanceledError' }); } }));
  ok(calls.length === 1, 'a cancelled request is not retried');

  // Only GET: the helper never sends anything else.
  const src = require('node:fs').readFileSync(require('node:path').resolve(__dirname, '../frontend/src/lib/order-load.ts'), 'utf8');
  ok(!/api\.(post|put|patch|delete)\(/.test(src), 'helper only ever calls api.get');

  // Sentry noise.
  ok(isInputReminder('Choose a reason'), '"Choose a reason" stays out of Sentry');
  ok(isInputReminder('Choose a reason for voiding the ticket'), 'longer "Choose…" reminder stays out');
  ok(isInputReminder('Jameson needs a choice (Mixer). Add it from the menu, then cancel Jameson.'), '"… needs a choice (…)" stays out');
  ok(!isInputReminder('Failed to load order'), '"Failed to load order" is still reported');
  ok(!isInputReminder('Could not remove the item'), 'real failures are still reported');
  ok(!isInputReminder('Payment failed'), 'payment failures are still reported');

  console.log(`\n${checks} checks | ${checks} passed | 0 failed`);
}

run().catch((err) => { console.error(err); process.exit(1); });
