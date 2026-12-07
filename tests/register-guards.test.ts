/**
 * Register guards: orders refuse products that are switched off or deleted, and
 * the owner can turn on the open-shift requirement: no orders or payments of any
 * kind without an open shift (no floating tickets).
 *
 * Usage: node tests/run-electron-node-test.cjs tests/register-guards.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-register-guards-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb, createApp, startServer, seedOwnerUser, seedCategory, seedProduct,
  api, assertOrThrow, assertEqualOrThrow, closeDatabase, now,
} = require('./helpers/test-setup');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { settingsRoutes } = require('../main/routes/settings');
const { cashSessionRoutes, recentlyClosedShift } = require('../main/routes/cash-sessions');

async function main() {
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'cat-guard', 'Drinks');
  seedProduct(db, 'prod-live', 'cat-guard', 'Beer', 300);
  seedProduct(db, 'prod-off', 'cat-guard', 'Old cocktail', 500);
  seedProduct(db, 'prod-gone', 'cat-guard', 'Deleted wine', 700);
  db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run('prod-off');
  db.prepare('UPDATE products SET deleted_at = ? WHERE id = ?').run(now(), 'prod-gone');

  const app = createApp({ '/api/orders': orderRoutes, '/api/bills': billRoutes, '/api/settings': settingsRoutes, '/api/cash-sessions': cashSessionRoutes });
  const { baseUrl, server } = await startServer(app);
  const orderCount = () => (db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n;
  try {
    const before = orderCount();
    for (const [productId, label] of [['prod-off', 'switched-off'], ['prod-gone', 'deleted'], ['prod-missing', 'unknown']]) {
      const res = await api(baseUrl, '/api/orders', { method: 'POST', headers: authHeader, body: { type: 'takeaway', items: [{ product_id: productId, quantity: 1 }] } });
      assertEqualOrThrow(res.status, 400, `new order with a ${label} product is refused`);
    }
    assertEqualOrThrow(orderCount(), before, 'refused orders leave nothing behind');

    const order = await api(baseUrl, '/api/orders', { method: 'POST', headers: authHeader, body: { type: 'takeaway', items: [{ product_id: 'prod-live', quantity: 1 }] } });
    assertEqualOrThrow(order.status, 201, 'order with an active product is accepted');
    const orderId = order.data.order.id;
    const addOff = await api(baseUrl, `/api/orders/${orderId}/items`, { method: 'POST', headers: authHeader, body: { items: [{ product_id: 'prod-off', quantity: 1 }] } });
    assertEqualOrThrow(addOff.status, 400, 'adding a switched-off product to an open order is refused');
    assertOrThrow(String(addOff.data.error).includes('Old cocktail'), 'the refusal names the product');
    const itemCount = (db.prepare('SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?').get(orderId) as { n: number }).n;
    assertEqualOrThrow(itemCount, 1, 'the open order keeps only its original line');

    const badSetting = await api(baseUrl, '/api/settings/require_open_shift', { method: 'PUT', headers: authHeader, body: { value: 'maybe' } });
    assertEqualOrThrow(badSetting.status, 400, 'open-shift setting accepts only true or false');
    const turnOn = await api(baseUrl, '/api/settings/require_open_shift', { method: 'PUT', headers: authHeader, body: { value: 'true' } });
    assertEqualOrThrow(turnOn.status, 200, 'owner can turn on the open-shift requirement');
    const readBack = await api(baseUrl, '/api/settings/require_open_shift', { headers: authHeader });
    assertEqualOrThrow(readBack.data.setting.value, 'true', 'open-shift setting is saved');

    const bill = await api(baseUrl, '/api/bills/generate', { method: 'POST', headers: authHeader, body: { order_id: orderId } });
    assertEqualOrThrow(bill.status, 201, 'bill generated');
    const billId = bill.data.bill.id;
    const total = Number(bill.data.bill.total);
    const cash = await api(baseUrl, `/api/bills/${billId}/payments`, { method: 'POST', headers: authHeader, body: { payments: [{ method: 'cash', amount: total }] } });
    assertEqualOrThrow(cash.status, 409, 'cash is refused with no open shift once the setting is on');
    assertEqualOrThrow(cash.data.code, 'no_open_shift', 'refusal carries the no_open_shift code');
    const card = await api(baseUrl, `/api/bills/${billId}/payments`, { method: 'POST', headers: authHeader, body: { payments: [{ method: 'card', amount: total }] } });
    assertEqualOrThrow(card.status, 409, 'card payments are refused too with no open shift');
    const unpaid = db.prepare('SELECT paid_amount FROM bills WHERE id = ?').get(billId) as { paid_amount: number };
    assertEqualOrThrow(Number(unpaid.paid_amount), 0, 'refused payments leave the bill unpaid');

    const gateClosed = await api(baseUrl, '/api/cash-sessions/gate', { headers: authHeader });
    assertEqualOrThrow(gateClosed.status, 200, 'shift gate status is readable');
    assertOrThrow(gateClosed.data.required === true && gateClosed.data.open === false, 'gate reports required and no open shift');
    assertEqualOrThrow(gateClosed.data.recently_closed, null, 'no recently closed shift before any shift ran');

    // BackStreet: only the night close (22:00-06:00 local) in the last 8 hours makes the POS say
    // "the shift is closed"; a day-time close keeps the normal Open shift cover.
    const ownerId = (db.prepare(`SELECT id FROM users LIMIT 1`).get() as { id: string }).id;
    const toSql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
    const hourIn = (d: Date, tz: string) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(d));
    const zoneWhere = (d: Date, wantNight: boolean) => {
      for (let off = -12; off <= 14; off++) {
        const tz = off === 0 ? 'Etc/GMT' : `Etc/GMT${off > 0 ? '-' : '+'}${Math.abs(off)}`;
        const h = hourIn(d, tz);
        if ((h >= 22 || h < 6) === wantNight) return tz;
      }
      throw new Error('no zone found');
    };
    const insertClosed = (openedAgoH: number, closedAgoH: number) => Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status, closed_at, closed_by) VALUES (?, 'Owner', ?, 0, 'closed', ?, ?)`)
      .run(ownerId, toSql(new Date(Date.now() - openedAgoH * 3600_000)), toSql(new Date(Date.now() - closedAgoH * 3600_000)), ownerId).lastInsertRowid);
    insertClosed(20, 10);
    const tenHoursAgo = new Date(Date.now() - 10 * 3600_000);
    assertEqualOrThrow(recentlyClosedShift(db, zoneWhere(tenHoursAgo, true)), null, 'a night close 10 hours ago is not "recently closed"');
    const lastNightId = insertClosed(9, 2);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    const nightClose = recentlyClosedShift(db, zoneWhere(twoHoursAgo, true));
    assertEqualOrThrow(nightClose?.id, lastNightId, 'a night close 2 hours ago is "recently closed"');
    assertOrThrow(typeof nightClose?.closed_by_name === 'string' && nightClose.closed_by_name.length > 0, 'it says who closed it');
    assertEqualOrThrow(recentlyClosedShift(db, zoneWhere(twoHoursAgo, false)), null, 'a day-time close 2 hours ago keeps the normal Open shift cover');
    const gateAny = await api(baseUrl, '/api/cash-sessions/gate', { headers: authHeader });
    assertOrThrow('recently_closed' in gateAny.data, 'gate includes recently_closed');

    const ordersBefore = orderCount();
    const blockedOrder = await api(baseUrl, '/api/orders', { method: 'POST', headers: authHeader, body: { type: 'takeaway', items: [{ product_id: 'prod-live', quantity: 1 }] } });
    assertEqualOrThrow(blockedOrder.status, 409, 'no new ticket without an open shift');
    assertEqualOrThrow(blockedOrder.data.code, 'no_open_shift', 'order refusal carries the no_open_shift code');
    assertEqualOrThrow(orderCount(), ordersBefore, 'refused ticket leaves nothing behind');
    const blockedAdd = await api(baseUrl, `/api/orders/${orderId}/items`, { method: 'POST', headers: authHeader, body: { items: [{ product_id: 'prod-live', quantity: 1 }] } });
    assertEqualOrThrow(blockedAdd.status, 409, 'no items added to a ticket without an open shift');

    const openedAt = now();
    db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status) VALUES (?, 'Owner', ?, 0, 'open')`)
      .run(ownerId, openedAt);
    const gateOpen = await api(baseUrl, '/api/cash-sessions/gate', { headers: authHeader });
    assertOrThrow(gateOpen.data.open === true && gateOpen.data.session?.opened_by_name === 'Owner', 'gate reports the open shift');
    assertEqualOrThrow(gateOpen.data.recently_closed, null, 'no "closed" message while a shift is open');
    const allowedOrder = await api(baseUrl, '/api/orders', { method: 'POST', headers: authHeader, body: { type: 'takeaway', items: [{ product_id: 'prod-live', quantity: 1 }] } });
    assertEqualOrThrow(allowedOrder.status, 201, 'tickets work once a shift is open');
    const allowedCard = await api(baseUrl, `/api/bills/${billId}/payments`, { method: 'POST', headers: authHeader, body: { payments: [{ method: 'card', amount: total }] } });
    assertEqualOrThrow(allowedCard.status, 200, 'card payments work once a shift is open');

    const turnOff = await api(baseUrl, '/api/settings/require_open_shift', { method: 'PUT', headers: authHeader, body: { value: 'false' } });
    assertEqualOrThrow(turnOff.status, 200, 'owner can turn the requirement off again');
    console.log('register-guards: all checks passed');
  } finally {
    server.close();
    closeDatabase();
    try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err: any) => { console.error(err); process.exit(1); });
