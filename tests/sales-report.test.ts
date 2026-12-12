/**
 * BackStreet Riverside — Office → Reports → Sales: totals, the business day (before 08:00 counts
 * for the day before), month compared with the same days last month, refunds, groups and items.
 * Run: node tests/run-electron-node-test.cjs tests/sales-report.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-sales-report-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' }, safeStorage: { isEncryptionAvailable: () => false } };
  return originalLoad.apply(this, arguments as any);
};
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { salesReport } = require('../main/services/sales-report');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

initDatabase();
const db = getDatabase();
upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00' });
const beer = String((db.prepare("INSERT INTO categories (id, name) VALUES ('c-beer', 'BEER') RETURNING id").get() as { id: string }).id);
const food = String((db.prepare("INSERT INTO categories (id, name) VALUES ('c-food', 'WESTERN') RETURNING id").get() as { id: string }).id);
db.prepare("INSERT INTO products (id, name, price, category_id) VALUES ('p-beer', 'Angkor Draft', 1.5, ?)").run(beer);
db.prepare("INSERT INTO products (id, name, price, category_id) VALUES ('p-burger', 'Burger', 6, ?)").run(food);
let n = 0;
// utc: 'YYYY-MM-DD HH:MM:SS' (Phnom Penh = UTC+7)
const sale = (utc: string, items: [string, string, number, number][], lines: Record<string, unknown>[]) => {
  n += 1;
  const total = items.reduce((a, [, , q, p]) => a + q * p, 0);
  const orderId = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, guest_count, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, 2, ?, ?)`).run(`SR-${n}`, total, utc, utc).lastInsertRowid);
  for (const [pid, name, q, p] of items) db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'served', ?, ?)`).run(orderId, pid, name, q, p, q * p, q * p, utc, utc);
  db.prepare(`INSERT INTO bills (bill_number, order_id, total, subtotal, paid_amount, payment_status, payment_details, paid_at, created_at) VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?)`)
    .run(`SRB-${n}`, orderId, total, total, total, JSON.stringify(lines.map((l) => ({ timestamp: utc, taken_by_name: 'ly', ...l }))), utc, utc);
};
// 2 Dec 19:00 local: beer x4 + burger, cash
sale('2026-12-02 12:00:00', [['p-beer', 'Angkor Draft', 4, 1.5], ['p-burger', 'Burger', 1, 6]], [{ method: 'cash', amount: 12 }]);
// 3 Dec 01:30 local (after midnight, before 08:00): counts for 2 Dec, dinner; QR
sale('2026-12-02 18:30:00', [['p-beer', 'Angkor Draft', 2, 1.5]], [{ method: 'ACLEDA', amount: 3 }]);
// 3 Dec 11:00 local: breakfast/lunch, burger, card
sale('2026-12-03 04:00:00', [['p-burger', 'Burger', 1, 6]], [{ method: 'card', amount: 6, taken_by_name: 'alex' }]);
// Last month, same days: 2 Nov 20:00 local
sale('2026-11-02 13:00:00', [['p-beer', 'Angkor Draft', 2, 1.5]], [{ method: 'cash', amount: 3 }]);
// 20 Nov (outside 1–3 Nov): not compared
sale('2026-11-20 13:00:00', [['p-burger', 'Burger', 3, 6]], [{ method: 'cash', amount: 18 }]);

console.log('Totals');
const r = salesReport({ from: '2026-12-01', to: '2026-12-03', compare: 'previous' });
assert(r.totals.netSales === 21 && r.totals.tickets === 3, `net $21 on 3 tickets (got ${r.totals.netSales}, ${r.totals.tickets})`);
assert(r.totals.averageTicket === 7, 'average ticket $7');
assert(r.totals.day === 6 && r.totals.night === 15, `breakfast/lunch $6, dinner $15 (got ${r.totals.day}/${r.totals.night})`);
const d2 = r.trend.find((t: any) => t.start === '2026-12-02');
assert(!!d2 && d2.day + d2.night === 15, 'the 01:30 sale counts for 2 Dec (business day starts 08:00)');

console.log('Compared with the same days last month');
assert(r.compareFrom === '2026-11-01' && r.compareTo === '2026-11-03', `1–3 Dec vs 1–3 Nov (got ${r.compareFrom}–${r.compareTo})`);
assert(r.before.netSales === 3 && r.before.tickets === 1, '20 Nov is not in the comparison');
const r2 = salesReport({ from: '2026-11-25', to: '2026-12-03', compare: 'previous' });
assert(r2.compareFrom === '2026-11-16' && r2.compareTo === '2026-11-24', 'any other range: the same number of days just before');
const r3 = salesReport({ from: '2026-12-01', to: '2026-12-03', compare: 'last_year' });
assert(r3.compareFrom === '2025-12-01' && r3.before.tickets === 0, 'last year: same dates, no sales then');

console.log('Groups, items, staff, payments');
const g = Object.fromEntries(r.categories.map((c: any) => [c.name, c]));
assert(g.BEER.quantity === 6 && g.BEER.sales === 9, `BEER: 6 sold, $9 (got ${g.BEER?.quantity}, ${g.BEER?.sales})`);
assert(g.WESTERN.quantity === 2 && g.WESTERN.sales === 12, 'WESTERN: 2 sold, $12');
assert(Math.abs(r.categories.reduce((a: number, c: any) => a + c.sales, 0) - 21) < 0.01, 'groups add up to the net sales');
assert(r.items[0].name === 'Burger' && r.items[0].before === 0, 'items sorted by sales, with last month');
assert(r.staff.find((s: any) => s.name === 'alex')?.sales === 6, 'staff: alex took $6');
const pay = Object.fromEntries(r.payments.map((p: any) => [p.method, p.sales]));
assert(pay.Cash === 12 && pay.Card === 6 && pay['QR (ACLEDA)'] === 3, 'payments: cash $12, card $6, QR $3');

console.log('Refunds and limits');
const uid = 'u-sr';
db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, 'owner', 'sr@test', 'x', 'owner', 1, datetime('now'), datetime('now'))`).run(uid);
db.prepare(`INSERT INTO refunds (bill_id, amount_cents, method, reason, approved_by, created_by, created_at) VALUES (1, 200, 'cash', 'test', ?, ?, '2026-12-03 05:00:00')`).run(uid, uid);
assert(salesReport({ from: '2026-12-01', to: '2026-12-03', compare: 'none' }).totals.netSales === 19, 'a $2 refund comes off');
let threw = false; try { salesReport({ from: '2025-01-01', to: '2026-12-03' }); } catch { threw = true; }
assert(threw, 'more than 13 months is refused');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
