/**
 * QR/card tips: paying more than the bill by QR or card records the extra as a
 * tip (not sales) and takes it out of the cash drawer for the tip jar.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/backstreet-tips.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-backstreet-tips-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const { initTestDb, createApp, startServer, seedOwnerUser, seedCategory, seedProduct, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { billRoutes } = require('../main/routes/bills');
const { orderRoutes } = require('../main/routes/orders');
const { paymentMethodRoutes } = require('../main/routes/payment-methods');
const { sessionExpectedCash } = require('../main/routes/cash-closures');
const { expectedByCurrency } = require('../main/routes/cash-handover');

async function main() {
  const db = initTestDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const { authHeader } = seedOwnerUser(db);
  seedCategory(db, 'tip-cat', 'Tips menu');
  seedProduct(db, 'tip-beer', 'tip-cat', 'Beer', 5);
  const app = createApp({ '/api/orders': orderRoutes, '/api/bills': billRoutes, '/api/payment-methods': paymentMethodRoutes });
  const { registerRoutes } = require('../main/routes/index');
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);
  try {
    const aba = await api(baseUrl, '/api/payment-methods', { method: 'POST', body: { name: 'ABA' }, headers: authHeader });
    assertEqualOrThrow(aba.status, 201, 'ABA method added');
    const abaId = aba.data.payment_method.id;
    const open = await api(baseUrl, '/api/cash-sessions/open', { method: 'POST', body: { opening_float_cents: 5000 }, headers: authHeader });
    assertEqualOrThrow(open.status, 200, 'cash shift opened with $50 float');
    const session = db.prepare("SELECT * FROM cash_sessions WHERE status = 'open'").get();

    const newBill = async () => {
      const order = await api(baseUrl, '/api/orders', { method: 'POST', body: { type: 'dine_in', items: [{ product_id: 'tip-beer', quantity: 1 }] }, headers: authHeader });
      assertEqualOrThrow(order.status, 201, 'order created');
      const bill = await api(baseUrl, '/api/bills/generate', { method: 'POST', body: { order_id: order.data.order.id }, headers: authHeader });
      return bill.data.bill;
    };

    const bill = await newBill();
    const billTotal = Number(bill.total);
    const paid = await api(baseUrl, `/api/bills/${bill.id}/payments`, { method: 'POST', body: { payments: [{ method: 'custom', payment_method_id: abaId, amount: billTotal, tip_amount: 5 }] }, headers: authHeader });
    assertEqualOrThrow(paid.status, 200, `ABA overpay with tip accepted (${JSON.stringify(paid.data).slice(0, 160)})`);
    assertEqualOrThrow(paid.data.bill.payment_status, 'paid', 'bill is paid');
    assertEqualOrThrow(Number(paid.data.bill.paid_amount), billTotal, 'sales stay at the bill total, the tip is not sales');
    const details = paid.data.bill.payment_details;
    const line = (typeof details === "string" ? JSON.parse(details) : details)[0];
    assertEqualOrThrow(line.tip_amount, 5, 'tip stored on the ABA payment line');
    assertEqualOrThrow(line.amount, billTotal, 'ABA line amount is the bill share only');
    const movement = db.prepare("SELECT * FROM cash_drawer_movements WHERE movement_type = 'pay_out'").get();
    assertOrThrow(movement, 'a drawer pay-out was recorded for the tip jar');
    assertEqualOrThrow(movement.amount_cents, 500, 'pay-out is the tip amount');
    assertOrThrow(String(movement.reason).startsWith('Tip jar'), 'pay-out is labelled Tip jar');
    assertEqualOrThrow(movement.cash_session_id, session.id, 'pay-out belongs to the open shift');
    assertEqualOrThrow(sessionExpectedCash(db, session, now()), 5000 - 500, 'expected cash = float minus the tip taken out');
    assertEqualOrThrow(expectedByCurrency(db, session, now()).expected_usd_cents, 5000 - 500, 'expected USD in the drawer also drops by the tip');

    const cashTip = await api(baseUrl, `/api/bills/${(await newBill()).id}/payments`, { method: 'POST', body: { payments: [{ method: 'cash', amount: billTotal, tip_amount: 1 }] }, headers: authHeader });
    assertEqualOrThrow(cashTip.status, 400, 'a tip on a cash line is refused');

    const partialTip = await api(baseUrl, `/api/bills/${(await newBill()).id}/payments`, { method: 'POST', body: { payments: [{ method: 'custom', payment_method_id: abaId, amount: billTotal - 1, tip_amount: 2 }] }, headers: authHeader });
    assertEqualOrThrow(partialTip.status, 400, 'a tip is refused when the bill is not paid in full');

    const noTip = await api(baseUrl, `/api/bills/${(await newBill()).id}/payments`, { method: 'POST', body: { payments: [{ method: 'custom', payment_method_id: abaId, amount: billTotal }] }, headers: authHeader });
    assertEqualOrThrow(noTip.status, 200, 'exact ABA payment still works');
    assertEqualOrThrow((typeof noTip.data.bill.payment_details === "string" ? JSON.parse(noTip.data.bill.payment_details) : noTip.data.bill.payment_details)[0].tip_amount, undefined, 'no tip field without a tip');
    assertEqualOrThrow((db.prepare("SELECT COUNT(*) AS n FROM cash_drawer_movements WHERE movement_type = 'pay_out'").get() as any).n, 1, 'refused and tip-free payments add no pay-outs');

    const overNoTip = await api(baseUrl, `/api/bills/${(await newBill()).id}/payments`, { method: 'POST', body: { payments: [{ method: 'custom', payment_method_id: abaId, amount: billTotal + 5 }] }, headers: authHeader });
    assertEqualOrThrow(overNoTip.status, 400, 'an ABA overpay without a tip field is still refused');

    console.log('backstreet-tips: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
