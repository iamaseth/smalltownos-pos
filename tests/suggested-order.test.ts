/**
 * Suggested order: sales × recipes (Draft recipes too) over full business days. Read-only.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/suggested-order.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-suggested-order-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const request = require('supertest');
const {
  initTestDb, createApp, assertOrThrow, assertEqualOrThrow, getResults, resetCounters, seedOwnerUser, seedManagerUser,
} = require('./helpers/test-setup');
const { createSupply } = require('../main/services/supplies');
const { buildSuggestedOrder } = require('../main/services/suggested-order');

async function main() {
  console.log('Suggested order test');
  console.log('='.repeat(50));
  resetCounters();
  const db = initTestDb();
  const owner = seedOwnerUser(db);
  const manager = seedManagerUser(db);
  const setSetting = db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  setSetting.run('country', 'KH');
  setSetting.run('currency', 'USD');
  setSetting.run('timezone', 'Asia/Phnom_Penh');
  setSetting.run('business_day_start_time', '06:00');

  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('c-food', 'FOOD', 1), ('c-drinks', 'DRINKS', 2)`).run();
  db.prepare(`INSERT INTO categories (id, name, sort_order, parent_id) VALUES ('c-burgers', 'Burgers', 1, 'c-food'), ('c-beer', 'Beer', 1, 'c-drinks')`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES
    ('p-burger', 'c-burgers', 'Burger', 6, 1, 1), ('p-angkor', 'c-beer', 'Angkor', 2, 1, 2), ('p-fries', 'c-burgers', 'Fries', 2, 1, 3), ('p-shake', 'c-drinks', 'Milkshake', 3, 1, 4)`).run();
  const beef = createSupply(db, { name: 'Cambodian beef', nameKm: 'សាច់គោ', baseUnit: 'g', stockQuantity: 5000, actorUserId: owner.userId });
  const eggs = createSupply(db, { name: 'Eggs', baseUnit: 'each', stockQuantity: 30, actorUserId: owner.userId });
  const beer = createSupply(db, { name: 'Angkor can', baseUnit: 'each', stockQuantity: 0, actorUserId: owner.userId });
  const milk = createSupply(db, { name: 'Fresh milk', baseUnit: 'ml', stockQuantity: 0, actorUserId: owner.userId });
  // Burger is a Draft (is_active 0); Angkor is approved.
  db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-burger', 'p-burger', 1, 0), ('r-angkor', 'p-angkor', 1, 1), ('r-shake', 'p-shake', 1, 0)`).run();
  db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES
    ('ri-1', 'r-burger', ?, 150, 'g'), ('ri-2', 'r-burger', ?, 1, 'each'), ('ri-3', 'r-burger', ?, 20, 'ml'),
    ('ri-4', 'r-angkor', ?, 1, 'each'), ('ri-5', 'r-shake', ?, 250, 'ml')`).run(beef.id, eggs.id, milk.id, beer.id, milk.id);

  let n = 0;
  // Business days 2026-11-23..29 run 22 Nov 23:00 UTC .. 29 Nov 23:00 UTC.
  function sale(atUtc: string, productId: string, qty: number, opts: { status?: string; orderStatus?: string; voided?: boolean } = {}) {
    n += 1;
    db.prepare(`INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at)
      VALUES (?, ?, 'dine_in', ?, 0, 0, ?, ?)`).run(`S-${n}`, owner.userId, opts.orderStatus ?? 'completed', atUtc, atUtc);
    const orderId = Number((db.prepare('SELECT id FROM orders WHERE order_number = ?').get(`S-${n}`) as any).id);
    db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, status, created_at, updated_at, voided_at)
      VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?)`).run(orderId, productId, productId, qty, opts.status ?? 'served', atUtc, atUtc, opts.voided ? atUtc : null);
  }
  sale('2026-11-24 05:00:00', 'p-burger', 20);
  sale('2026-11-22 23:30:00', 'p-burger', 15); // 06:30 on 23 Nov: inside
  sale('2026-11-26 12:00:00', 'p-angkor', 70);
  sale('2026-11-26 12:00:00', 'p-fries', 35);
  sale('2026-11-27 12:00:00', 'p-shake', 14);
  sale('2026-11-26 12:00:00', 'p-burger', 100, { status: 'cancelled' });
  sale('2026-11-26 12:00:00', 'p-burger', 100, { voided: true });
  sale('2026-11-26 12:00:00', 'p-burger', 100, { orderStatus: 'cancelled' });
  sale('2026-11-22 22:30:00', 'p-burger', 100); // 05:30 on 23 Nov: still 22 Nov business day
  sale('2026-11-29 23:30:00', 'p-burger', 100); // 30 Nov business day: outside

  const input = { fromIso: '2026-11-22 23:00:00', toIso: '2026-11-29 23:00:00', from: '2026-11-23', to: '2026-11-29', days: 7, cover: 2, area: null };
  const all = buildSuggestedOrder(db, input);
  const line = (name: string) => all.lines.find((l: any) => l.name === name);
  // 35 burgers × 150 g = 5.25 kg / 7 = 0.75 kg a day → 1.5 kg for 2 days
  assertEqualOrThrow(line('Cambodian beef').per_day, 0.75, 'beef 0.75 kg a day, from the Draft burger recipe');
  assertEqualOrThrow(line('Cambodian beef').suggested, 1.5, 'beef 1.5 kg for 2 days');
  assertEqualOrThrow(line('Cambodian beef').order_unit, 'kg', 'grams shown as kg');
  assertEqualOrThrow(line('Cambodian beef').name_km, 'សាច់គោ', 'Khmer name comes along');
  assertOrThrow(line('Cambodian beef').estimate === true && line('Cambodian beef').area === 'kitchen', 'Draft → estimate; burgers are kitchen');
  assertEqualOrThrow(line('Eggs').suggested, 10, '35 eggs / 7 × 2 = 10');
  assertOrThrow(line('Angkor can').area === 'bar' && line('Angkor can').estimate === false && line('Angkor can').suggested === 20, 'Angkor: bar, approved, 20');
  // milk: 35 × 20 ml + 14 × 250 ml = 4.2 L / 7 = 0.6 L a day → 1.2 → 1.5 L
  assertOrThrow(line('Fresh milk').area === 'both' && line('Fresh milk').suggested === 1.5, 'milk used by kitchen and bar, 1.5 L');
  assertEqualOrThrow(all.units_sold, 154, 'cancelled, voided and out-of-window sales are left out');
  assertEqualOrThrow(all.coverage_percent, 77, 'Fries has no recipe: 119 of 154');
  assertEqualOrThrow(all.lines[0].area, 'kitchen', 'kitchen items first');

  const bar = buildSuggestedOrder(db, { ...input, area: 'bar' });
  assertOrThrow(!bar.lines.some((l: any) => l.name === 'Cambodian beef') && bar.lines.some((l: any) => l.name === 'Fresh milk'), 'bar list: no beef, shared milk stays');

  const before = db.prepare('SELECT COALESCE(SUM(stock_quantity), 0) AS s FROM supplies').get().s;
  const movements = db.prepare('SELECT COUNT(*) AS c FROM supply_movements').get().c;
  const app = createApp({ '/api/reports': require('../main/routes/reports').reportRoutes });
  const res = await request(app).get('/api/reports/suggested-order?area=kitchen&cover=1').set(owner.authHeader);
  assertEqualOrThrow(res.status, 200, 'owner can read the suggested order');
  assertOrThrow(Array.isArray(res.body.lines) && res.body.days === 7 && res.body.cover === 1, 'defaults: last 7 days, enough for today');
  assertEqualOrThrow(db.prepare('SELECT COALESCE(SUM(stock_quantity), 0) AS s FROM supplies').get().s, before, 'stock unchanged');
  assertEqualOrThrow(db.prepare('SELECT COUNT(*) AS c FROM supply_movements').get().c, movements, 'reading writes nothing');
  const yesterday = await request(app).get('/api/reports/suggested-order?days=1&cover=1').set(owner.authHeader);
  assertOrThrow(yesterday.body.days === 1 && yesterday.body.from === yesterday.body.to, 'Yesterday: one business day, from = to');
  const mgr = await request(app).get('/api/reports/suggested-order').set(manager.authHeader);
  assertEqualOrThrow(mgr.status, 403, 'same permission as Usage (owner by default)');

  const { failed } = getResults();
  if (failed > 0) process.exit(1);
  console.log('\nAll suggested order checks passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
