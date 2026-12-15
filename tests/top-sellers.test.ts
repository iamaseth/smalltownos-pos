/**
 * BackStreet Riverside — Top sellers (services/top-sellers.ts).
 * Most sold / sales / profit; happy hour counted with the normal item (or not); Food = Western,
 * Asian, Snacks; profit only with a cost and only for financial reports; a cost over 3× the price is
 * "check recipe"; voided lines and cancelled orders left out; slow sellers; who may open it.
 * Run: node tests/run-electron-node-test.cjs tests/top-sellers.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-top-sellers-'));
Module._load = function (request: string) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8') },
    };
  }
  return originalLoad.apply(this, arguments as any);
};
process.env.JWT_SECRET = require('crypto').randomBytes(24).toString('hex');

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initTestDb, seedCategory, seedProduct } = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const { topSellersRoutes } = require('../main/routes/top-sellers');
const { topSellers, baseName } = require('../main/services/top-sellers');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

async function main() {
  initTestDb();
  const db = require('../main/db').getDatabase();
  seedCategory(db, 'c-beer', 'BEER'); seedCategory(db, 'c-west', 'WESTERN'); seedCategory(db, 'c-burg', 'Burgers');
  db.prepare("UPDATE categories SET parent_id = 'c-west' WHERE id = 'c-burg'").run();
  seedProduct(db, 'p-draft', 'c-beer', 'Angkor Draft', 1.25);
  seedProduct(db, 'p-draft-hh', 'c-beer', 'Angkor Draft Happy Hour', 0.75);
  seedProduct(db, 'p-tiger', 'c-beer', 'Tiger Bottle', 3);
  seedProduct(db, 'p-burger', 'c-burg', 'Cheeseburger', 8);
  seedProduct(db, 'p-salad', 'c-west', 'Green Salad', 5);
  seedProduct(db, 'p-never', 'c-west', 'Fish Pie', 9);
  db.prepare("UPDATE products SET cost = 0.30 WHERE id IN ('p-draft', 'p-draft-hh')").run();
  db.prepare("UPDATE products SET cost = 1.20 WHERE id = 'p-tiger'").run();
  db.prepare("UPDATE products SET cost = 30 WHERE id = 'p-salad'").run(); // wrong: 6× the price
  let n = 0;
  const sell = (productId: string, name: string, quantity: number, total: number, opts: { status?: string; voided?: boolean; day?: string } = {}) => {
    n += 1;
    const at = `${opts.day ?? '2026-12-10'} 06:00:00`;
    const oid = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', ?, ?, ?, ?)`).run(`ORD-TS-${n}`, opts.status ?? 'completed', total, at, at).lastInsertRowid);
    db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, voided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(oid, productId, name, quantity, total / quantity, total, total, opts.voided ? at : null);
  };
  sell('p-draft', 'Angkor Draft', 10, 12.5);
  sell('p-draft-hh', 'Angkor Draft Happy Hour', 6, 4.5);
  sell('p-draft-hh', 'Angkor Draft · Happy Hour', 2, 1.5);
  sell('p-tiger', 'Tiger Bottle', 12, 36);
  sell('p-burger', 'Cheeseburger', 3, 24);
  sell('p-salad', 'Green Salad', 2, 10);
  sell('p-tiger', 'Tiger Bottle', 5, 15, { voided: true });
  sell('p-burger', 'Cheeseburger', 4, 32, { status: 'cancelled' });
  sell('p-tiger', 'Tiger Bottle', 50, 150, { day: '2026-10-01' });

  console.log('Happy hour names');
  assert(baseName('Angkor Draft Happy Hour') === 'Angkor Draft' && baseName('Angkor Draft · Happy Hour') === 'Angkor Draft' && baseName('Tiger Bottle') === 'Tiger Bottle', 'happy hour taken off the name, others unchanged');

  console.log('Counts and sales');
  const r = topSellers({ start: '2026-12-01', end: '2026-12-14' }, true, db);
  const draft = r.items.find((i: any) => i.name === 'Angkor Draft');
  assert(r.items[0].name === 'Angkor Draft' && draft.quantity === 18 && draft.sales === 18.5, `happy hour counted with Angkor Draft: 18 sold, $18.50 (got ${draft?.quantity}, ${draft?.sales})`);
  assert(draft.parts.length === 3, 'the line lists the 3 till items it combines');
  const tiger = r.items.find((i: any) => i.name === 'Tiger Bottle');
  assert(tiger.quantity === 12 && tiger.sales === 36, 'voided lines, cancelled orders and other months left out');
  assert(!r.items.some((i: any) => i.name === 'Cheeseburger' && i.quantity !== 3), 'cancelled order not counted');
  const sep = topSellers({ start: '2026-12-01', end: '2026-12-14', combine: 'false' }, true, db);
  assert(sep.items.some((i: any) => i.name === 'Angkor Draft Happy Hour' && i.quantity === 6) && sep.items.find((i: any) => i.name === 'Angkor Draft').quantity === 10, 'unticked: happy hour on its own line');

  console.log('Profit');
  assert(tiger.profit === 21.6 && tiger.margin === 60, `Tiger: $36 − 12 × $1.20 = $21.60, 60% (got ${tiger.profit}, ${tiger.margin})`);
  assert(draft.profit === 13.1, `Angkor Draft: $18.50 − 18 × $0.30 = $13.10 (got ${draft.profit})`);
  const burger = r.items.find((i: any) => i.name === 'Cheeseburger');
  assert(burger.profit === null && burger.margin === null, 'no cost: no profit (not zero)');
  const salad = r.items.find((i: any) => i.name === 'Green Salad');
  assert(salad.checkRecipe === true && salad.profit === null, 'a cost 6× the price: "check recipe", no profit shown');
  assert(r.totals.withCost === 2 && r.totals.items === 4, 'profit known for 2 of 4 items');
  const noFin = topSellers({ start: '2026-12-01', end: '2026-12-14' }, false, db);
  assert(noFin.showsProfit === false && noFin.items.every((i: any) => i.profit === null && !i.checkRecipe), 'without financial reports: counts and sales only');

  console.log('Groups');
  const food = topSellers({ start: '2026-12-01', end: '2026-12-14', group: 'Food' }, true, db);
  assert(food.items.map((i: any) => i.name).sort().join() === 'Cheeseburger,Green Salad', 'Food: Western (and its sub-groups like Burgers)');
  const drinks = topSellers({ start: '2026-12-01', end: '2026-12-14', group: 'Drinks' }, true, db);
  assert(drinks.items.map((i: any) => i.name).join() === 'Angkor Draft,Tiger Bottle', 'Drinks: everything else');
  const beer = topSellers({ start: '2026-12-01', end: '2026-12-14', group: 'BEER' }, true, db);
  assert(beer.items.length === 2 && r.groups.includes('BEER') && r.groups.includes('WESTERN'), 'one menu group, and the groups to choose from');

  console.log('Slow sellers and dates');
  assert(r.slow.some((s: any) => s.name === 'Fish Pie' && s.quantity === 0) && !r.slow.some((s: any) => /happy hour/i.test(s.name)), 'Fish Pie never sold is a slow seller; happy hour tiles are not listed');
  let threw = false; try { topSellers({ start: '2026-12-10', end: '2026-12-01' }, true, db); } catch { threw = true; }
  assert(threw, 'start after end is refused');

  console.log('Who may open it');
  const app = express();
  app.use((req: any, _res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); } catch { /* none */ } next(); });
  app.use('/api/reports/top-sellers', topSellersRoutes);
  const addUser = (id: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, id, `${id}@ts.test`, role);
  addUser('u-own', 'owner'); addUser('u-chef', 'chef');
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role }, getJWTSecret())}`;
  const own = await request(app).get('/api/reports/top-sellers?start=2026-12-01&end=2026-12-14').set('Authorization', tok('u-own', 'owner'));
  assert(own.status === 200 && own.body.showsProfit === true && own.body.items[0].name === 'Angkor Draft', 'the owner sees it with profit');
  const chef = await request(app).get('/api/reports/top-sellers').set('Authorization', tok('u-chef', 'chef'));
  assert(chef.status === 403, 'without reports: refused');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
