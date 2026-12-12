/**
 * Live order link for vendors: we make a 7-day link, the vendor opens it without a
 * login, ticks lines, changes amounts or prices (ours are kept beside theirs), adds an
 * invoice number and presses Ready to deliver. The link dies on receive, cancel,
 * expiry or when a newer link is made.
 *
 * Run: node tests/run-electron-node-test.cjs tests/vendor-order-link.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-vendor-order-link-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const request = require('supertest');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { rateLimit: expressRateLimit } = require('express-rate-limit');
const { requireAuth } = require('../main/server');
const { vendorRoutes } = require('../main/routes/vendors');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { vendorOrderRoutes } = require('../main/routes/vendor-order');
const { createSupply } = require('../main/services/supplies');

async function main(): Promise<void> {
  console.log('Vendor order link');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  // The public page goes through the real auth middleware, like production.
  const publicApp = express();
  publicApp.use(express.json());
  publicApp.use(expressRateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: true, legacyHeaders: false }));
  publicApp.use(requireAuth);
  publicApp.use('/api/vendor-order', vendorOrderRoutes);
  publicApp.get('/api/other', (_req: unknown, res: { json: (v: unknown) => void }) => res.json({ ok: true }));
  try {
    const kb = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Khmer Beverages', payment_terms_days: 30 } })).data.vendor;
    assertEqualOrThrow(kb.language, null, 'new vendor: no language set (the page shows Khmer)');
    const draught = createSupply(db, { name: 'Draught keg', nameKm: 'ស្រាបៀរ ស្រស់', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const cans = createSupply(db, { name: 'Cambodia Can', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const pint = createSupply(db, { name: 'Pint 330ml', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const order = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: kb.id, lines: [
      { supply_id: draught.id, quantity: 10, price_minor: 3000, currency: 'USD' },
      { supply_id: cans.id, quantity: 10, price_minor: 810, currency: 'USD' },
      { supply_id: pint.id, quantity: 7, price_minor: 1550, currency: 'USD' },
    ] } })).data.order;

    console.log('\n─── making the link ───');
    const noVendor = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { lines: [{ supply_id: cans.id, quantity: 1 }] } })).data.order;
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${noVendor.id}/vendor-link`, { method: 'POST', headers: O })).status, 400, 'an order without a vendor cannot get a link');
    const made = await api(baseUrl, `/api/purchasing/orders/${order.id}/vendor-link`, { method: 'POST', headers: O });
    assertEqualOrThrow(made.status, 201, 'link made');
    const token = new URLSearchParams(made.data.path.split('?')[1]).get('t') as string;
    assertOrThrow(made.data.path.startsWith('/vendor-order?t=') && token.length >= 16, 'path is /vendor-order?t=<16+ character token>');
    const days = (Date.parse(made.data.expires_at) - Date.now()) / 86400000;
    assertOrThrow(days > 6.9 && days <= 7, 'expires in 7 days');
    assertEqualOrThrow(made.data.order.status, 'ordered', 'draft becomes Ordered when the link is made');
    const stored = db.prepare('SELECT token_hash FROM purchase_vendor_links WHERE order_id = ?').get(order.id) as any;
    assertOrThrow(stored.token_hash !== token && stored.token_hash.length === 64, 'only a hash of the token is stored');

    console.log('\n─── the vendor opens it (no login) ───');
    assertEqualOrThrow((await request(publicApp).get('/api/other')).status, 401, 'other API paths still need a login');
    assertEqualOrThrow((await request(publicApp).get('/api/vendor-order/extra').query({ t: token })).status, 401, 'only the exact vendor-order path is open');
    assertEqualOrThrow((await request(publicApp).get('/api/vendor-order').query({ t: 'x'.repeat(43) })).status, 404, 'wrong token: not found');
    const view = await request(publicApp).get('/api/vendor-order').query({ t: token });
    assertEqualOrThrow(view.status, 200, 'vendor opens the order without a login');
    const v = view.body.order;
    assertOrThrow(v.vendor_name === 'Khmer Beverages' && v.number === order.number && v.lines.length === 3, 'vendor sees their name, the order number and 3 lines');
    assertEqualOrThrow(v.language, 'km', 'page language: Khmer by default');
    assertEqualOrThrow(v.terms_days, 30, 'payment terms shown');
    assertEqualOrThrow(v.lines[0].name_km, 'ស្រាបៀរ ស្រស់', 'Khmer item name shown');
    assertOrThrow(!('supply_id' in v.lines[0]) && !('created_by' in v), 'no internal ids or staff details in the vendor view');
    assertOrThrow(Boolean((db.prepare('SELECT opened_at FROM purchase_vendor_links WHERE order_id = ?').get(order.id) as any).opened_at), 'first open is recorded');

    console.log('\n─── the vendor answers ───');
    const [lDraught, lCans, lPint] = v.lines;
    const answered = await request(publicApp).post('/api/vendor-order').send({ t: token, invoice_number: 'SI260060095', lines: [
      { id: lDraught.id, ok: true, quantity: 10 },
      { id: lCans.id, ok: true, quantity: 12, price_minor: 780 },
      { id: lPint.id, ok: false },
    ] });
    assertEqualOrThrow(answered.status, 200, 'answer saved');
    const a = answered.body.order;
    assertOrThrow(a.lines[0].vendor_answer === 'have' && a.lines[0].vendor_quantity === null && a.lines[0].vendor_price_minor === null, 'unchanged line: have, nothing stored');
    assertOrThrow(a.lines[1].vendor_answer === 'changed' && a.lines[1].vendor_quantity === 12 && a.lines[1].vendor_price_minor === 780, 'changed line keeps the vendor amount and price');
    assertOrThrow(a.lines[1].quantity === 10 && a.lines[1].price_minor === 810, 'our amount and price stay as they were (shown crossed out)');
    assertEqualOrThrow(a.lines[2].vendor_answer, 'unavailable', 'unticked line: unavailable');
    assertEqualOrThrow(a.invoice_number, 'SI260060095', 'vendor invoice number saved');
    assertEqualOrThrow(a.ready_at, null, 'not ready yet');
    const otherOrder = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: kb.id, lines: [{ supply_id: cans.id, quantity: 1 }] } })).data.order;
    const foreign = await request(publicApp).post('/api/vendor-order').send({ t: token, lines: [{ id: otherOrder.lines[0].id, ok: true }] });
    assertEqualOrThrow(foreign.status, 400, 'a line from another order is refused');
    assertEqualOrThrow((await request(publicApp).post('/api/vendor-order').send({ t: token, lines: [{ id: lCans.id, ok: true, quantity: 0 }] })).status, 400, 'amount 0 refused');
    assertEqualOrThrow((await request(publicApp).post('/api/vendor-order').send({ t: token, lines: [{ id: lCans.id, ok: true, price_minor: -5 }] })).status, 400, 'negative price refused');

    const ready = await request(publicApp).post('/api/vendor-order').send({ t: token, ready: true, lines: [
      { id: lDraught.id, ok: true, quantity: 10 }, { id: lCans.id, ok: true, quantity: 12, price_minor: 780 }, { id: lPint.id, ok: false },
    ] });
    assertOrThrow(ready.status === 200 && Boolean(ready.body.order.ready_at), 'Ready to deliver recorded');
    const noPrice = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: kb.id, lines: [{ description: 'Ice', quantity: 2, unit: 'each' }] } })).data.order;
    if (noPrice?.lines?.length) {
      const tok2 = new URLSearchParams((await api(baseUrl, `/api/purchasing/orders/${noPrice.id}/vendor-link`, { method: 'POST', headers: O })).data.path.split('?')[1]).get('t');
      const refused = await request(publicApp).post('/api/vendor-order').send({ t: tok2, ready: true, lines: [{ id: noPrice.lines[0].id, ok: true, quantity: 2 }] });
      assertEqualOrThrow(refused.status, 400, 'Send with a ticked item and no price at all: the supplier must confirm a price');
    }
    const ours = await api(baseUrl, `/api/purchasing/orders/${order.id}`, { headers: O });
    assertEqualOrThrow(ours.data.order.status, 'confirmed', 'our side: order is Confirmed');
    assertEqualOrThrow(ours.data.order.vendor_invoice_number, 'SI260060095', 'our side: invoice number from the vendor');
    assertOrThrow(ours.data.vendor_link.live && Boolean(ours.data.vendor_link.opened_at) && Boolean(ours.data.vendor_link.ready_at), 'our side: link seen and ready');
    assertEqualOrThrow(ours.data.order.lines[1].vendor_price_minor, 780, 'our side: vendor price beside ours');

    console.log('\n─── when the link stops working ───');
    const again = await api(baseUrl, `/api/purchasing/orders/${order.id}/vendor-link`, { method: 'POST', headers: O });
    const token2 = new URLSearchParams(again.data.path.split('?')[1]).get('t') as string;
    assertEqualOrThrow((await request(publicApp).get('/api/vendor-order').query({ t: token })).status, 410, 'older link stops when a new one is made');
    assertEqualOrThrow((await request(publicApp).get('/api/vendor-order').query({ t: token2 })).status, 200, 'newest link works');
    db.prepare("UPDATE purchase_vendor_links SET expires_at = '2000-01-01T00:00:00.000Z' WHERE order_id = ? AND revoked_at IS NULL").run(order.id);
    const expired = await request(publicApp).get('/api/vendor-order').query({ t: token2 });
    assertOrThrow(expired.status === 410 && /expired/i.test(expired.body.error), 'expired after 7 days');
    const link3 = await api(baseUrl, `/api/purchasing/orders/${otherOrder.id}/vendor-link`, { method: 'POST', headers: O });
    const token3 = new URLSearchParams(link3.data.path.split('?')[1]).get('t') as string;
    await api(baseUrl, `/api/purchasing/orders/${otherOrder.id}/cancel`, { method: 'POST', headers: O });
    assertEqualOrThrow((await request(publicApp).get('/api/vendor-order').query({ t: token3 })).status, 410, 'cancelled order: link stops');

    console.log('\n─── vendor language ───');
    const en = await api(baseUrl, `/api/vendors/${kb.id}`, { method: 'PUT', headers: O, body: { language: 'en' } });
    assertEqualOrThrow(en.data.vendor.language, 'en', 'vendor set to English');
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/${kb.id}`, { method: 'PUT', headers: O, body: { language: 'fr' } })).status, 400, 'unknown language refused');
    const keep = await api(baseUrl, `/api/vendors/${kb.id}`, { method: 'PUT', headers: O, body: { notes: 'x' } });
    assertEqualOrThrow(keep.data.vendor.language, 'en', 'other edits keep the language');

    console.log('\n─── supplier catalogue: their code, name and pack on the order; our cost only moves on Receive ───');
    const veng = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Veng food supplier' } })).data.vendor;
    const bacon = createSupply(db, { name: 'Bacon', nameKm: 'បេកុន', baseUnit: 'kg', stockQuantity: 1, unitCost: 12, actorUserId: ownerId });
    db.prepare("UPDATE supplies SET product_number = 'S0031' WHERE id = ?").run(bacon.id);
    const fries = createSupply(db, { name: 'French Fries', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    const imported = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', headers: O, body: { vendor_id: veng.id, dry_run: false, rows: [
      { code: '', barcode: '8936045451076', name: 'NGP SMOKED BACON, 500G', packing: '1x500G', pack_size: 1, box_price: 6.45 },
      { code: '', barcode: '6959973700742', name: 'SNOWPEAK STRAIGHT CUT FRENCH FRIES, 2KG', packing: '6x2Kg', pack_size: 6, box_price: 30 },
    ] } });
    assertEqualOrThrow(imported.status, 200, 'the supplier catalogue uploads');
    const items = (await api(baseUrl, `/api/vendors/${veng.id}/catalog`, { headers: O })).data.items;
    const baconItem = items.find((x: any) => x.barcode === '8936045451076');
    assertOrThrow(Boolean(baconItem) && baconItem.supply_id === null, 'uploading never links by itself');
    const costBefore = (db.prepare('SELECT unit_cost FROM supplies WHERE id = ?').get(bacon.id) as any).unit_cost;
    const linked = await api(baseUrl, `/api/vendors/${veng.id}/catalog/link-many`, { method: 'POST', headers: O, body: { links: [{ item_id: baconItem.id, supply_id: bacon.id }] } });
    assertEqualOrThrow(linked.status, 200, 'linking the bacon (ticked by a person) works');
    const after = db.prepare('SELECT name, name_km, unit_cost, product_number FROM supplies WHERE id = ?').get(bacon.id) as any;
    assertOrThrow(after.name === 'Bacon' && after.name_km === 'បេកុន' && after.product_number === 'S0031', 'our name, Khmer and number are kept');
    assertEqualOrThrow(after.unit_cost, costBefore, 'linking a supplier does not change what bacon costs');
    const holds = (db.prepare('SELECT holds_quantity FROM vendor_catalog_items WHERE id = ?').get(baconItem.id) as any).holds_quantity;
    assertEqualOrThrow(holds, 0.5, "their 500 g pack is 0.5 kg of our bacon");
    const po = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: veng.id, lines: [
      { supply_id: bacon.id, quantity: 2, unit: 'kg' }, { supply_id: fries.id, quantity: 12, unit: 'kg' },
    ] } })).data.order;
    const sent = await api(baseUrl, `/api/purchasing/orders/${po.id}/vendor-link`, { method: 'POST', headers: O });
    const baconLine = sent.data.message_lines.find((l: any) => l.our_name === 'Bacon');
    assertOrThrow(baconLine.packs === 4 && baconLine.code === '8936045451076' && baconLine.name === 'NGP SMOKED BACON, 500G' && baconLine.packing === '1x500G' && baconLine.our_number === 'S0031',
      'the message line has their code, name and pack (2 kg = 4 packs of 500 g), and our number');
    const friesLine = sent.data.message_lines.find((l: any) => l.our_name === 'French Fries');
    assertOrThrow(friesLine.code === null && friesLine.name === 'French Fries', 'an item not linked to their catalogue stays as before');
    const vtoken = new URLSearchParams(sent.data.path.split('?')[1]).get('t') as string;
    const vview = (await request(publicApp).get('/api/vendor-order').query({ t: vtoken })).body.order;
    assertOrThrow(vview.lines.some((l: any) => l.code === '8936045451076' && l.packing === '1x500G'), "the supplier's page shows their code and pack");
    assertEqualOrThrow((db.prepare('SELECT unit_cost FROM supplies WHERE id = ?').get(bacon.id) as any).unit_cost, costBefore, 'sending an order does not change the cost either');

    console.log('\nvendor-order-link: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
