/**
 * BackStreet staff phones with the QR card (no email):
 * - the card key + the cashier's (or a manager's) PIN lets a phone in; a waiter's PIN can't;
 * - only while a shift is open, only from the till's network (Wi-Fi or the hotspot it moved to);
 * - before the waiter's PIN a phone can only read; after it, only the POS screens (no cash, reports…);
 * - a new card, or the shift closing, logs every phone out; a few wrong PINs lock the phone out.
 *
 * Run: node tests/run-electron-node-test.cjs tests/phone-access.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-phone-access-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  initTestDb, startServer, seedOwnerUser, seedCategory, seedProduct, seedTable,
  assert, assertEqual, getResults, now,
} = require('./helpers/test-setup');
const { getJWTSecret, authRoutes } = require('../main/routes/auth');
const { orderRoutes } = require('../main/routes/orders');
const { productRoutes } = require('../main/routes/products');
const { registerAccessRoutes } = require('../main/routes/register-access');
const { phoneAccessRoutes } = require('../main/routes/phone-access');
const { requireAuth } = require('../main/server');
const phone = require('../main/services/phone-access');

const TILL_WIFI = '203.0.113.7';
const HOTSPOT = '198.51.100.20';
const ELSEWHERE = '192.0.2.99';

function buildApp() {
  // Test-only JSON API with bearer tokens (no cookies), like the real server.
  const app = express(); // nosemgrep
  app.set('trust proxy', 1); // the tests say which network each request comes from (as Railway's proxy does)
  app.use(express.json());
  // Same as the real server: every API request is rate-limited before the login check.
  app.use(rateLimit({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
  app.use(requireAuth);
  app.use('/api/auth', authRoutes);
  app.use('/api/register-access', registerAccessRoutes);
  app.use('/api/phone-access', phoneAccessRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/products', productRoutes);
  app.get('/api/reports/daily', (_req: any, res: any) => res.json({ ok: true }));
  app.post('/api/cash-handover/closing-count', (_req: any, res: any) => res.json({ ok: true }));
  return app;
}

/** The claims of a token this server signed (checked, not just read). */
function claims(token: string): any {
  return jwt.verify(token, getJWTSecret());
}

