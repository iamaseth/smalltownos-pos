/**
 * BackStreet Riverside — Office → Reports → Promotions and free items: happy hour (automatic price and the
 * old separate buttons, outside the hours), discounts on bills with coupons split out, free items, removed
 * items with reasons, the business day (00:45 counts for the evening before), hidden emails in typed text.
 * Run: node tests/run-electron-node-test.cjs tests/promotions-report.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-promotions-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' }, safeStorage: { isEncryptionAvailable: () => false } };
  return originalLoad.apply(this, arguments as any);
};
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { promotionsReport, cleanText, PromotionsReportError } = require('../main/services/promotions-report');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

initDatabase();
const db = getDatabase();
upsertSettings({
  country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00',
  special_price_events: JSON.stringify([{ id: 'hh', name: 'Happy Hour', enabled: true, mode: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], date: null, start: '15:00', end: '19:10', items: [{ product_id: 'p-angkor', price: 0.75 }], show_banner: true, show_on_buttons: true, manual_until: null }]),
  coupons: JSON.stringify([{ id: 'c1', code: 'BREAKFAST', name: 'Free juice with breakfast', kind: 'amount_bill', value: 2, active: true }]),
});
for (const [id, name, role] of [['u-ly', 'ly', 'manager'], ['u-bobo', 'bobo', 'server'], ['u-own', 'owner', 'owner']]) {
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@test`, role);
}
db.prepare("INSERT INTO products (id, name, price) VALUES ('p-angkor', 'Angkor Draft', 1.5)").run();
db.prepare("INSERT INTO products (id, name, price) VALUES ('p-tile', 'Angkor Draft Happy Hour', 0.75)").run();
db.prepare("INSERT INTO products (id, name, price) VALUES ('p-jd', 'Jack Daniel''s', 4)").run();
let n = 0;
// utc 'YYYY-MM-DD HH:MM:SS'; Phnom Penh = UTC+7
const order = (utc: string, items: [string, string, number, number][], bill?: { discount?: number; type?: string; value?: number; reason?: string }) => {
  n += 1;
  const sub = items.reduce((a, [, , q, p]) => a + q * p, 0);
  const id = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, user_id, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, 'u-bobo', ?, ?)`).run(`PR-${n}`, sub, utc, utc).lastInsertRowid);
  const itemIds = items.map(([pid, name, q, p]) => Number(db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'served', ?, ?)`).run(id, pid, name, q, p, q * p, q * p, utc, utc).lastInsertRowid));
  const disc = bill?.discount ?? 0;
  db.prepare(`INSERT INTO bills (bill_number, order_id, total, subtotal, paid_amount, payment_status, discount_amount, discount_type, discount_value, discount_reason, payment_details, paid_at, created_at) VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, '[]', ?, ?)`)
    .run(`PRB-${n}`, id, sub - disc, sub, sub - disc, disc, bill?.type ?? null, bill?.value ?? null, bill?.reason ?? null, utc, utc);
  return { id, itemIds };
};

// Happy hour, 2 Dec: automatic price at 16:00 local (inside); old button at 16:30 (inside) and 20:00 (outside)
order('2026-12-02 09:00:00', [['p-angkor', 'Angkor Draft · Happy Hour', 4, 0.75]]);
order('2026-12-02 09:30:00', [['p-tile', 'Angkor Draft Happy Hour', 2, 0.75]]);
order('2026-12-02 13:00:00', [['p-tile', 'Angkor Draft Happy Hour', 3, 0.75], ['p-angkor', 'Angkor Draft', 1, 1.5]]);
// 3 Dec 00:45 local (after midnight): the old button, counts for 2 Dec, outside the hours
order('2026-12-02 17:45:00', [['p-tile', 'Angkor Draft Happy Hour', 1, 0.75]]);
// Discounts: 20% with reason "owner" by ly; a coupon; one typed with an email
const d1 = order('2026-12-02 14:00:00', [['p-jd', "Jack Daniel's", 2, 4]], { discount: 1.6, type: 'percentage', value: 20, reason: 'owner' });
db.prepare(`INSERT INTO order_audit_log (order_id, actor_user_id, action, details_json, created_at) VALUES (?, 'u-ly', 'order_discount_applied', '{}', '2026-12-02 14:00:00')`).run(d1.id);
order('2026-12-02 02:00:00', [['p-jd', "Jack Daniel's", 1, 4]], { discount: 2, type: 'amount', value: 2, reason: 'Coupon BREAKFAST · Free juice' });
order('2026-12-02 14:30:00', [['p-jd', "Jack Daniel's", 1, 4]], { discount: 0.4, type: 'percentage', value: 10, reason: 'friend someone@gmail.com' });
// Free item: JD for the owner, approved by ly, 21:00 local
const f = order('2026-12-02 14:10:00', [['p-jd', "Jack Daniel's", 1, 4]]);
db.prepare(`UPDATE order_items SET comped_at = '2026-12-02 14:10:00', comp_reason = 'owner_comp', comp_approved_by = 'u-ly', subtotal = 0, total = 0 WHERE id = ?`).run(f.itemIds[0]);
// Removed: wrong item 1 minute after ordering; changed mind 45 minutes after, note with an email
const r1 = order('2026-12-02 12:00:00', [['p-jd', "Jack Daniel's", 1, 4], ['p-angkor', 'Angkor Draft', 2, 1.5]]);
db.prepare(`UPDATE order_items SET status = 'cancelled' WHERE id IN (?, ?)`).run(r1.itemIds[0], r1.itemIds[1]);
db.prepare(`INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'u-bobo', 'item_cancelled', ?, '2026-12-02 12:01:00')`).run(r1.id, r1.itemIds[0], JSON.stringify({ reason: 'wrong_item' }));
db.prepare(`INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'u-bobo', 'item_cancelled', ?, '2026-12-02 12:45:00')`).run(r1.id, r1.itemIds[1], JSON.stringify({ reason: 'customer_changed_mind', approved_by: 'u-ly', note: 'borina@example.com' }));
// Change button before 13 Dec: saved as "changed mind" with a "Changed to …" note → counted as a changed order.
const r3 = order('2026-12-02 13:00:00', [['p-jd', "Jack Daniel's", 1, 4]]);
db.prepare(`UPDATE order_items SET status = 'cancelled' WHERE id = ?`).run(r3.itemIds[0]);
db.prepare(`INSERT INTO order_audit_log (order_id, order_item_id, actor_user_id, action, details_json, created_at) VALUES (?, ?, 'u-bobo', 'item_cancelled', ?, '2026-12-02 13:01:00')`).run(r3.id, r3.itemIds[0], JSON.stringify({ reason: 'customer_changed_mind', note: 'Changed to Absolut' }));
// Outside the period (4 Dec): not counted
order('2026-12-04 09:00:00', [['p-angkor', 'Angkor Draft · Happy Hour', 10, 0.75]]);

const r = promotionsReport({ from: '2026-12-01', to: '2026-12-02' });
console.log('Happy hour');
assert(r.happyHour.window.start === '15:00' && r.happyHour.window.end === '19:10', 'the happy-hour hours come from the till setting (15:00–19:10)');
assert(r.happyHour.glasses === 10, `10 happy-hour glasses, the full-price one not counted (got ${r.happyHour.glasses})`);
assert(r.happyHour.taken === 7.5 && r.happyHour.fullPrice === 15 && r.happyHour.givenUp === 7.5, `$7.50 taken, $15 at full price, $7.50 given up (got ${r.happyHour.taken}/${r.happyHour.fullPrice})`);
assert(r.happyHour.byItem.length === 1 && r.happyHour.byItem[0].name === 'Angkor Draft', 'old buttons and the automatic price are one drink: Angkor Draft');
assert(r.happyHour.outside.glasses === 4 && r.happyHour.outside.givenUp === 3, `old buttons outside the hours: 4 glasses, $3 (got ${r.happyHour.outside.glasses})`);
const day2 = r.happyHour.days.find((d: any) => d.date === '2026-12-02');
assert(!!day2 && day2.glasses === 10 && day2.last === '00:45', 'the 00:45 glass counts for 2 Dec (business day starts 08:00)');
const h20 = r.happyHour.byHour.find((h: any) => h.name === '20');
assert(!!h20 && h20.inside === false && r.happyHour.byHour.find((h: any) => h.name === '16')?.inside === true, 'hours marked inside or outside');

console.log('Discounts and coupons');
assert(r.discounts.count === 2 && r.discounts.amount === 2, `2 discounts, $2, the coupon not among them (got ${r.discounts.count}, ${r.discounts.amount})`);
const own = r.discounts.rows.find((x: any) => x.reason === 'owner');
assert(!!own && own.by === 'ly' && own.percent === 20 && own.amount === 1.6 && own.time === '21:00', 'each discount: time, %, amount, who gave it, reason');
assert(r.discounts.rows.some((x: any) => x.reason === 'friend') && !JSON.stringify(r).includes('@'), 'an email typed in a reason is hidden');
const bf = r.coupons.find((c: any) => c.code === 'BREAKFAST');
assert(!!bf && bf.uses === 1 && bf.given === 2 && bf.name === 'Free juice with breakfast', 'coupon BREAKFAST: used once, $2 given');

console.log('Free items and removed');
assert(r.freeItems.count === 1 && r.freeItems.amount === 4, `free: 1 item, $4 at menu price (got ${r.freeItems.amount})`);
assert(r.freeItems.rows[0].reason === 'Owner' && r.freeItems.rows[0].approvedBy === 'ly', 'free item: reason Owner, approved by ly');
assert(r.freeItems.dayNight.some((g: any) => g.name.startsWith('Night') && g.count === 1), 'free item at 21:00 is night');
assert(r.removed.count === 4 && r.removed.amount === 11, `removed: 4 items, $11 (got ${r.removed.count}, ${r.removed.amount})`);
assert(r.removed.rows.some((x: any) => x.reason === 'Changed order' && x.item === "Jack Daniel's" && x.time === '20:01'), 'old Change-button removal counted as "Changed order", not "changed mind"');
assert(r.removed.byReason.filter((g: any) => g.name === 'Customer changed mind').every((g: any) => g.count === 2), 'only the real mind-change stays under "Customer changed mind"');
const late = r.removed.rows.find((x: any) => x.reason === 'Customer changed mind');
assert(!!late && late.approvedBy === 'ly' && late.minutesAfter === 45, 'each removal: reason, approver, minutes after ordering');
assert(r.removed.afterOrdering[0].count === 2 && r.removed.afterOrdering[3].count === 2, 'grouped by how long after ordering');

console.log('Totals and limits');
assert(r.givenAway === 8 && r.sales > 0, `given away = discounts + free + coupons = $8 (got ${r.givenAway})`);
assert(r.events.available === false, 'no Events yet: the events part says so');
let threw = false; try { promotionsReport({ from: '2026-12-03', to: '2026-12-01' }); } catch (e) { threw = e instanceof PromotionsReportError; }
assert(threw, 'end before start is refused');
assert(cleanText('call 012 345 678 please') === 'call  please' || cleanText('call 012 345 678 please') === 'call please', 'phone numbers are hidden too');

// A late set at Riverside, 23:40–02:40 on Fri 11 Dec (Phnom Penh = UTC+7): a bill at 01:30 Saturday morning
// (18:30 UTC on the 11th) belongs to it; a Bassac Lane act never shows.
{
  const acts = require('../main/services/event-acts');
  const dj = acts.addAct({ name: 'Late DJ', usualFeeCents: 9000 }).id;
  acts.saveBooking({ venue: 'riverside', talentId: dj, date: '2026-12-11', start: '23:40', end: '02:40' }, 'u-bobo');
  acts.saveBooking({ venue: 'bassac', talentId: dj, date: '2026-12-11', start: '20:00' }, 'u-bobo');
  order('2026-12-11 18:30:00', [['p-angkor', 'Angkor Draft', 10, 1.5]]);
  const ev = promotionsReport({ from: '2026-12-11', to: '2026-12-11' }).events;
  assert(ev.available && ev.rows.length === 1, 'only the Riverside act');
  assert(ev.rows[0].sales === 15 && ev.rows[0].end === '03:40' && ev.rows[0].fees === 90, `sales after midnight count for the late set (got $${ev.rows[0].sales}, ends ${ev.rows[0].end})`);
  assert(ev.byTalent.length === 1 && ev.byTalent[0].name === 'Late DJ', 'by act');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
