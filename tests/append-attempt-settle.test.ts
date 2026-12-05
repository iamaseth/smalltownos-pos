// @ts-nocheck
/**
 * BackStreet: a saved "add items" attempt must not block the till.
 * Before a new append, a different saved attempt is replayed once (same idempotency key)
 * and cleared when it succeeds or is refused for good; only a connection problem keeps it.
 *
 * Run: ts-node --transpile-only -P tests/tsconfig.json tests/append-attempt-settle.test.ts
 */
const assert = require('node:assert/strict');
const {
  getOrCreateAppendAttempt,
  getOrCreateAppendAttemptSettling,
  isFinalAppendRefusal,
  readAppendAttempt,
} = require('../frontend/src/lib/append-attempt');

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

let keys = 0;
const createKey = () => `11111111-1111-4111-8111-${String(++keys).padStart(12, '0')}`;
const options = (orderId, fingerprint) => ({ userId: 'u1', orderId, fingerprint, createKey, items: [{ product_id: 1, quantity: 1 }], orderNumber: String(orderId) });
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { error: 'Order is closed' } } });
const networkError = () => new Error('Network Error');

let passed = 0;
function ok(cond, message) { assert.ok(cond, message); passed += 1; console.log(`  ✓ ${message}`); }

async function main() {
  console.log('Append attempt: settle instead of block');

  ok(isFinalAppendRefusal(httpError(409)) && isFinalAppendRefusal(httpError(404)) && isFinalAppendRefusal(httpError(400)), '4xx refusals are final');
  ok(!isFinalAppendRefusal(httpError(500)) && !isFinalAppendRefusal(httpError(429)) && !isFinalAppendRefusal(httpError(408)) && !isFinalAppendRefusal(networkError()), '5xx, 429, 408 and no reply are not final');

  // 1. Stuck attempt for a closed bill → replay refused (409) → cleared → new append goes ahead.
  let storage = new MemoryStorage();
  const stuck = getOrCreateAppendAttempt(storage, options(10, 'fp-old'));
  assert.throws(() => getOrCreateAppendAttempt(storage, options(20, 'fp-new')), /still pending/, 'the old behaviour blocked');
  let replays = [];
  const fresh = await getOrCreateAppendAttemptSettling(storage, options(20, 'fp-new'), async (a) => { replays.push(a); throw httpError(409); });
  ok(replays.length === 1 && replays[0].idempotencyKey === stuck.idempotencyKey, 'the stuck attempt is replayed once with its own key');
  ok(fresh.orderId === '20' && fresh.idempotencyKey !== stuck.idempotencyKey, 'the new append gets its own attempt');
  ok(readAppendAttempt(storage, { userId: 'u1' }).orderId === '20', 'only the new attempt is saved now');

  // 2. Stuck attempt whose response was lost → replay succeeds → cleared → new append goes ahead.
  storage = new MemoryStorage();
  getOrCreateAppendAttempt(storage, options(30, 'fp-a'));
  replays = [];
  const next = await getOrCreateAppendAttemptSettling(storage, options(31, 'fp-b'), async (a) => { replays.push(a); });
  ok(replays.length === 1 && next.orderId === '31', 'a successful replay clears the old attempt and continues');

  // 3. No connection → the old attempt is kept and the error is passed on (nothing is lost).
  storage = new MemoryStorage();
  const kept = getOrCreateAppendAttempt(storage, options(40, 'fp-x'));
  await assert.rejects(getOrCreateAppendAttemptSettling(storage, options(41, 'fp-y'), async () => { throw networkError(); }), /Network/);
  ok(readAppendAttempt(storage, { userId: 'u1' }).idempotencyKey === kept.idempotencyKey, 'with no connection the old attempt is kept for later');

  // 4. Same order and same items → the saved attempt is reused, no replay needed.
  storage = new MemoryStorage();
  const same = getOrCreateAppendAttempt(storage, options(50, 'fp-same'));
  let called = false;
  const again = await getOrCreateAppendAttemptSettling(storage, options(50, 'fp-same'), async () => { called = true; });
  ok(!called && again.idempotencyKey === same.idempotencyKey, 'a retry of the same items reuses its key without a replay');

  // 5. Nothing saved → behaves exactly like before.
  storage = new MemoryStorage();
  const first = await getOrCreateAppendAttemptSettling(storage, options(60, 'fp-1'), async () => { throw new Error('should not replay'); });
  ok(first.orderId === '60', 'with nothing saved it simply creates the attempt');

  console.log(`\nappend-attempt-settle: ${passed} checks passed`);
}

main().catch((error) => { console.error(error); process.exit(1); });