async function call(baseUrl: string, method: string, url: string, opts: { token?: string; ip?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Forwarded-For': opts.ip || TILL_WIFI };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const response = await fetch(`${baseUrl}${url}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await response.text();
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  return { status: response.status, data };
}

function seedStaff(db: any, id: string, name: string, role: string, pin: string) {
  db.prepare(`
    INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, name, `${id}@test.local`, bcrypt.hashSync('x-unused-123', 4), role, bcrypt.hashSync(pin, 4), now(), now());
}

function openShift(db: any, userId: string): number {
  return Number(db.prepare(`
    INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status)
    VALUES (?, '', ?, 0, 'open')
  `).run(userId, now()).lastInsertRowid);
}

async function main(): Promise<void> {
  console.log('Staff phones with the QR card');

  console.log('\n─── same network ───');
  assert(phone.sameNetwork('203.0.113.7', '203.0.113.7'), 'same public address (one Wi-Fi) is the same network');
  assert(!phone.sameNetwork('203.0.113.7', '203.0.113.8'), 'a different public address is not');
  assert(phone.sameNetwork('::ffff:203.0.113.7', '203.0.113.7'), 'IPv4 written the IPv6 way still matches');
  assert(phone.sameNetwork('192.168.1.23', '192.168.1.10'), 'two devices on one local network match (POS in the restaurant)');
  assert(!phone.sameNetwork('192.168.1.23', '192.168.2.10'), 'a different local network does not');
  assert(phone.sameNetwork('2001:db8:1:2:aaaa::1', '2001:db8:1:2:bbbb:cccc:dddd:eeee'), 'IPv6 devices on one network (same /64) match');
  assert(!phone.sameNetwork('2001:db8:1:3::1', '2001:db8:1:2::1'), 'a different IPv6 network does not');

  console.log('\n─── what a phone may request ───');
  assertEqual(phone.phoneRequestProblem('GET', '/api/products', false), null, 'reading the menu is fine before the PIN');
  assertEqual(phone.phoneRequestProblem('POST', '/api/orders', false)?.code, 'pin_first', 'taking an order needs the waiter PIN first');
  assertEqual(phone.phoneRequestProblem('POST', '/api/orders', true), null, 'with the waiter PIN an order can be taken');
  assertEqual(phone.phoneRequestProblem('GET', '/api/reports/daily', true)?.code, 'phone_not_allowed', 'reports are not on phones');
  assertEqual(phone.phoneRequestProblem('POST', '/api/cash-sessions/open', true)?.code, 'phone_not_allowed', 'a phone cannot open or close a shift');
  assertEqual(phone.phoneRequestProblem('PUT', '/api/settings', true)?.code, 'phone_not_allowed', 'a phone cannot change settings');
    assertEqual(phone.phoneRequestProblem('GET', '/api/ordersx', true)?.code, 'phone_not_allowed', 'a lookalike path is not allowed');
  assertEqual(phone.phoneRequestProblem('POST', '/api/register-access/unlock', false), null, 'the PIN screen works');
  // Codex review: only the POS, nothing else readable either.
  for (const [method, path] of [
    ['GET', '/api/settings'], ['GET', '/api/settings/cloud'], ['GET', '/api/settings/telegram_bot_token'],
    ['GET', '/api/authorization/roles'], ['GET', '/api/authorization/users'], ['GET', '/api/customers'],
    ['GET', '/api/customers-search'], ['GET', '/api/customers/alerts'], ['GET', '/api/printers'],
    ['GET', '/api/cash-sessions'], ['POST', '/api/cash-sessions/1/close'], ['GET', '/api/cash-handover/status'],
    ['GET', '/api/refunds'], ['POST', '/api/refunds'], ['PUT', '/api/products/p-1'], ['DELETE', '/api/orders/5'],
    ['GET', '/api/held-orders'], ['GET', '/api/reports/shift-report'], ['GET', '/api/staff'],
  ]) {
    assertEqual(phone.phoneRequestProblem(method, path, true)?.code, 'phone_not_allowed', `phones can't ${method} ${path}`);
  }
  for (const [method, path] of [
    ['GET', '/api/settings/business'], ['GET', '/api/cash-sessions/gate'], ['GET', '/api/tables/tbl-1'],
    ['POST', '/api/orders/12/items'], ['PATCH', '/api/orders/12/items/40/cancel'], ['POST', '/api/bills/generate'],
    ['POST', '/api/bills/7/payments'], ['POST', '/api/tables/tbl-1/move-order'],
  ]) {
    assertEqual(phone.phoneRequestProblem(method, path, true), null, `the phone POS can ${method} ${path}`);
  }
  assertEqual(phone.phoneRequestProblem('POST', '/api/bills/7/payments', false)?.code, 'pin_first', 'taking a payment needs the waiter PIN');
  assertEqual(phone.phoneRequestProblem('GET', '/api/bills/7', false)?.code, 'pin_first', 'even reading a bill needs the waiter PIN');

  const db = initTestDb();
  phone.resetTillAddressesForTests();
  const { authHeader: ownerHeader, token: ownerToken } = seedOwnerUser(db);
  seedStaff(db, 'u-ly', 'Ly', 'cashier', '2222');
  seedStaff(db, 'u-bap', 'Baptiste', 'server', '1111');
  seedStaff(db, 'u-mgr', 'Manager', 'manager', '4321');
  seedCategory(db, 'cat-drinks', 'DRINKS');
  seedProduct(db, 'p-draft', 'cat-drinks', 'Draft beer', 1);
  seedTable(db, 'tbl-f3', 3);
  const app = buildApp();
  const { baseUrl, server } = await startServer(app);
  void ownerHeader;

  try {
    console.log('\n─── the card (manager screen) ───');
    const card = await call(baseUrl, 'GET', '/api/phone-access/card', { token: ownerToken });
    assertEqual(card.status, 200, 'the owner sees the card');
    const keyOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('k') || '';
    const key = keyOf(card.data.url);
    assert(/\/phone\/#k=/.test(card.data.url) && key.length >= 30, 'the card opens /phone with a long key, after # so it never reaches web logs');
    assert(String(card.data.qr_data_url).startsWith('data:image/png;base64,'), 'the card comes with its QR code (a picture)');
    const again = await call(baseUrl, 'GET', '/api/phone-access/card', { token: ownerToken });
    assertEqual(keyOf(again.data.url), key, 'the card stays the same until a manager changes it');

    console.log('\n─── scanning the card ───');
    let r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key: 'n'.repeat(30) } });
    assertEqual(r.data.code, 'card_invalid', 'a wrong card is refused');
    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key } });
    assertEqual(r.data.code, 'no_shift', 'with no shift open the phone is told the cashier must open it');
    const shiftId = openShift(db, 'u-ly');
    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key } });
    assertEqual(r.data.code, 'wrong_network', 'before the till has been used, no network counts as the till');

    // The till: Ly unlocks with her PIN and works; that marks the restaurant Wi-Fi.
    const tillUnlock = await call(baseUrl, 'POST', '/api/register-access/unlock', { token: ownerToken, body: { pin: '2222' } });
    assertEqual(tillUnlock.status, 200, 'the till unlocks with the cashier PIN');
    const tillToken = tillUnlock.data.access_token;
    const tillWork = await call(baseUrl, 'GET', '/api/products', { token: tillToken });
    assertEqual(tillWork.status, 200, 'the till works as before');
    assertEqual(claims(tillToken).phoneLink, undefined, 'the till login is not a phone login');

    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key }, ip: ELSEWHERE });
    assertEqual(r.data.code, 'wrong_network', 'a phone on another network (mobile data, home) is refused');
    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key } });
    assertEqual(r.status, 200, 'a phone on the till Wi-Fi is told to ask the cashier');

    console.log('\n─── the cashier lets the phone in ───');
    r = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key, pin: '1111' } });
    assertEqual(r.data.code, 'not_cashier', "a waiter's own PIN can't let a phone in");
    r = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key, pin: '9876' } });
    assertEqual(r.data.code, 'pin_wrong', 'a wrong PIN is refused');
    r = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key: 'w'.repeat(30), pin: '2222' } });
    assertEqual(r.data.code, 'card_invalid', 'the right PIN with a wrong card is refused');
    r = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key, pin: '2222' }, ip: ELSEWHERE });
    assertEqual(r.data.code, 'wrong_network', 'the cashier PIN does not help from another network');
    const approved = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key, pin: '2222' } });
    assertEqual(approved.status, 200, 'the cashier on shift lets the phone in');
    assertEqual(approved.data.approved_by, 'Ly', 'it says who let it in');
    assert(Boolean(approved.data.tenant?.id), 'the phone gets the store details it needs to open the POS');
    const phoneToken = approved.data.access_token;
    assert(Boolean(claims(phoneToken).phoneLink), 'the phone login is marked as a phone');
    assertEqual(claims(phoneToken).email, null, 'the phone login carries no email');
    const byManager = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key, pin: '4321' } });
    assertEqual(byManager.status, 200, 'a manager can also let a phone in');

    console.log('\n─── before the waiter PIN ───');
    r = await call(baseUrl, 'GET', '/api/products', { token: phoneToken });
    assertEqual(r.status, 200, 'the phone can show the menu');
    r = await call(baseUrl, 'POST', '/api/orders', { token: phoneToken, body: { type: 'dine_in', table_id: 'tbl-f3', items: [{ product_id: 'p-draft', quantity: 1 }] } });
    assertEqual(r.data.code, 'pin_first', 'but not take an order before a waiter PIN');
    r = await call(baseUrl, 'GET', '/api/auth/me', { token: phoneToken });
    assertEqual(r.status, 200, 'the phone can load its sign-in details');
    assertEqual(r.data.user?.email, 'staff-phone@device.local', 'the phone shows as the phone, not as anyone’s email');
    r = await call(baseUrl, 'POST', '/api/auth/refresh', { token: phoneToken });
    assertEqual(r.status, 403, 'a phone login cannot be swapped for a normal login');
    r = await call(baseUrl, 'POST', '/api/auth/tenants/select', { token: phoneToken, body: { tenant_id: 1 } });
    assertEqual(r.status, 403, 'nor through choosing the store again');
    r = await call(baseUrl, 'GET', '/api/phone-access/card', { token: phoneToken });
    assertEqual(r.status, 403, 'a phone cannot see the card');

    console.log('\n─── after the waiter PIN ───');
    // POS on phone switched off for Baptiste (Office → Staff access): his PIN is refused on the phone.
    db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at) VALUES ('u-bap', 'pos.phone', 'deny', 'u-mgr', datetime('now'), datetime('now'))`).run();
    const offPhone = await call(baseUrl, 'POST', '/api/register-access/unlock', { token: phoneToken, body: { pin: '1111' } });
    assertEqual(offPhone.status, 403, 'POS on phone switched off: the waiter PIN is refused on the phone');
    assertEqual(offPhone.data.code, 'phone_not_allowed', 'with a clear reason');
    db.prepare(`DELETE FROM user_permission_overrides WHERE user_id = 'u-bap' AND permission_id = 'pos.phone'`).run();
    const waiter = await call(baseUrl, 'POST', '/api/register-access/unlock', { token: phoneToken, body: { pin: '1111' } });
    assertEqual(waiter.status, 200, 'the waiter unlocks the phone with their own PIN');
    const waiterToken = waiter.data.access_token;
    assertEqual(claims(waiterToken).phoneLink, claims(phoneToken).phoneLink, 'the waiter session keeps the phone limits');
    const order = await call(baseUrl, 'POST', '/api/orders', { token: waiterToken, body: { type: 'dine_in', table_id: 'tbl-f3', items: [{ product_id: 'p-draft', quantity: 2 }] } });
    assertEqual(order.status, 201, 'the waiter takes an order on the phone');
    const saved = db.prepare('SELECT user_id FROM orders WHERE id = ?').get(order.data.order.id) as { user_id: string };
    assertEqual(saved.user_id, 'u-bap', 'the order is under the waiter, not the phone');
    r = await call(baseUrl, 'GET', '/api/reports/daily', { token: waiterToken });
    assertEqual(r.data.code, 'phone_not_allowed', 'reports are blocked on the phone');
    const mgrOnPhone = await call(baseUrl, 'POST', '/api/register-access/unlock', { token: phoneToken, body: { pin: '4321' } });
    r = await call(baseUrl, 'POST', '/api/cash-handover/closing-count', { token: mgrOnPhone.data.access_token, body: {} });
    assertEqual(r.data.code, 'phone_not_allowed', 'even a manager PIN on a phone cannot reach the cash screens');

    console.log('\n─── leaving the Wi-Fi ───');
    r = await call(baseUrl, 'GET', '/api/products', { token: waiterToken, ip: ELSEWHERE });
    assertEqual(r.data.code, 'phone_wrong_network', 'on mobile data the phone stops');
    r = await call(baseUrl, 'GET', '/api/products', { token: waiterToken });
    assertEqual(r.status, 200, 'back on the Wi-Fi it works again, no new PIN from the cashier needed');

    console.log('\n─── the till moves to a hotspot ───');
    await call(baseUrl, 'GET', '/api/products', { token: tillToken, ip: HOTSPOT });
    r = await call(baseUrl, 'GET', '/api/products', { token: waiterToken, ip: HOTSPOT });
    assertEqual(r.status, 200, 'a phone on the same hotspot as the till works');

    console.log('\n─── a manager changes the card ───');
    const changed = await call(baseUrl, 'POST', '/api/phone-access/card/change', { token: ownerToken });
    assertEqual(changed.status, 200, 'the card can be changed');
    const newKey = keyOf(changed.data.url);
    assert(newKey && newKey !== key, 'the new card has a new key');
    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key } });
    assertEqual(r.data.code, 'card_invalid', 'the old card stops working');
    r = await call(baseUrl, 'GET', '/api/products', { token: waiterToken });
    assertEqual(r.data.code, 'phone_link_ended', 'phones using the old card are logged out');
    r = await call(baseUrl, 'POST', '/api/phone-access/check', { body: { key: newKey } });
    assertEqual(r.status, 200, 'the new card works');

    console.log('\n─── the shift closes ───');
    const second = await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key: newKey, pin: '2222' } });
    assertEqual(second.status, 200, 'the cashier lets a phone in with the new card');
    const listed = await call(baseUrl, 'GET', '/api/phone-access/card', { token: ownerToken });
    assert(listed.data.phones.some((p: any) => p.approved_by_name === 'Ly' && !p.ended_at), 'the manager sees which phones are in this shift and who let them in');
    db.prepare(`UPDATE cash_sessions SET status = 'closed', closed_at = ? WHERE id = ?`).run(now(), shiftId);
    r = await call(baseUrl, 'GET', '/api/products', { token: second.data.access_token });
    assertEqual(r.data.code, 'phone_link_ended', 'closing the shift logs the phone out');
    assert(/shift has closed/.test(r.data.error), `it says why (${r.data.error})`);
    openShift(db, 'u-ly');
    r = await call(baseUrl, 'GET', '/api/products', { token: second.data.access_token });
    assertEqual(r.data.code, 'phone_link_ended', 'a new shift does not bring old phones back');

    console.log('\n─── too many wrong PINs ───');
    let last = 0;
    for (let i = 0; i < 9; i += 1) {
      last = (await call(baseUrl, 'POST', '/api/phone-access/approve', { body: { key: newKey, pin: '0000' }, ip: '203.0.113.7' })).status;
    }
    assertEqual(last, 429, 'after 8 wrong PINs the phone has to wait');
  } finally {
    server.close();
  }
  const { passed, failed, total } = getResults();
  console.log(`\n${passed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
