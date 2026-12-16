/**
 * Audit 15 Dec: what the till really did.
 * - Cash paid with dollars and riel keeps the dollars/riel the guest gave and the change in each,
 *   so closing counts each currency (before, the server dropped them and every cash sale counted as dollars).
 * - A split that does not add up never stops the sale: it is saved without the split.
 * - "Void ticket" (whole order cancelled) shows in the shift report's Voids line, not only voided items.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/cash-split-and-voids.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-cash-split-voids-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const { initTestDb, createApp, startServer, seedOwnerUser, seedCategory, seedProduct, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { billRoutes } = require('../main/routes/bills');
const { orderRoutes } = require('../main/routes/orders');
const { expectedByCurrency } = require('../main/routes/cash-handover');
const { buildShiftReport } = require('../main/services/shift-report');

async function main() {
  const db = initTestDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('usd_khr_exchange_rate', '4000', ?)").run(now());
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'cs-cat', 'Food');
  seedProduct(db, 'cs-fries', 'cs-cat', 'Fries and lok lak', 10.5);
  seedProduct(db, 'cs-amok', 'cs-cat', 'Amok', 6.9);
  const app = createApp({ '/api/orders': orderRoutes, '/api/bills': billRoutes });
  const { registerRoutes } = require('../main/routes/index');
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);
  try {
    const open = await api(baseUrl, '/api/cash-sessions/open', { method: 'POST', body: { opening_float_cents: 2000 }, headers: authHeader });
    assertEqualOrThrow(open.status, 200, 'shift opened with a $20 float');
    const session = db.prepare("SELECT * FROM cash_sessions WHERE status = 'open'").get();

    const newBill = async (productId: string) => {
      const order = await api(baseUrl, '/api/orders', { method: 'POST', body: { type: 'dine_in', items: [{ product_id: productId, quantity: 1 }] }, headers: authHeader });
      assertEqualOrThrow(order.status, 201, 'order created');
      const bill = await api(baseUrl, '/api/bills/generate', { method: 'POST', body: { order_id: order.data.order.id }, headers: authHeader });
      return { bill: bill.data.bill, orderId: order.data.order.id };
    };
    const lineOf = (bill: any) => (typeof bill.payment_details === 'string' ? JSON.parse(bill.payment_details) : bill.payment_details)[0];

    console.log('Section 1: $10 + 2,000 riel for a $10.50 bill');
    const a = await newBill('cs-fries');
    const paidA = await api(baseUrl, `/api/bills/${a.bill.id}/payments`, { method: 'POST', headers: authHeader,
      body: { payments: [{ method: 'cash', amount: 10.5, cash_usd_in: 10, cash_khr_in: 2000, change_usd_out: 0, change_khr_out: 0 }] } });
    assertEqualOrThrow(paidA.status, 200, `paid (${JSON.stringify(paidA.data).slice(0, 160)})`);
    const la = lineOf(paidA.data.bill);
    assertEqualOrThrow(la.cash_usd_in, 10, 'dollars received kept');
    assertEqualOrThrow(la.cash_khr_in, 2000, 'riel received kept');
    assertEqualOrThrow(la.change_usd_out, 0, 'no dollar change');
    assertEqualOrThrow(la.cash_split_rate, 4000, 'rate kept with the split');

    console.log('Section 2: $10 for $9.90, change 400 riel');
    const b = await newBill('cs-amok');
    db.prepare('UPDATE bills SET total = 9.9, subtotal = 9.9, balance = 9.9 WHERE id = ?').run(b.bill.id);
    const paidB = await api(baseUrl, `/api/bills/${b.bill.id}/payments`, { method: 'POST', headers: authHeader,
      body: { payments: [{ method: 'cash', amount: 10, cash_usd_in: 10, cash_khr_in: 0, change_usd_out: 0, change_khr_out: 400 }] } });
    assertEqualOrThrow(paidB.status, 200, 'paid with change in riel');
    const lb = lineOf(paidB.data.bill);
    assertEqualOrThrow(lb.change_khr_out, 400, 'riel change kept');

    const exp = expectedByCurrency(db, session, now());
    assertEqualOrThrow(exp.untracked_cash_lines, 0, 'no cash line is counted as dollars by guesswork');
    assertEqualOrThrow(exp.expected_usd_cents, 2000 + 1000 + 1000, 'dollars in the drawer: float + $10 + $10');
    assertEqualOrThrow(exp.expected_khr_riel, 2000 - 400, 'riel in the drawer: 2,000 in, 400 out as change');

    console.log('Section 3: a split that does not add up does not stop the sale');
    const c = await newBill('cs-amok');
    const paidC = await api(baseUrl, `/api/bills/${c.bill.id}/payments`, { method: 'POST', headers: authHeader,
      body: { payments: [{ method: 'cash', amount: 10, cash_usd_in: 3, cash_khr_in: 0, change_usd_out: 0, change_khr_out: 0 }] } });
    assertEqualOrThrow(paidC.status, 200, 'sale still saved');
    const lc = lineOf(paidC.data.bill);
    assertEqualOrThrow(lc.cash_usd_in, undefined, 'split left out when it does not match');
    assertEqualOrThrow(lc.method, 'cash', 'cash line saved');
    assertEqualOrThrow(expectedByCurrency(db, session, now()).untracked_cash_lines, 1, 'that one line is counted as dollars, as before');

    console.log('Section 4: Void ticket shows in the shift report');
    const d = await newBill('cs-amok');
    const before = buildShiftReport(session.id).sales.voidCount;
    db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancellation_reason = 'Customer left' WHERE id = ?").run(now(), d.orderId);
    db.prepare("UPDATE order_items SET status = 'cancelled' WHERE order_id = ?").run(d.orderId);
    const owner = db.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").get();
    db.prepare(`INSERT INTO order_audit_log (order_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'status_changed', ?, ?)`)
      .run(d.orderId, owner.id, JSON.stringify({ from: 'pending', to: 'cancelled', void_ticket: true, reason: 'Customer left' }), now());
    const report = buildShiftReport(session.id);
    assertEqualOrThrow(report.sales.voidCount, before + 1, 'the voided ticket is counted');
    assertEqualOrThrow(report.sales.voidCents, 690, 'its $6.90 is shown');

    console.log('cash-split-and-voids: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
