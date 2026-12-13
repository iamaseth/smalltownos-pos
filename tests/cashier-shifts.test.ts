/**
 * BackStreet Riverside — Office → Cashiers, shift by shift.
 * A long shift where another person paid cash out of the drawer and the count came up short:
 * the person's shift list marks it (short, over 12 hours, shared drawer); the shift detail adds up
 * the drawer (float + cash sales − pay-outs = should be; counted; short) and lists what was removed,
 * free, discounted and refunded with who did it and why; emails in notes are hidden; bill numbers stay.
 * Run: node tests/run-electron-node-test.cjs tests/cashier-shifts.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-cashier-shifts-'));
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

const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { cashierPerformance } = require('../main/services/office-performance');
const { shiftDetail, shiftStats, ShiftDetailError } = require('../main/services/cashier-shifts');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

initDatabase();
const db = getDatabase();
upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00', usd_khr_exchange_rate: '4100' });
for (const [id, name, role] of [['u-alex', 'alex', 'cashier'], ['u-ly', 'ly', 'manager'], ['u-void', 'void approval code', 'manager']]) {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${name.replace(/ /g, '')}@cs.test`, role);
}

// Alex's shift: 08:05 on 8 Dec to 02:07 on 9 Dec (18 hours). Times stored in UTC (local − 7 h).
const OPEN = '2026-12-08 01:05:00'; const CLOSE = '2026-12-08 19:07:00';
const sid = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status, closed_at) VALUES ('u-alex', 'alex', ?, 10000, 'closed', ?)`).run(OPEN, CLOSE).lastInsertRowid);
db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, reason, created_by, created_at, cash_session_id) VALUES ('2026-12-08', 'opening_float', 10000, 'Shift opening float', 'u-alex', ?, ?)`).run(OPEN, sid);
db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, reason, created_by, created_at, cash_session_id) VALUES ('2026-12-08', 'pay_out', 240, 'Tip jar · bill INV-20261208-0050', 'u-ly', '2026-12-08 16:04:00', ?)`).run(sid);
db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, reason, created_by, created_at, cash_session_id) VALUES ('2026-12-08', 'pay_out', 10285, 'staff food', 'u-ly', '2026-12-08 19:05:00', ?)`).run(sid);

db.prepare("INSERT INTO products (id, name, price) VALUES ('p-cs', 'Test item', 1)").run();
let n = 0;
const sale = (at: string, total: number, lines: Record<string, unknown>[], items: [string, number, number][] = [], discount = 0, reason: string | null = null) => {
  n += 1;
  const orderId = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, user_id, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, 'u-alex', ?, ?)`).run(`ORD-CS-${n}`, total, at, at).lastInsertRowid);
  const itemIds = items.map(([name, q, p]) => Number(db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, status, created_at, updated_at) VALUES (?, 'p-cs', ?, ?, ?, ?, ?, 'served', ?, ?)`).run(orderId, name, q, p, q * p, q * p, at, at).lastInsertRowid));
  const billId = Number(db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at, discount_amount, discount_reason) VALUES (?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?)`)
    .run(`B-CS-${n}`, orderId, total, total, JSON.stringify(lines.map((l) => ({ timestamp: at, taken_by: 'u-alex', taken_by_name: 'alex', cash_session_id: sid, amount_omitted: false, ...l }))), at, at, discount, reason).lastInsertRowid);
  db.prepare(`INSERT INTO order_audit_log (order_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'payment_recorded', '{}', ?)`).run(orderId, at > '2026-12-08 10:00:00' ? 'u-ly' : 'u-alex', at);
  return { orderId, billId, itemIds };
};
const cash = (amount: number) => ({ method: 'cash', amount, requested_amount: amount });
const a = sale('2026-12-08 05:00:00', 200, [cash(200)], [['New York Cheese Pizza', 1, 7.75], ['Angkor Draft', 2, 1.5]]);
sale('2026-12-08 12:00:00', 147.5, [cash(147.5)], [], 2.4, 'ower');
db.prepare(`UPDATE order_items SET status = 'cancelled' WHERE id = ?`).run(a.itemIds[0]);
db.prepare(`INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'u-alex', 'item_cancelled', ?, '2026-12-08 06:27:00')`).run(a.orderId, a.itemIds[0], JSON.stringify({ reason: 'other', note: 'not cooked, call alex@cs.test', approved_by: 'u-void' }));
db.prepare(`UPDATE order_items SET comped_at = '2026-12-08 07:00:00', comp_reason = 'owner_comp', comp_approved_by = 'u-ly', subtotal = 0, total = 0 WHERE id = ?`).run(a.itemIds[1]);
db.prepare(`INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'u-alex', 'item_comped', ?, '2026-12-08 07:00:00')`).run(a.orderId, a.itemIds[1], JSON.stringify({ reason: 'owner_comp', approved_by: 'u-ly' }));
db.prepare(`INSERT INTO refunds (bill_id, amount_cents, method, reason, created_by, approved_by, created_at, cash_session_id) VALUES (?, 500, 'cash', 'cold food', 'u-alex', 'u-ly', '2026-12-08 08:00:00', ?)`).run(a.billId, sid);
// Counted: should be 100 + 347.50 − 105.25 = 342.25; counted 195 → short 147.25.
db.prepare(`INSERT INTO cash_reconciliations (session_id, cutoff_at, rate_khr_per_usd, expected_usd_cents, expected_khr_riel, expected_combined_usd_cents, actual_usd_cents, actual_khr_riel, variance_usd_cents, variance_khr_riel, variance_combined_usd_cents, status, created_at) VALUES (?, ?, 4100, 34225, 0, 34225, 19500, 0, -14725, 0, -14725, 'pending_review', ?)`).run(sid, CLOSE, CLOSE);

console.log('Shift list on the Cashiers page');
{
  const month = cashierPerformance('2026-12', '2026-12-13');
  const alex = month.people.find((p: any) => p.name === 'alex');
  const s = alex?.shiftList?.[0];
  assert(alex?.shiftList?.length === 1 && s?.sessionId === sid, 'Alex has his one shift on his list');
  assert(s?.date === '2026-12-08' && s?.hours === 18, 'business day 8 Dec, 18 hours');
  assert(s?.drawerUsd === -147.25, `drawer short $147.25 (got ${s?.drawerUsd})`);
  assert(s?.removed.count === 1 && s?.removed.usd === 7.75 && s?.free.count === 1 && s?.free.usd === 3, 'removed 1 ($7.75), free 1 ($3.00)');
  assert(s?.discounts.count === 1 && s?.discounts.usd === 2.4 && s?.refunds.count === 1 && s?.refunds.usd === 5, 'discount 1 ($2.40), refund 1 ($5.00)');
  assert(JSON.stringify(s?.others) === '["ly"]' && JSON.stringify(s?.paidOutBy) === '["ly"]', 'ly took money and paid out of the drawer');
  assert(['short', 'long', 'others'].every((f) => s?.flags.includes(f)), `flags short, over 12 hours, shared drawer (got ${s?.flags})`);
}

console.log('One shift opened up');
{
  const d = shiftDetail(sid, '2026-12-08');
  assert(d.cashier === 'alex' && d.drawer.float === 100, 'opened by alex, float $100');
  assert(d.drawer.cashSales.count === 2 && d.drawer.cashSales.usd === 347.5, 'cash sales 2 bills $347.50');
  assert(d.drawer.movements.length === 2 && d.drawer.movements.every((m: any) => m.by === 'ly' && m.usd < 0), 'two pay-outs by ly, shown as money out');
  assert(d.drawer.movements[0].reason === 'Tip jar · bill INV-20261208-0050', `bill number kept in the reason (got ${d.drawer.movements[0].reason})`);
  assert(d.drawer.shouldBe === 342.25 && d.drawer.counted === 195 && d.drawer.difference === -147.25, 'should be $342.25, counted $195, short $147.25');
  const kinds = d.events.map((e: any) => e.kind);
  assert(['removed', 'free', 'refund', 'discount'].every((k) => kinds.includes(k)), `removed, free, refund and discount listed (got ${kinds})`);
  const rm = d.events.find((e: any) => e.kind === 'removed');
  assert(rm?.by === 'alex' && rm?.approvedBy === 'void approval code' && rm?.reason === 'Other', 'removal: by alex, OK by the void code, reason Other');
  assert(rm?.note === 'not cooked, call' && rm?.time === '13:27', `email hidden from the note, local time 13:27 (got "${rm?.note}" ${rm?.time})`);
  const fr = d.events.find((e: any) => e.kind === 'free');
  assert(fr?.approvedBy === 'ly' && fr?.reason === 'Owner' && fr?.what === '2 × Angkor Draft', 'free item: 2 × Angkor Draft, Owner, OK by ly');
  assert(d.events.find((e: any) => e.kind === 'discount')?.reason === 'ower', 'discount keeps its reason');
  assert(d.events.map((e: any) => e.time).join(',') === '13:27,14:00,15:00,19:00', `in order of time (got ${d.events.map((e: any) => e.time)})`);
  assert(d.payments.length === 1 && d.payments[0].count === 2, 'payments by method');
  const stats = shiftStats(sid);
  assert(stats?.hours === 18, 'shiftStats agrees');
}

console.log('Wrong requests');
{
  let e1: any = null; try { shiftDetail(999999, '2026-12-08'); } catch (e) { e1 = e; }
  assert(e1 instanceof ShiftDetailError && e1.statusCode === 404, 'unknown shift → 404');
  let e2: any = null; try { shiftDetail(sid, '2026-12-01'); } catch (e) { e2 = e; }
  assert(e2 instanceof ShiftDetailError && e2.statusCode === 404, 'shift asked on the wrong day → 404');
  let e3: any = null; try { shiftDetail(sid, 'yesterday'); } catch (e) { e3 = e; }
  assert(e3 instanceof ShiftDetailError && e3.statusCode === 400, 'bad date → 400');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
