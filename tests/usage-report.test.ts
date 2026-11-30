/**
 * Usage report: ingredients used by sales (recipe movements), per business day range.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/usage-report.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-usage-report-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const request = require('supertest');
const {
  initTestDb, createApp, assertOrThrow, assertEqualOrThrow, getResults, resetCounters,
  seedOwnerUser, seedManagerUser, seedCategory, seedProduct,
} = require('./helpers/test-setup');
const { createSupply } = require('../main/services/supplies');
const { saveRecipe, buildRecipeSnapshot, applyRecipeSnapshot } = require('../main/services/recipes');
const { buildUsageReport } = require('../main/services/usage-report');

async function main() {
  console.log('Usage report test');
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

  seedCategory(db, 'cat-u', 'Food');
  seedProduct(db, 'p-rice', 'cat-u', 'Fried Rice', 4);
  seedProduct(db, 'p-curry', 'cat-u', 'Chicken Curry', 5);
  seedProduct(db, 'p-coffee', 'cat-u', 'Iced Coffee', 2);
  seedProduct(db, 'p-beer', 'cat-u', 'Beer', 1.5);

  const chicken = createSupply(db, { name: 'Chicken meat', nameKm: 'សាច់មាន់', baseUnit: 'g', stockQuantity: 10000, unitCost: 0.004, actorUserId: owner.userId });
  const rice = createSupply(db, { name: 'Rice', baseUnit: 'g', stockQuantity: 20000, actorUserId: owner.userId });
  saveRecipe(db, { productId: 'p-rice', yieldQuantity: 1, items: [{ supply_id: chicken.id, quantity: 100, unit: 'g' }, { supply_id: rice.id, quantity: 200, unit: 'g' }] });
  saveRecipe(db, { productId: 'p-curry', yieldQuantity: 1, items: [{ supply_id: chicken.id, quantity: 150, unit: 'g' }] });

  let n = 0;
  // Stored as UTC 'YYYY-MM-DD HH:MM:SS'. Business day 2026-11-24 (06:00 Phnom Penh) runs 23 Nov 23:00 .. 24 Nov 23:00 UTC.
  function sale(atUtc: string, productId: string, name: string, qty: number, net: number, opts: { status?: string; productStock?: boolean } = {}) {
    n += 1;
    db.prepare(`INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at)
      VALUES (?, ?, 'dine_in', ?, ?, ?, ?, ?)`).run(`U-${n}`, owner.userId, opts.status ?? 'completed', net, net, atUtc, atUtc);
    const orderId = Number((db.prepare('SELECT id FROM orders WHERE order_number = ?').get(`U-${n}`) as any).id);
    const snapshot = buildRecipeSnapshot(db, productId, qty);
    const r = db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total,
      inventory_deducted_quantity, recipe_snapshot, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'served', ?, ?)`)
      .run(orderId, productId, name, qty, net / qty, net, net, opts.productStock ? qty : 0, snapshot ? JSON.stringify(snapshot) : null, atUtc, atUtc);
    const itemId = Number(r.lastInsertRowid);
    if (snapshot) applyRecipeSnapshot(db, snapshot, { direction: 'deplete', actorUserId: owner.userId, referenceId: String(itemId), createdAt: atUtc });
    return { itemId, snapshot };
  }

  sale('2026-11-24 05:00:00', 'p-rice', 'Fried Rice', 2, 8);
  sale('2026-11-24 12:00:00', 'p-curry', 'Chicken Curry', 1, 5);
  sale('2026-11-24 22:30:00', 'p-rice', 'Fried Rice', 1, 4); // 05:30 local on the 25th: still business day 24
  sale('2026-11-24 23:30:00', 'p-rice', 'Fried Rice', 3, 12); // 06:30 local: business day 25
  sale('2026-11-24 06:00:00', 'p-coffee', 'Iced Coffee', 4, 8);
  sale('2026-11-24 07:00:00', 'p-beer', 'Beer', 2, 3, { productStock: true });
  const cancelled = sale('2026-11-24 08:00:00', 'p-curry', 'Chicken Curry', 2, 10, { status: 'cancelled' });
  applyRecipeSnapshot(db, cancelled.snapshot, { direction: 'restore', actorUserId: owner.userId, referenceId: `${cancelled.itemId}:2026-11-24T08:05:00.000Z`, createdAt: '2026-11-24 08:05:00' });

  const day = buildUsageReport(db, { fromIso: '2026-11-23 23:00:00', toIso: '2026-11-24 23:00:00', from: '2026-11-24', to: '2026-11-24', days: 1 });
  const ch = day.lines.find((l: any) => l.name === 'Chicken meat');
  assertOrThrow(Boolean(ch), 'chicken is listed');
  assertEqualOrThrow(ch.used, 450, '3 fried rice x100 g + 1 curry x150 g; cancelled curry restored');
  assertEqualOrThrow(ch.name_km, 'សាច់មាន់', 'Khmer name is returned');
  assertEqualOrThrow(ch.cost, 1.8, '450 g at 0.004');
  assertEqualOrThrow(ch.used_by[0].product, 'Fried Rice', 'biggest user first');
  assertEqualOrThrow(ch.used_by[0].quantity, 300, 'fried rice used 300 g');
  assertEqualOrThrow(ch.used_by.length, 2, 'cancelled order nets to zero and is not listed');
  const rc = day.lines.find((l: any) => l.name === 'Rice');
  assertEqualOrThrow(rc.used, 600, 'rice from 3 fried rice in business day 24');
  assertEqualOrThrow(rc.cost, null, 'rice has no cost');
  assertEqualOrThrow(day.totals.missing_cost, 1, 'one ingredient without cost');
  assertEqualOrThrow(day.totals.cost, 1.8, 'total cost counts only priced ingredients');
  assertEqualOrThrow(day.coverage.sales, 28, 'cancelled order is not a sale');
  assertEqualOrThrow(day.coverage.with_recipe, 17, 'fried rice and curry have recipes');
  assertEqualOrThrow(day.coverage.product_stock, 3, 'beer is tracked as product stock');
  assertEqualOrThrow(day.coverage.percent, 61, '17 of 28');
  assertEqualOrThrow(day.missing_recipes.length, 1, 'only coffee lacks a recipe');
  assertEqualOrThrow(day.missing_recipes[0].product, 'Iced Coffee', 'coffee listed as missing');
  assertEqualOrThrow(day.missing_recipes[0].quantity, 4, 'coffee quantity sold');

  const week = buildUsageReport(db, { fromIso: '2026-11-22 23:00:00', toIso: '2026-11-29 23:00:00', from: '2026-11-23', to: '2026-11-29', days: 7 });
  assertEqualOrThrow(week.lines.find((l: any) => l.name === 'Chicken meat').used, 750, 'week includes the 06:30 sale');
  assertEqualOrThrow(week.lines.find((l: any) => l.name === 'Chicken meat').per_day, 107.14285714, 'per day average over 7 days');

  const empty = buildUsageReport(db, { fromIso: '2026-10-01 23:00:00', toIso: '2026-10-02 23:00:00', from: '2026-10-02', to: '2026-10-02', days: 1 });
  assertEqualOrThrow(empty.lines.length, 0, 'no sales, no lines');
  assertEqualOrThrow(empty.coverage.percent, null, 'no sales, no coverage percent');

  const before = db.prepare('SELECT COUNT(*) AS c FROM supply_movements').get().c;
  const app = createApp({ '/api/reports': require('../main/routes/reports').reportRoutes });
  const res = await request(app).get('/api/reports/usage?from=2026-11-24&to=2026-11-24').set(owner.authHeader);
  assertEqualOrThrow(res.status, 200, 'owner can read the usage report');
  assertEqualOrThrow(res.body.lines.find((l: any) => l.name === 'Chicken meat').used, 450, 'route uses the 06:00 business day');
  assertEqualOrThrow(db.prepare('SELECT COUNT(*) AS c FROM supply_movements').get().c, before, 'reading the report writes nothing');
  const tooLong = await request(app).get('/api/reports/usage?from=2026-01-01&to=2026-12-31').set(owner.authHeader);
  assertEqualOrThrow(tooLong.status, 400, 'more than 92 days is refused');
  const swapped = await request(app).get('/api/reports/usage?from=2026-11-29&to=2026-11-23').set(owner.authHeader);
  assertEqualOrThrow(swapped.body.range.from, '2026-11-23', 'reversed dates are swapped');
  const mgr = await request(app).get('/api/reports/usage?from=2026-11-24&to=2026-11-24').set(manager.authHeader);
  assertEqualOrThrow(mgr.status, 403, 'manager needs the financial reports permission (owner by default)');

  const { failed } = getResults();
  if (failed > 0) process.exit(1);
  console.log('\nAll usage report checks passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
