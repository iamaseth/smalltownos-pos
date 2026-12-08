/**
 * Purchasing pages (read-only views): vendor list with what we owe, one vendor's
 * profile, every vendor's catalogue in one list, and the order list's payment filter.
 *
 * Run: node tests/run-electron-node-test.cjs tests/purchasing-pages.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchasing-pages-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { vendorRoutes } = require('../main/routes/vendors');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { createSupply } = require('../main/services/supplies');

async function main(): Promise<void> {
  console.log('Purchasing pages');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    const chhay = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Chhay', payment_terms_days: 7, price_tier: 'offer' } })).data.vendor;
    const other = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Lucky Market' } })).data.vendor;
    const rows = [
      { 'Product code': 'EV01', 'Product name': 'Extra Virgin Olive Oil 1L PET', Packing: '1L', Price: 13.5 },
      { 'Product code': 'AM07', 'Product name': 'AMELASIO Syrah 2020', Packing: '75cl', Price: 6.75 },
    ];
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/import`, { method: 'POST', headers: O, body: { rows } });
    await api(baseUrl, `/api/vendors/${other.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [{ code: 'OIL-1', name: 'Olive oil 1 litre', price: 12 }] } });

    console.log('\n─── all catalogues ───');
    const all = (await api(baseUrl, '/api/vendors/catalog/all', { headers: O })).data.items;
    assertEqualOrThrow(all.length, 3, 'every vendor\'s products in one list');
    assertOrThrow(all.every((i: any) => i.match_status === 'not_linked' && i.price_per_base_unit === null), 'nothing linked yet: no price per base unit');
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/catalog/all?vendor_id=${other.id}`, { headers: O })).data.items.length, 1, 'filter by vendor');
    assertEqualOrThrow((await api(baseUrl, '/api/vendors/catalog/all?q=olive', { headers: O })).data.items.length, 2, 'search by product across vendors');
    const oil = createSupply(db, { name: 'Olive oil', baseUnit: 'ml', stockQuantity: 0, actorUserId: ownerId });
    const ev01 = all.find((i: any) => i.code === 'EV01');
    await api(baseUrl, `/api/vendors/${chhay.id}/catalog/${ev01.id}/link`, { method: 'POST', headers: O, body: { supply_id: oil.id, holds: 1000 } });
    const linked = (await api(baseUrl, '/api/vendors/catalog/all?status=linked', { headers: O })).data.items;
    assertOrThrow(linked.length === 1 && linked[0].supply_name === 'Olive oil' && linked[0].vendor_name === 'Chhay', 'filter linked: shows the ingredient and vendor');
    assertEqualOrThrow(linked[0].price_per_base_unit, 0.0135, 'price per base unit = $13.50 / 1000 ml');
    assertEqualOrThrow((await api(baseUrl, '/api/vendors/catalog/all?status=not_linked', { headers: O })).data.items.length, 2, 'filter not linked');
    assertEqualOrThrow((db.prepare("SELECT COUNT(*) n FROM supplies").get() as any).n, 1, 'the views create no ingredients');

    console.log('\n─── orders and what we owe ───');
    const wine = createSupply(db, { name: 'House red', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const order = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: chhay.id, lines: [{ supply_id: wine.id, quantity: 6 }] } })).data.order;
    await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, { method: 'POST', headers: O, body: { vendor_id: chhay.id, lines: [{ line_id: order.lines[0].id, received_quantity: 6, price_minor: 4050, currency: 'USD' }], vendor_invoice_number: 'INV-1', vendor_invoice_date: '2026-01-01' } });
    const order2 = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: chhay.id, lines: [{ supply_id: wine.id, quantity: 2 }] } })).data.order;
    await api(baseUrl, `/api/purchasing/orders/${order2.id}/receive`, { method: 'POST', headers: O, body: { vendor_id: chhay.id, lines: [{ line_id: order2.lines[0].id, received_quantity: 2, price_minor: 1350, currency: 'USD' }], paid_with: 'other' } });

    const overview = (await api(baseUrl, '/api/vendors/overview', { headers: O })).data.vendors;
    const c = overview.find((v: any) => v.id === chhay.id);
    assertOrThrow(c.listing_count === 2 && c.linked_count === 1, 'vendor list: catalogue listings and how many linked');
    assertOrThrow(c.order_count === 2 && c.unpaid_count === 1 && c.owed_usd_cents === 4050, 'vendor list: orders and what we owe');
    assertEqualOrThrow(c.overdue_count, 1, 'a bill due in January is overdue');
    assertEqualOrThrow(c.payment_terms_days, 7, 'vendor list shows credit days');

    const profile = (await api(baseUrl, `/api/vendors/${chhay.id}/profile`, { headers: O })).data;
    assertOrThrow(profile.vendor.name === 'Chhay' && profile.listings.length === 2, 'profile: contact and catalogue');
    assertOrThrow(profile.orders.length === 2 && profile.orders.some((o: any) => o.vendor_invoice_number === 'INV-1' && o.payment_status === 'unpaid'), 'profile: purchase history with invoice numbers');
    assertOrThrow(profile.payments.length === 1 && profile.payments[0].total_usd_cents === 1350, 'profile: payment history');
    assertEqualOrThrow((await api(baseUrl, '/api/vendors/ven_missing/profile', { headers: O })).status, 404, 'unknown vendor is a 404');

    const unpaid = (await api(baseUrl, '/api/purchasing/orders?payment=unpaid', { headers: O })).data.orders;
    assertOrThrow(unpaid.length === 1 && unpaid[0].vendor_invoice_number === 'INV-1' && unpaid[0].due_date === '2026-01-08', 'order list: unpaid filter with invoice and due date');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/orders?payment=overdue', { headers: O })).data.orders.length, 1, 'order list: overdue filter');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/orders?payment=paid', { headers: O })).data.orders.length, 1, 'order list: paid filter');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders?vendor_id=${other.id}`, { headers: O })).data.orders.length, 0, 'order list: filter by vendor');

    console.log('\n─── Khmer names ───');
    const km = await api(baseUrl, `/api/vendors/${other.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [
      { 'Product name': 'Lime', 'Khmer name': 'ក្រូចឆ្មា', Packing: 'kg', Price: 1.5 },
      { 'Product name': 'Peanuts', 'Khmer name': 'សណ្ដែកដី', Packing: 'kg', Price: 2 },
    ] } });
    assertEqualOrThrow(km.data.result.added, 2, 'English and Khmer columns import as one product each');
    const lime = (await api(baseUrl, '/api/vendors/catalog/all?q=ក្រូចឆ្មា', { headers: O })).data.items;
    assertOrThrow(lime.length === 1 && lime[0].name === 'Lime' && lime[0].name_km === 'ក្រូចឆ្មា', 'Khmer name saved separately and searchable');
    await api(baseUrl, `/api/vendors/${other.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [{ 'Product name': 'Lime', Packing: 'kg', Price: 1.6 }] } });
    assertEqualOrThrow((db.prepare("SELECT name_km FROM vendor_catalog_items WHERE name = 'Lime'").get() as any).name_km, 'ក្រូចឆ្មា', 'a price list without Khmer keeps the Khmer name');
    const peanuts = (await api(baseUrl, '/api/vendors/catalog/all?q=Peanuts', { headers: O })).data.items[0];
    const added = await api(baseUrl, `/api/vendors/${other.id}/catalog/${peanuts.id}/link`, { method: 'POST', headers: O, body: { create: true } });
    assertOrThrow(added.status < 300, 'Add new creates the ingredient');
    assertEqualOrThrow((db.prepare("SELECT name_km FROM supplies WHERE name = 'Peanuts'").get() as any).name_km, 'សណ្ដែកដី', 'a new ingredient gets the Khmer name');
    const oilKm = (db.prepare('SELECT name_km FROM supplies WHERE id = ?').get(oil.id) as any).name_km;
    assertEqualOrThrow(oilKm, null, 'linking never changes an existing ingredient\'s Khmer name');

    console.log('\nPurchasing pages: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
