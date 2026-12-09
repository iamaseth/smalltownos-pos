/**
 * BackStreet Market tickets: one receipt = one ticket (Market into stock, Staff food, Other), finished
 * with the cashier's PIN into the open shift (under the cashier's name, with the receipt), or saved as
 * paid by the owner / bank (no till money). Other needs a receipt photo.
 * Run: node tests/run-electron-node-test.cjs tests/purchase-tickets.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchase-tickets-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');
const { resetDoorPinTries } = require('../main/services/purchase-delivery');

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

function seedRoleUser(db: any, id: string, role: string, pin?: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Market tickets');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  const K = seedRoleUser(db, 'cook', 'server');
  seedRoleUser(db, 'waiter', 'server', '1111');
  seedRoleUser(db, 'cashier1', 'cashier', '4321');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('cook', 'purchasing.order', 'allow', ?)`).run(ownerId);
  const beef = createSupply(db, { name: 'Beef', baseUnit: 'kg', stockQuantity: 1, actorUserId: ownerId });
  const tomato = createSupply(db, { name: 'Tomato', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });

  const app = createApp({ '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  const ticket = (body: Record<string, unknown>) => api(baseUrl, '/api/purchasing/ticket', { method: 'POST', headers: K, body });
  const photo = async () => (await api(baseUrl, '/api/purchasing/photos', { method: 'POST', headers: K, body: { data: PHOTO } })).data.media.id;
  const market = { type: 'market', lines: [{ supply_id: beef.id, quantity: 2, unit: 'kg', price_minor: 48000, currency: 'KHR' }, { supply_id: tomato.id, quantity: 3, unit: 'kg', price_minor: 12000, currency: 'KHR' }] };
  try {
    console.log('\n─── checks ───');
    assertEqualOrThrow((await ticket({ ...market, pin: '4321' })).status, 409, 'no shift open: cannot pay from the till');
    db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES (?, 'Owner', ?, 'open')`).run(ownerId, now());
    const session = db.prepare(`SELECT id FROM cash_sessions WHERE status = 'open'`).get().id;
    assertEqualOrThrow((await ticket({ type: 'nope' })).status, 400, 'type must be Market, Staff food or Other');
    assertEqualOrThrow((await ticket({ type: 'market', lines: [], pin: '4321' })).status, 400, 'a market ticket needs items');
    assertEqualOrThrow((await ticket({ type: 'market', lines: [{ supply_id: beef.id, quantity: 2, unit: 'kg' }], pin: '4321' })).status, 400, 'no prices and no total: refused');
    assertEqualOrThrow((await ticket({ ...market, pin: '1111' })).status, 400, 'a waiter’s PIN cannot take cash');
    assertEqualOrThrow((await ticket({ type: 'other', description: 'Wifi router', total_minor: 2500, currency: 'USD', pin: '4321' })).status, 400, 'Other needs a receipt photo');

    console.log('\n─── market, from the till ───');
    resetDoorPinTries();
    const pic = await photo();
    const m = await ticket({ ...market, pin: '4321', photos: [{ media_id: pic, kind: 'receipt' }] });
    assertEqualOrThrow(m.status, 201, 'market ticket paid with the cashier PIN');
    assertOrThrow(m.data.order.kind === 'market' && m.data.order.status === 'received' && m.data.order.total_khr_riel === 60000, 'received, 60,000 ៛');
    assertEqualOrThrow(Number(db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(beef.id).stock_quantity), 3, 'beef into stock: 1 + 2 kg');
    const mv = db.prepare('SELECT * FROM cash_drawer_movements WHERE id = ?').get(m.data.order.cash_movement_id);
    const rcpt = db.prepare("SELECT media_id FROM purchase_receipts WHERE notes LIKE ?").get(`%${m.data.order.cash_movement_id}`);
    assertOrThrow(mv && mv.cash_session_id === session && mv.amount_khr_riel === 60000 && mv.created_by === 'cashier1' && rcpt?.media_id === pic, 'one pay-out in the open shift, under the cashier, with the receipt');

    console.log('\n─── receipt total only ───');
    const t = await ticket({ type: 'market', lines: [{ supply_id: tomato.id, quantity: 1, unit: 'kg' }], total_minor: 5000, currency: 'KHR', pin: '4321' });
    assertOrThrow(t.status === 201 && t.data.order.total_khr_riel === 5000, 'no price per item: the receipt total is used');

    console.log('\n─── staff food and other ───');
    const s = await ticket({ type: 'staff', description: 'lunch for 6', total_minor: 20000, currency: 'KHR', pin: '4321' });
    assertOrThrow(s.status === 201 && s.data.order.kind === 'other' && s.data.order.lines[0].description === 'Staff food: lunch for 6', 'staff food without a receipt is fine');
    const o = await ticket({ type: 'other', description: 'Wifi router', total_minor: 2500, currency: 'USD', paid_with: 'other', photos: [{ media_id: await photo(), kind: 'receipt' }] });
    assertOrThrow(o.status === 201 && o.data.order.paid_with === 'other' && !o.data.order.cash_movement_id, 'paid by owner / bank: no PIN, no till money');
    assertEqualOrThrow(db.prepare('SELECT COUNT(*) AS n FROM cash_drawer_movements WHERE cash_session_id = ?').get(session).n, 3, 'three pay-outs in the shift (market, receipt total, staff food)');

    console.log('\n✅ Market ticket tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); closeDatabase(); process.exit(1); });
