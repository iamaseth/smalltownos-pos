/**
 * BackStreet Riverside — Shift report: morning (08:00–17:00) and evening (17:00–close).
 * Sales split by paid time (after midnight stays in the evening), food % of sales and of free items,
 * labour by usual shift (salary ÷ 26; "both" half each; days off), event fees and performers' free
 * drinks, staff food, fixed costs from Payables split by hours open; tips and wages from the drawer
 * are not counted again; market cash is shown, not taken off again. Who may see what.
 * Run: node tests/run-electron-node-test.cjs tests/shift-profit.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-shift-profit-'));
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
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { shiftProfitRoutes } = require('../main/routes/shift-profit');
const { shiftProfit, setUsualShift } = require('../main/services/shift-profit');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

async function main() {
  initDatabase();
  const db = getDatabase();
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00' });
  const addUser = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@sp.test`, role);
  addUser('u-owner', 'thida/main', 'owner'); addUser('u-ly', 'ly', 'manager'); addUser('u-bobo', 'bobo', 'manager');
  addUser('u-mose', 'mose', 'server'); addUser('u-neang', 'neang', 'server'); addUser('u-pich', 'pich', 'server');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('u-ly', 'reports.shift', 'allow', 'u-owner')`).run();

  // Wed 9 Dec 2026. Local = UTC + 7.
  let n = 0;
  const bill = (paidUtc: string, total: number, discount = 0) => {
    n += 1;
    const oid = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, ?, ?)`).run(`SP-${n}`, total, paidUtc, paidUtc).lastInsertRowid);
    db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at, discount_amount) VALUES (?, ?, ?, ?, 'paid', '[]', ?, ?, ?)`).run(`SPB-${n}`, oid, total, total, paidUtc, paidUtc, discount);
    return oid;
  };
  bill('2026-12-09 03:00:00', 40);        // 10:00 morning
  bill('2026-12-09 09:30:00', 60, 5);     // 16:30 morning (before 17:00)
  bill('2026-12-09 10:30:00', 100);       // 17:30 evening
  bill('2026-12-09 17:30:00', 50);        // 00:30 next day → still the 9th's evening
  db.prepare("INSERT INTO products (id, name, price) VALUES ('p-sp', 'Test', 1)").run();
  const oid = bill('2026-12-09 12:00:00', 0);
  const comp = (reason: string, price: number) => db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, total, status, comped_at, comp_reason, created_at, updated_at) VALUES (?, 'p-sp', 'Test', 1, ?, 0, 0, 'served', '2026-12-09 12:00:00', ?, datetime('now'), datetime('now'))`).run(oid, price, reason);
  comp('entertainer', 10); comp('staff_meal', 20); comp('complaint', 30);  // all 19:00 evening
  db.prepare("INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES ('u-ly', 'ly', '2026-12-09 01:00:00', 'open')").run();
  const out = (at: string, cents: number, reason: string) => db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, reason, created_by, created_at, cash_session_id) VALUES ('2026-12-09', 'pay_out', ?, ?, 'u-ly', ?, 1)`).run(cents, reason, at);
  out('2026-12-09 11:00:00', 3000, 'staff food fish rice');  // evening
  out('2026-12-09 11:05:00', 4000, 'dj paid cash');          // evening event
  out('2026-12-09 02:00:00', 2500, 'mango coconut');         // morning market
  out('2026-12-09 12:00:00', 150, 'Tip jar · bill INV-1');   // tips: not counted
  out('2026-12-09 12:10:00', 5000, 'Staff wages 2026-11 · mose'); // wages: labour, not counted again

  // Salaries: 26 dollars a day each.
  require('../main/services/staff-pay').listPay();
  for (const id of ['u-mose', 'u-neang', 'u-pich']) db.prepare(`INSERT INTO staff_pay (user_id, salary_cents) VALUES (?, 67600)`).run(id);
  setUsualShift('u-mose', { shift: 'morning', daysOff: [] }, 'test');
  setUsualShift('u-neang', { shift: 'both', daysOff: [] }, 'test');
  setUsualShift('u-pich', { shift: 'evening', daysOff: [2] }, 'test'); // Wednesday off

  // An event: Night, $35 fee.
  require('../main/services/events').weekPage?.('2026-12-07');
  db.prepare(`INSERT INTO event_types (id, name, colour, default_start, active, created_at, updated_at) VALUES ('t1', 'Live music', 'blue', '19:00', 1, datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO events (id, type_id, event_date, starts_at, status, created_by, created_at, updated_by, updated_at) VALUES ('e1', 't1', '2026-12-09', '19:00', 'planned', 'u-owner', datetime('now'), 'u-owner', datetime('now'))`).run();
  db.prepare(`INSERT INTO event_talent (id, name, colour, active, created_at, updated_at) VALUES ('tal1', 'Dara Band', 'blue', 1, datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO event_lineup (event_id, talent_id, fee_cents) VALUES ('e1', 'tal1', 3500)`).run();
  // Rent $310 a month, fixed (December has 31 days → $10 a day).
  require('../main/services/payees').listPayees?.();
  db.prepare(`INSERT INTO payees (name, kind, pay_kind, fixed_cents, created_at, updated_at) VALUES ('Landlord', 'rent', 'fixed', 31000, datetime('now'), datetime('now'))`).run();

  console.log('Wed 9 Dec, morning 08:00–17:00 and evening');
  const r = shiftProfit({ from: '2026-12-09', to: '2026-12-09' });
  const m = r.days[0].morning; const e = r.days[0].evening;
  assert(m.sales === 100 && m.bills === 2 && m.discounts === 5, `morning: $100 from 2 bills (10:00 and 16:30), $5 discount (got ${m.sales}, ${m.bills})`);
  assert(e.sales === 150 && e.bills === 3, `evening: $150; the 00:30 bill stays in the evening of the 9th (got ${e.sales}, ${e.bills})`);
  assert(m.food === 30, `morning food 30% of sales = $30 (got ${m.food})`);
  assert(e.food === 54 && e.freeItems === 30, `evening food = 30% of $150 + 30% of the $30 complaint item = $54 (got ${e.food})`);
  assert(m.labour === 39 && e.labour === 13, `labour: mose $26 + half of neang $13 = $39 morning; evening half of neang $13, pich off on Wednesday (got ${m.labour}, ${e.labour})`);
  assert(e.events === 78, `evening events: $35 fee + $40 DJ cash + 30% of the $10 performer drink = $78 (got ${e.events})`);
  assert(e.staffFood === 36, `evening staff food: $30 cash + 30% of the $20 staff meal = $36 (got ${e.staffFood})`);
  assert(m.marketPayouts === 25 && m.staffFood === 0, 'morning market cash $25 shown, not taken off again');
  const fixedDay = 10; const share = 9 / (9 + 9);
  assert(Math.abs(m.fixed - fixedDay * share) < 0.01 && Math.abs(e.fixed - fixedDay * (1 - share)) < 0.01, `rent $10 a day split by hours open (9 h / 9 h) (got ${m.fixed}, ${e.fixed})`);
  assert(m.left === 100 - 30 - 39 - 5 && m.labourPct === 39, `morning left $26, labour 39% of sales (got ${m.left}, ${m.labourPct})`);
  assert(e.left === Math.round((150 - 54 - 13 - 78 - 36 - 5) * 100) / 100, `evening left −$36 (got ${e.left})`);
  assert(r.events.length === 1 && r.events[0].shift === 'evening' && r.events[0].fees === 35, 'the event is listed on the evening');
  assert(r.fixedCosts.length === 1 && r.fixedCosts[0].usd === 310, 'fixed costs listed from Payables');
  assert(r.byHour.some((h: any) => h.hour === 0 && h.shift === 'evening'), 'sales by hour keep 00:00 in the evening');
  assert(r.people === null, 'no one\'s pay unless asked with Staff pay');

  console.log('Who may see it');
  const app = express(); app.use(express.json());
  app.use((req: any, res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).end(); } });
  app.use('/api/shift-profit', shiftProfitRoutes);
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;
  const q = '/api/shift-profit?from=2026-12-09&to=2026-12-09';
  const owner = await request(app).get(q).set('Authorization', tok('u-owner', 'owner'));
  assert(owner.status === 200 && Array.isArray(owner.body.people) && owner.body.people.some((p: any) => p.name === 'mose' && p.dailyCost === 26), 'Office sees it, with each person\'s daily cost');
  const ly = await request(app).get(q).set('Authorization', tok('u-ly', 'manager'));
  assert(ly.status === 200 && ly.body.people === null, 'a manager with "reports · shift" sees shift totals, not each person\'s pay');
  assert((await request(app).get(q).set('Authorization', tok('u-bobo', 'manager'))).status === 403, 'a manager without it cannot');
  assert((await request(app).put('/api/shift-profit/settings').set('Authorization', tok('u-ly', 'manager')).send({ foodPct: 10 })).status === 403, 'only Office changes the settings');
  assert((await request(app).put('/api/shift-profit/usual/u-mose').set('Authorization', tok('u-ly', 'manager')).send({ shift: 'evening' })).status === 403, 'only Staff pay changes who works which shift');
  const s = await request(app).put('/api/shift-profit/settings').set('Authorization', tok('u-owner', 'owner')).send({ morningEnd: '16:00' });
  assert(s.status === 200 && s.body.morningEnd === '16:00', 'Office can move the end of the morning');
  const r2 = shiftProfit({ from: '2026-12-09', to: '2026-12-09' });
  assert(r2.days[0].morning.bills === 1, 'with morning to 16:00, the 16:30 bill moves to the evening');
  assert((await request(app).put('/api/shift-profit/settings').set('Authorization', tok('u-owner', 'owner')).send({ morningStart: '18:00', morningEnd: '17:00' })).status === 400, 'morning must end after it starts');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
