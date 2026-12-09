/**
 * BackStreet deliveries: the supplier adds an invoice photo or link (and marks items not available);
 * the kitchen counts what arrived at the door; the manager receives from that count.
 * Run: node tests/run-electron-node-test.cjs tests/purchase-delivery.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchase-delivery-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { rateLimit: expressRateLimit } = require('express-rate-limit');
const { requireAuth } = require('../main/server');
const { vendorRoutes } = require('../main/routes/vendors');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { vendorOrderRoutes } = require('../main/routes/vendor-order');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

function seedRoleUser(db: any, id: string, role: string, pin?: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}
const stock = (db: any, id: string) => Number(db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(id).stock_quantity);

async function main(): Promise<void> {
  console.log('Purchase deliveries');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  const K = seedRoleUser(db, 'cook', 'server');
  const W = seedRoleUser(db, 'waiter', 'server', '1111');
  seedRoleUser(db, 'cashier1', 'cashier', '4321');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('cook', 'purchasing.order', 'allow', ?)`).run(ownerId);
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  const publicApp = express();
  publicApp.use(express.json({ limit: '10mb' }));
  publicApp.use(expressRateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: true, legacyHeaders: false }));
  publicApp.use(requireAuth);
  publicApp.use('/api/vendor-order', vendorOrderRoutes);
  try {
    const sok = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Sok Meat' } })).data.vendor;
    const beef = createSupply(db, { name: 'Cambodian beef', nameKm: 'សាច់គោខ្មែរ', baseUnit: 'kg', stockQuantity: 1, actorUserId: ownerId });
    const pork = createSupply(db, { name: 'Pork', nameKm: 'សាច់ជ្រូក', baseUnit: 'kg', stockQuantity: 2, actorUserId: ownerId });
    const ribs = createSupply(db, { name: 'Pork ribs', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    const order = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: sok.id, lines: [
      { supply_id: beef.id, quantity: 5, unit: 'kg', price_minor: 900, currency: 'USD' },
      { supply_id: pork.id, quantity: 3, unit: 'kg', price_minor: 600, currency: 'USD' },
      { supply_id: ribs.id, quantity: 2, unit: 'kg', price_minor: 700, currency: 'USD' },
    ] } })).data.order;
    const made = await api(baseUrl, `/api/purchasing/orders/${order.id}/vendor-link`, { method: 'POST', headers: O });
    const t = new URLSearchParams(made.data.path.split('?')[1]).get('t') as string;
    const [lBeef, lPork, lRibs] = order.lines;

    console.log('\n─── supplier: not available, invoice photo and link ───');
    const answer = (extra: Record<string, unknown>) => request(publicApp).post('/api/vendor-order').send({
      t, lines: [{ id: lBeef.id, ok: true, quantity: 4 }, { id: lPork.id, ok: true }, { id: lRibs.id, ok: false }], ...extra,
    });
    assertEqualOrThrow((await answer({ invoice_url: 'javascript:alert(1)' })).status, 400, 'only http(s) links');
    assertEqualOrThrow((await answer({ invoice_url: 'https://user:pw@evil.example/x' })).status, 400, 'no links with a password in them');
    assertEqualOrThrow((await answer({ invoice_photo: 'data:text/html;base64,PGgxPg==' })).status, 400, 'only image photos');
    assertEqualOrThrow((await answer({ invoice_photo: 'data:image/jpeg;base64,' + 'A'.repeat(2_100_000) })).status, 400, 'too-big photo refused');
    assertEqualOrThrow(Number(db.prepare('SELECT COUNT(*) AS n FROM purchase_order_invoices').get().n), 0, 'nothing saved from refused answers');
    const ok = await answer({ invoice_photo: PHOTO, invoice_url: 'https://drive.google.com/file/d/abc/view', ready: true });
    assertEqualOrThrow(ok.status, 200, 'answer with photo and link saved');
    assertOrThrow(ok.body.order.invoices.length === 2 && ok.body.order.invoices.some((i: any) => i.kind === 'link' && i.host === 'drive.google.com'), 'supplier sees their photo and link');
    await answer({ invoice_url: 'https://drive.google.com/file/d/abc/view' });
    assertEqualOrThrow(Number(db.prepare('SELECT COUNT(*) AS n FROM purchase_order_invoices').get().n), 2, 'saving again does not add the same link twice');

    console.log('\n─── kitchen at the door ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/door', { headers: W })).status, 403, 'a waiter without Purchasing cannot see deliveries');
    const door = (await api(baseUrl, '/api/purchasing/door', { headers: K })).data.orders;
    const d = door.find((o: any) => o.id === order.id);
    assertOrThrow(d && d.vendor_name === 'Sok Meat' && d.ready_at && d.invoices === 2 && d.door_checked_at === null, 'kitchen sees the delivery, marked ready, with 2 invoice items');
    const exp = Object.fromEntries(d.lines.map((l: any) => [l.name, l.expected]));
    assertOrThrow(exp['Cambodian beef'] === 4 && exp['Pork'] === 3 && exp['Pork ribs'] === 0 && d.lines.find((l: any) => l.name === 'Pork ribs').not_available, 'expects what the supplier said: beef 4 (changed), pork 3, ribs not available');
    assertOrThrow(d.lines.find((l: any) => l.name === 'Cambodian beef').name_km === 'សាច់គោខ្មែរ', 'Khmer names for the kitchen');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/door/${order.id}`, { method: 'POST', headers: K, body: { lines: [{ id: 999999, quantity: 1 }] } })).status, 400, 'a line from another order is refused');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/door/${order.id}`, { method: 'POST', headers: K, body: { lines: [{ id: lBeef.id, quantity: -1 }] } })).status, 400, 'no negative amounts');
    const beforeBeef = stock(db, beef.id);
    const counted = await api(baseUrl, `/api/purchasing/door/${order.id}`, { method: 'POST', headers: K, body: { lines: [{ id: lBeef.id, quantity: 3.5 }, { id: lPork.id, quantity: 3 }], photo: PHOTO, goods_photos: [PHOTO, PHOTO] } });
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/door/${order.id}`, { method: 'POST', headers: K, body: { lines: [{ id: lBeef.id, quantity: 1 }], goods_photos: [PHOTO, PHOTO, PHOTO, PHOTO] } })).status, 400, 'at most 3 photos of what arrived');
    assertEqualOrThrow(counted.status, 200, 'door check saved');
    assertOrThrow(counted.data.order.door_checked_by_name === 'cook' && counted.data.order.invoices === 3, 'checked by cook; the door photo is the 3rd invoice item');
    const c = Object.fromEntries(counted.data.order.lines.map((l: any) => [l.name, l.counted]));
    assertOrThrow(c['Cambodian beef'] === 3.5 && c['Pork'] === 3 && c['Pork ribs'] === 0, 'counts kept; a line not sent counts as 0');
    assertEqualOrThrow(stock(db, beef.id), beforeBeef, 'the door check does not change stock (the manager receives)');
    assertEqualOrThrow(db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(order.id).status, 'confirmed', 'order still waiting for the manager');

    console.log('\n─── manager ───');
    const view = (await api(baseUrl, `/api/purchasing/orders/${order.id}`, { headers: O })).data;
    assertOrThrow(view.door && view.door.by_name === 'cook' && view.invoices.length === 5, 'manager sees who counted, 3 invoice items and 2 photos of what arrived');
    assertEqualOrThrow(view.invoices.filter((i: any) => i.kind === 'goods' && i.source === 'door' && i.has_photo).length, 2, 'the 2 proof photos are marked as photos of what arrived');
    assertOrThrow(view.order.lines.find((l: any) => l.id === lBeef.id).door_quantity === 3.5, 'and the kitchen’s count per line');
    const photoId = view.invoices.find((i: any) => i.source === 'door' && i.kind === 'invoice').id;
    const photo = await api(baseUrl, `/api/purchasing/orders/${order.id}/invoices/${photoId}`, { headers: K });
    assertOrThrow(photo.status === 200 && photo.data.photo === PHOTO, 'the invoice photo opens (kitchen and manager)');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/invoices/${photoId}`, { headers: W })).status, 403, 'not for someone without Purchasing');
    const linkRow = view.invoices.find((i: any) => i.url);
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/invoices/${linkRow.id}`, { headers: O })).status, 404, 'a link has no photo to fetch (we never open links)');
    const received = await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, { method: 'POST', headers: O, body: { paid_with: 'other', lines: [
      { line_id: lBeef.id, received_quantity: 3.5, unit: 'kg' }, { line_id: lPork.id, received_quantity: 3, unit: 'kg' }, { line_id: lRibs.id, received_quantity: 0, unit: 'kg' },
    ] } });
    assertEqualOrThrow(received.status, 200, 'manager receives from the kitchen’s count');
    assertEqualOrThrow(stock(db, beef.id), beforeBeef + 3.5, 'stock goes up by what arrived');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/door/${order.id}`, { method: 'POST', headers: K, body: { lines: [{ id: lBeef.id, quantity: 1 }] } })).status, 409, 'no door check after it is received');
    assertOrThrow(!(await api(baseUrl, '/api/purchasing/door', { headers: K })).data.orders.some((o: any) => o.id === order.id), 'received orders leave the door list');
    console.log('\n─── paid at the door from the till ───');
    const o2 = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: sok.id, lines: [{ supply_id: pork.id, quantity: 2, unit: 'kg', price_minor: 600, currency: 'USD' }] } })).data.order;
    await api(baseUrl, `/api/purchasing/orders/${o2.id}/ordered`, { method: 'POST', headers: O, body: { sent_via: 'telegram' } });
    const pay = (body: Record<string, unknown>) => api(baseUrl, `/api/purchasing/door/${o2.id}/pay`, { method: 'POST', headers: K, body: { usd_cents: 1200, photo: PHOTO, pin: '4321', ...body } });
    assertEqualOrThrow((await pay({})).data.code, 'no_shift', 'no shift open → cannot pay from the till (pay later instead)');
    db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES (?, 'Owner', ?, 'open')`).run(ownerId, now());
    const session = db.prepare(`SELECT id FROM cash_sessions WHERE status = 'open'`).get().id;
    assertEqualOrThrow((await pay({ photo: undefined })).status, 400, 'proof photo is required');
    assertEqualOrThrow((await pay({ usd_cents: 0 })).status, 400, 'amount is required');
    assertEqualOrThrow((await pay({ pin: '1111' })).data.code, 'wrong_pin', 'a waiter’s PIN (no cash permission) is refused');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/door/${o2.id}/pay`, { method: 'POST', headers: W, body: { usd_cents: 1200, photo: PHOTO, pin: '4321' } })).status, 403, 'someone without Purchasing cannot use it');
    const movementsBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM cash_drawer_movements').get().n);
    const paid = await pay({});
    assertOrThrow(paid.status === 200 && paid.data.payment.by_name === 'cashier1' && paid.data.payment.usd_cents === 1200, 'paid: $12.00 by cashier1 (found by PIN)');
    const mv = db.prepare('SELECT * FROM cash_drawer_movements ORDER BY id DESC LIMIT 1').get();
    assertOrThrow(mv.movement_type === 'pay_out' && mv.amount_cents === 1200 && mv.cash_session_id === session && mv.created_by === 'cashier1' && /Paid at delivery/.test(mv.reason), 'a pay-out in the open shift, under the cashier');
    assertOrThrow(db.prepare('SELECT COUNT(*) AS n FROM purchase_receipts WHERE session_id = ?').get(session).n === 1, 'with the photo as its receipt (shows in the shift report)');
    assertEqualOrThrow((await pay({})).status, 409, 'cannot pay twice');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${o2.id}/cancel`, { method: 'POST', headers: O, body: {} })).status, 409, 'a paid order cannot be cancelled');
    const arriving = (await api(baseUrl, '/api/purchasing/door', { headers: K })).data.orders.find((o: any) => o.id === o2.id);
    assertOrThrow(arriving.paid && arriving.paid.by_name === 'cashier1', 'the door list shows it is paid');
    await api(baseUrl, `/api/purchasing/door/${o2.id}`, { method: 'POST', headers: K, body: { lines: [{ id: o2.lines[0].id, quantity: 2 }], invoice_number: '  INV 77 ' } });
    const v2 = (await api(baseUrl, `/api/purchasing/orders/${o2.id}`, { headers: O })).data;
    assertOrThrow(v2.door_payment && v2.door_payment.usd_cents === 1200 && v2.order.vendor_invoice_number === 'INV 77', 'manager sees the door payment and the invoice number typed at the door');
    const r2 = await api(baseUrl, `/api/purchasing/orders/${o2.id}/receive`, { method: 'POST', headers: O, body: { paid_with: 'other', lines: [{ line_id: o2.lines[0].id, received_quantity: 2, unit: 'kg' }] } });
    assertEqualOrThrow(r2.status, 200, 'manager receives it');
    assertEqualOrThrow(Number(db.prepare('SELECT COUNT(*) AS n FROM cash_drawer_movements').get().n), movementsBefore + 1, 'receiving does not take the cash again');
    const done = db.prepare('SELECT payment_status, paid_with, paid_by, cash_movement_id, total_usd_cents FROM purchase_orders WHERE id = ?').get(o2.id);
    assertOrThrow(done.payment_status === 'paid' && done.paid_with === 'till' && done.paid_by === 'cashier1' && done.cash_movement_id === mv.id && done.total_usd_cents === 1200, 'stays paid from the till by cashier1, $12.00 (not a bill)');
    console.log('\n─── not paid → accounts payable ───');
    const o3 = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: sok.id, lines: [{ supply_id: beef.id, quantity: 1, unit: 'kg', price_minor: 900, currency: 'USD' }] } })).data.order;
    await api(baseUrl, `/api/purchasing/orders/${o3.id}/ordered`, { method: 'POST', headers: O, body: { sent_via: 'telegram' } });
    await api(baseUrl, `/api/purchasing/orders/${o3.id}/receive`, { method: 'POST', headers: O, body: { lines: [{ line_id: o3.lines[0].id, received_quantity: 1, unit: 'kg' }] } });
    assertEqualOrThrow(db.prepare('SELECT payment_status FROM purchase_orders WHERE id = ?').get(o3.id).payment_status, 'unpaid', 'not paid at the door → an unpaid bill (accounts payable)');
    console.log('\n─── paying a bill later: QR or cash from the till ───');
    const payBill = (id: number, body: Record<string, unknown>, h = O) => api(baseUrl, `/api/purchasing/orders/${id}/pay-bill`, { method: 'POST', headers: h, body });
    assertEqualOrThrow(Number(db.prepare("SELECT COUNT(*) AS n FROM purchase_payments WHERE order_id = ? AND method = 'till'").get(o2.id).n), 1, 'the door payment is kept as a payment record too');
    assertEqualOrThrow((await payBill(o3.id, { method: 'qr', photo: PHOTO }, K)).status, 403, 'kitchen staff (no Receive permission) cannot pay bills');
    assertEqualOrThrow((await payBill(o3.id, { method: 'qr' })).status, 400, 'QR needs the screenshot');
    assertEqualOrThrow((await payBill(o3.id, { method: 'card', photo: PHOTO })).status, 400, 'only QR or till');
    const qr = await payBill(o3.id, { method: 'qr', photo: PHOTO, reference: ' ACL 12345 ' });
    assertOrThrow(qr.status === 200 && qr.data.payment.method === 'qr' && qr.data.payment.status === 'recorded' && qr.data.payment.source === 'manual' && qr.data.payment.reference === 'ACL 12345' && qr.data.payment.usd_cents === 900, 'QR payment recorded ($9.00, reference kept, waiting for the bank to confirm)');
    const b3 = db.prepare('SELECT payment_status, paid_with FROM purchase_orders WHERE id = ?').get(o3.id);
    assertOrThrow(b3.payment_status === 'paid' && b3.paid_with === 'other', 'the bill is paid (not from the till)');
    assertEqualOrThrow((await payBill(o3.id, { method: 'qr', photo: PHOTO })).status, 409, 'cannot pay twice');
    const proof = await api(baseUrl, `/api/purchasing/orders/${o3.id}/payments/${qr.data.payment.id}/photo`, { headers: O });
    assertEqualOrThrow(proof.data.photo, PHOTO, 'the owner can see the screenshot');
    const { confirmPayment } = require('../main/services/purchase-payments');
    confirmPayment(db, qr.data.payment.id, { reference: 'BANK-REF-1' });
    const confirmed = db.prepare('SELECT status, source, bank_reference FROM purchase_payments WHERE id = ?').get(qr.data.payment.id);
    assertOrThrow(confirmed.status === 'confirmed' && confirmed.source === 'bank' && confirmed.bank_reference === 'BANK-REF-1', 'later, the bank can confirm the same record');

    const o4 = (await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: O, body: { vendor_id: sok.id, lines: [{ supply_id: pork.id, quantity: 1, unit: 'kg', price_minor: 600, currency: 'USD' }] } })).data.order;
    await api(baseUrl, `/api/purchasing/orders/${o4.id}/ordered`, { method: 'POST', headers: O, body: {} });
    await api(baseUrl, `/api/purchasing/orders/${o4.id}/receive`, { method: 'POST', headers: O, body: { lines: [{ line_id: o4.lines[0].id, received_quantity: 1, unit: 'kg' }] } });
    assertEqualOrThrow((await payBill(o4.id, { method: 'till', photo: PHOTO, pin: '1111' })).data.code, 'wrong_pin', 'till cash needs a cashier PIN');
    const tillPaid = await payBill(o4.id, { method: 'till', photo: PHOTO, pin: '4321' });
    assertOrThrow(tillPaid.status === 200 && tillPaid.data.payment.method === 'till' && tillPaid.data.payment.paid_by_name === 'cashier1', 'paid from the till by cashier1');
    const mv4 = db.prepare('SELECT * FROM cash_drawer_movements ORDER BY id DESC LIMIT 1').get();
    assertOrThrow(mv4.amount_cents === 600 && /Pay bill/.test(mv4.reason) && mv4.created_by === 'cashier1', 'a pay-out in the shift, under the cashier');

    console.log('\n─── each supplier’s QR code ───');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/vendors/${sok.id}/pay-qr`, { headers: K })).data.qr, null, 'no QR saved yet');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/vendors/${sok.id}/pay-qr`, { method: 'PUT', headers: O, body: {} })).status, 400, 'a photo is needed');
    await api(baseUrl, `/api/purchasing/vendors/${sok.id}/pay-qr`, { method: 'PUT', headers: O, body: { photo: PHOTO } });
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/vendors/${sok.id}/pay-qr`, { headers: K })).data.qr.photo, PHOTO, 'saved once, shown when paying');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${o4.id}`, { headers: O })).data.vendor_qr, true, 'the order says the supplier has a QR');

    console.log('\n✅ Purchase delivery tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
