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
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { rateLimit: expressRateLimit } = require('express-rate-limit');
const { requireAuth } = require('../main/server');
const { vendorRoutes } = require('../main/routes/vendors');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { vendorOrderRoutes } = require('../main/routes/vendor-order');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

function seedRoleUser(db: any, id: string, role: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}
const stock = (db: any, id: string) => Number(db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(id).stock_quantity);

async function main(): Promise<void> {
  console.log('Purchase deliveries');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  const K = seedRoleUser(db, 'cook', 'server');
  const W = seedRoleUser(db, 'waiter', 'server');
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
