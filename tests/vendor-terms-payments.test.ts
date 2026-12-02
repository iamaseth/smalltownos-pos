/**
 * Vendor terms and payments (migration 115), learned from a supplier's own system:
 * credit days and price tier per vendor, the vendor's invoice number/date, paid vs
 * unpaid with a due date, paying a bill later, and catalogue price history.
 * Also guards: importing a second vendor's catalogue never creates ingredients,
 * nothing links without confirmation, our own SKU never changes, and the vendor's
 * code is kept on that vendor's link (where Sure matches come from).
 *
 * Run: node tests/run-electron-node-test.cjs tests/vendor-terms-payments.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-vendor-terms-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { vendorRoutes } = require('../main/routes/vendors');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');
const { dueDateFor } = require('../main/services/purchasing');

function columns(db: any, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

async function main(): Promise<void> {
  console.log('Vendor terms and payments');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES ('mgr-1', 'mgr', 'mgr@test.local', 'x', 'manager', 1, ?, ?)`).run(now(), now());
  const M = { Authorization: `Bearer ${jwt.sign({ userId: 'mgr-1', email: 'mgr@test.local', role: 'manager' }, getJWTSecret(), { expiresIn: '1h' })}` };
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());

  const app = createApp({ '/api/vendors': vendorRoutes, '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    console.log('\n─── migration 115 ───');
    for (const c of ['payment_terms_days', 'price_tier']) assertOrThrow(columns(db, 'vendors').includes(c), `vendors.${c} exists`);
    for (const c of ['vendor_invoice_number', 'vendor_invoice_date', 'payment_status', 'due_date', 'paid_at', 'paid_by', 'payment_photo', 'delivery_note_number', 'delivered_by']) {
      assertOrThrow(columns(db, 'purchase_orders').includes(c), `purchase_orders.${c} exists`);
    }
    for (const c of ['catalog_item_id', 'vendor_code', 'is_free', 'verified', 'line_note']) assertOrThrow(columns(db, 'purchase_order_lines').includes(c), `purchase_order_lines.${c} exists`);
    assertOrThrow(columns(db, 'vendor_price_history').includes('new_price'), 'vendor_price_history table exists');

    console.log('\n─── vendor terms and price tier ───');
    const made = await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Chhay', contact_name: 'Mr Chhay', payment_terms_days: 7, price_tier: 'Offer' } });
    assertEqualOrThrow(made.status, 201, 'vendor with terms created');
    const chhay = made.data.vendor;
    assertEqualOrThrow(chhay.payment_terms_days, 7, '7 days credit saved as a number');
    assertEqualOrThrow(chhay.price_tier, 'offer', 'price tier saved in lower case');
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/${chhay.id}`, { method: 'PUT', headers: O, body: { payment_terms_days: 'Credit 7 Day' } })).status, 400, 'free-text terms are refused');
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/${chhay.id}`, { method: 'PUT', headers: O, body: { payment_terms_days: 400 } })).status, 400, 'terms over 365 days are refused');
    const kept = await api(baseUrl, `/api/vendors/${chhay.id}`, { method: 'PUT', headers: O, body: { phone: '012 345 678' } });
    assertOrThrow(kept.data.vendor.payment_terms_days === 7 && kept.data.vendor.price_tier === 'offer', 'editing the phone keeps terms and tier');

    console.log('\n─── due dates ───');
    assertEqualOrThrow(dueDateFor('2026-12-02', 7, '2026-12-05'), '2026-12-09', 'invoice date + 7 days');
    assertEqualOrThrow(dueDateFor(null, 7, '2026-12-28'), '2027-01-04', 'no invoice date: today + 7, across the year end');
    assertEqualOrThrow(dueDateFor('2026-12-02', null, '2026-12-05'), '2026-12-02', 'no terms: due on the invoice date');

    console.log('\n─── catalogue: no new ingredients, codes stay separate, price history ───');
    const olive = createSupply(db, { name: 'Olive oil', baseUnit: 'ml', stockQuantity: 0, sku: 'OUR-OIL', actorUserId: ownerId });
    const before = (db.prepare('SELECT COUNT(*) n FROM supplies').get() as { n: number }).n;
    const rows = [
      { 'Product code': 'EV01', 'Product name': 'Extra Virgin Olive Oil 1L PET', Category: 'Olive Oils', Packing: '1L', 'Units per box': 1, Price: 13.5, 'Retail price': 14.5 },
      { 'Product code': 'AM07', 'Product name': 'AMELASIO Syrah 2020', Category: 'Red Wine', Packing: '75cl', 'Units per box': 1, Price: 6.75, 'Retail price': 7.5 },
    ];
    const first = await api(baseUrl, `/api/vendors/${chhay.id}/catalog/import`, { method: 'POST', headers: O, body: { rows } });
    assertEqualOrThrow(first.data.result.added, 2, 'two products added to the catalogue');
    const other = await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Second supplier' } });
    const second = await api(baseUrl, `/api/vendors/${other.data.vendor.id}/catalog/import`, { method: 'POST', headers: O, body: { rows } });
    assertEqualOrThrow(second.data.result.added, 2, 'the same products added for a second vendor');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) n FROM supplies').get() as { n: number }).n, before, 'importing catalogues creates no ingredients');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) n FROM vendor_catalog_items WHERE supply_id IS NOT NULL').get() as { n: number }).n, 0, 'nothing is linked without confirmation');

    const ev01 = db.prepare(`SELECT id FROM vendor_catalog_items WHERE vendor_id = ? AND code = 'EV01'`).get(chhay.id) as { id: string };
    const linked = await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${ev01.id}/link`, { method: 'POST', headers: O, body: { supply_id: olive.id } });
    assertOrThrow(linked.status < 300, 'linking after confirmation works');
    const vendorLink = db.prepare('SELECT vendor_sku FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(olive.id, chhay.id) as { vendor_sku: string | null };
    assertEqualOrThrow(vendorLink.vendor_sku, 'EV01', 'the vendor code is kept on the vendor link');
    assertEqualOrThrow((db.prepare('SELECT sku FROM supplies WHERE id = ?').get(olive.id) as { sku: string }).sku, 'OUR-OIL', 'our own SKU does not change when linking');
    const blank = createSupply(db, { name: 'Red wine vinegar', baseUnit: 'ml', stockQuantity: 0, actorUserId: ownerId });
    const am07row = db.prepare(`SELECT id FROM vendor_catalog_items WHERE vendor_id = ? AND code = 'AM07'`).get(chhay.id) as { id: string };
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${am07row.id}/link`, { method: 'POST', headers: O, body: { supply_id: blank.id } });
    assertEqualOrThrow((db.prepare('SELECT sku FROM supplies WHERE id = ?').get(blank.id) as { sku: string | null }).sku, null, 'an empty SKU stays empty: the vendor code is not copied into it');
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${am07row.id}/unlink`, { method: 'POST', headers: O, body: {} });
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${ev01.id}/unlink`, { method: 'POST', headers: O, body: {} });
    const again = (await api(baseUrl, `/api/vendors/${chhay.id}/catalog/suggestions`, { headers: O })).data.suggestions;
    const ev01Again = again.find((x: any) => x.item_code === 'EV01');
    assertOrThrow(ev01Again.kind === 'sure' && ev01Again.reason === 'vendor code' && ev01Again.supply_id === olive.id, 'Sure match: this vendor\'s code was linked to Olive oil before');
    const otherSuggest = (await api(baseUrl, `/api/vendors/${other.data.vendor.id}/catalog/suggestions`, { headers: O })).data.suggestions;
    assertOrThrow(otherSuggest.find((x: any) => x.item_code === 'EV01').kind !== 'sure', 'another vendor using the same code is not a Sure match');
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${ev01.id}/link`, { method: 'POST', headers: O, body: { supply_id: olive.id } });

    const repriced = await api(baseUrl, `/api/vendors/${chhay.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [{ ...rows[0], Price: 14 }, rows[1]] } });
    assertOrThrow(repriced.data.result.updated === 1 && repriced.data.result.unchanged === 1, 'a new price list updates only the changed product');
    const history = await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${ev01.id}/prices`, { headers: O });
    assertOrThrow(history.data.history.length === 1 && history.data.history[0].old_price === 13.5 && history.data.history[0].new_price === 14, 'the price change is kept in history');
    const am07 = db.prepare(`SELECT id FROM vendor_catalog_items WHERE vendor_id = ? AND code = 'AM07'`).get(chhay.id) as { id: string };
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${am07.id}/prices`, { headers: O })).data.history.length, 0, 'an unchanged price adds no history');

    console.log('\n─── bills on credit ───');
    const wine = createSupply(db, { name: 'House red', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const order = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: M, body: { vendor_id: chhay.id, lines: [{ supply_id: wine.id, quantity: 6 }] } })).data.order;
    const line = order.lines[0];
    const received = await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, {
      method: 'POST', headers: M,
      body: {
        vendor_id: chhay.id, lines: [{ line_id: line.id, received_quantity: 6, price_minor: 4050, currency: 'USD' }],
        vendor_invoice_number: 'INV-0421', vendor_invoice_date: '2026-12-02', delivery_note_number: 'DN-77', delivered_by: 'Chhay',
      },
    });
    assertEqualOrThrow(received.status, 200, 'received on credit');
    const bill = received.data.order;
    assertOrThrow(bill.vendor_invoice_number === 'INV-0421' && bill.vendor_invoice_date === '2026-12-02', 'invoice number and date saved');
    assertOrThrow(bill.delivery_note_number === 'DN-77' && bill.delivered_by === 'Chhay', 'delivery note and who delivered saved');
    assertEqualOrThrow(bill.payment_status, 'unpaid', 'not paid at delivery: unpaid');
    assertEqualOrThrow(bill.due_date, '2026-12-09', 'due 7 days after the invoice date');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, { method: 'POST', headers: M, body: { vendor_invoice_date: '02/12/2026' } })).status, 409, 'cannot receive twice');

    const owed = await api(baseUrl, `/api/purchasing/bills/unpaid?vendor_id=${chhay.id}`, { headers: M });
    assertOrThrow(owed.data.bills.length === 1 && owed.data.bills[0].vendor_invoice_number === 'INV-0421', 'the bill shows in what we owe');

    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/pay`, { method: 'POST', headers: M, body: {} })).status, 400, 'paying needs a method');
    const paid = await api(baseUrl, `/api/purchasing/orders/${order.id}/pay`, { method: 'POST', headers: M, body: { paid_with: 'other' } });
    assertOrThrow(paid.data.order.payment_status === 'paid' && paid.data.order.paid_at && paid.data.order.paid_by === 'mgr-1', 'paid later: status, time and who paid saved');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/pay`, { method: 'POST', headers: M, body: { paid_with: 'other' } })).status, 409, 'a bill is paid once');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/bills/unpaid', { headers: M })).data.bills.length, 0, 'nothing owed after paying');

    console.log('\n─── paid on delivery ───');
    const order2 = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: M, body: { vendor_id: chhay.id, lines: [{ supply_id: wine.id, quantity: 2 }] } })).data.order;
    const cod = await api(baseUrl, `/api/purchasing/orders/${order2.id}/receive`, {
      method: 'POST', headers: M, body: { vendor_id: chhay.id, lines: [{ line_id: order2.lines[0].id, received_quantity: 2, price_minor: 1350, currency: 'USD' }], paid_with: 'other' },
    });
    assertOrThrow(cod.data.order.payment_status === 'paid' && cod.data.order.due_date === null, 'paid at delivery: paid, no due date');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order2.id}/pay`, { method: 'POST', headers: M, body: { paid_with: 'other' } })).status, 409, 'already paid at delivery');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order2.id}/receive`, { method: 'POST', headers: M, body: {} })).status, 409, 'cannot receive again');

    console.log('\nVendor terms and payments: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
