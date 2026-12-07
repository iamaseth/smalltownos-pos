/**
 * BackStreet Office — Day check: who may open it, and how each kind of payment is shown.
 * One business day with: QR matched, QR with no money, cash rung but paid by QR, a card ticket,
 * a short cash shift, a balanced shift, and bank money with no ticket.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-office-day-'));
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
const { officeRoutes } = require('../main/routes/office');
const { addDeposits } = require('../main/services/bank-check');
const { officeDay } = require('../main/services/office-day');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

// Test-only server, bearer tokens and no cookies; rate-limited like the real one.
const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  try {
    const user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()) as any;
    req.user = user; next();
  } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/office', officeRoutes);
const token = (role: string, extra: Record<string, unknown> = {}) => jwt.sign({ userId: `u-${role}`, role, tenantId: 1, ...extra }, getJWTSecret(), { expiresIn: '1h' });

async function main() {
  initDatabase();
  const db = getDatabase();
  for (const role of ['owner', 'manager', 'cashier']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role, `${role}@office.test`, role);
  }
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00', usd_khr_exchange_rate: '4100' });
  const aclId = Number((db.prepare("INSERT INTO payment_methods (name) VALUES ('ACLEDA') ON CONFLICT(name) DO UPDATE SET name = name RETURNING id").get() as { id: number }).id);

  // Two shifts on 5 Dec (Phnom Penh = UTC+7): day 11:00–16:30 short $14, night 16:30–01:30 balanced.
  const shift = (opened: string, closed: string, name: string, expected: number, actual: number) => {
    const id = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status, closed_at) VALUES ('u-owner', ?, ?, 10000, 'closed', ?)`)
      .run(name, opened, closed).lastInsertRowid);
    db.prepare(`INSERT INTO cash_reconciliations (session_id, cutoff_at, rate_khr_per_usd, expected_usd_cents, expected_khr_riel, expected_combined_usd_cents, actual_usd_cents, actual_khr_riel, variance_usd_cents, variance_khr_riel, variance_combined_usd_cents, status, created_at)
      VALUES (?, ?, 4100, ?, 0, ?, ?, 0, ?, 0, ?, ?, ?)`).run(id, closed, expected, expected, actual, actual - expected, actual - expected, actual === expected ? 'balanced' : 'pending_review', closed);
    return id;
  };
  const day = shift('2026-12-05 04:00:00', '2026-12-05 09:30:00', 'thida', 15000, 13600);
  const night = shift('2026-12-05 09:30:00', '2026-12-05 18:30:00', 'bobo', 12000, 12000);
  let n = 0;
  const sale = (utc: string, amount: number, session: number, line: Record<string, unknown>) => {
    n += 1;
    const orderId = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, ?, ?)`)
      .run(`ORD-20261205-${String(n).padStart(4, '0')}`, amount, utc, utc).lastInsertRowid);
    db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at) VALUES (?, ?, ?, ?, 'paid', ?, ?, ?)`)
      .run(`B-OD-${n}`, orderId, amount, amount, JSON.stringify([{ amount, timestamp: utc, taken_by_name: 'thida', cash_session_id: session, ...line }]), utc, utc);
  };
  const qr = { method: 'ACLEDA', payment_method_id: aclId };
  sale('2026-12-05 05:00:00', 9.5, day, qr);              // 12:00 QR, bank got it
  sale('2026-12-05 05:30:00', 12, day, qr);               // 12:30 QR, no money
  sale('2026-12-05 06:00:00', 17.25, day, { method: 'cash' }); // 13:00 rung cash, bank got it by QR
  sale('2026-12-05 06:10:00', 20, day, { method: 'cash' });    // 13:10 cash, in the short shift
  sale('2026-12-05 07:00:00', 15, day, { method: 'card' });    // 14:00 card
  sale('2026-12-05 12:00:00', 8, night, { method: 'cash' });   // 19:00 cash, balanced shift
  sale('2026-12-05 13:00:00', 6, night, qr);              // 20:00 QR, bank got it
  addDeposits([
    'Received  9.50 USD from A PERSON,ABA Bank by KHQR,on 05-Dec-2026 11:59AM, at X , STAND:1 (Hash. aaaa0001).',
    'Received  17.25 USD from B PERSON,ABA Bank by KHQR,on 05-Dec-2026 12:59PM, at X , STAND:1 (Hash. aaaa0002).',
    'Received  6.00 USD from C PERSON,ABA Bank by KHQR,on 05-Dec-2026 07:59PM, at X , STAND:1 (Hash. aaaa0003).',
    'Received  3.25 USD from D PERSON,ABA Bank by KHQR,on 05-Dec-2026 09:00PM, at X , STAND:1 (Hash. aaaa0004).',
    'Received  500.00 USD from E PERSON,ABA Bank by KHQR,on 05-Dec-2026 09:30PM, at X , STAND:1 (Hash. aaaa0005).',
  ].join('\n'), null);

  console.log('\nWho may open Office');
  const owner = await request(app).get('/api/office/day?date=2026-12-05').set('Authorization', `Bearer ${token('owner')}`);
  assert(owner.status === 200, 'the owner can open Office');
  for (const role of ['manager', 'cashier']) {
    const r = await request(app).get('/api/office/day?date=2026-12-05').set('Authorization', `Bearer ${token(role)}`);
    assert(r.status === 403, `a ${role} is refused (got ${r.status})`);
  }
  const phone = await request(app).get('/api/office/me').set('Authorization', `Bearer ${token('owner', { phoneLink: 'x' })}`);
  assert(phone.status === 403, 'a staff phone link is refused, even with an owner role');
  const none = await request(app).get('/api/office/me');
  assert(none.status === 401, 'no login is refused');
  const bad = await request(app).get('/api/office/day?date=2026-13-40').set('Authorization', `Bearer ${token('owner')}`);
  assert(bad.status === 400, 'a bad date is refused');

  console.log('\nThe day');
  const d = officeDay('2026-12-05');
  assert(d.shifts.length === 2, `two shifts (got ${d.shifts.length})`);
  const [dayShift, nightShift] = d.shifts;
  assert(dayShift.cashier === 'thida' && dayShift.cash.status === 'short' && dayShift.cash.differenceUsd === -14, 'the day shift is short $14.00');
  assert(nightShift.cash.status === 'balanced', 'the night shift is balanced');
  const st = (amount: number, method: string) => d.shifts.flatMap((s: any) => s.tickets).find((t: any) => t.amount === amount && t.method === method)?.status;
  assert(st(9.5, 'qr') === 'ok', 'QR with a bank message is proven');
  assert(st(12, 'qr') === 'no_money', 'QR with no bank message is "no money"');
  assert(st(17.25, 'cash') === 'bank_got_it', 'a cash ticket the bank got by QR is flagged');
  assert(st(20, 'cash') === 'shift_short', 'other cash in the short shift is "in a short shift", not red');
  assert(st(15, 'card') === 'to_verify', 'card waits for the card payout check');
  assert(st(8, 'cash') === 'ok', 'cash in a balanced shift is proven');
  assert(dayShift.counts.notMatched === 2 && dayShift.counts.inShiftOff === 1, 'the day shift has 2 wrong tickets and 1 in the short drawer');
  assert(d.bankOnly.length === 2 && d.bankOnly.some((b: any) => b.status === 'large' && b.amount === 500) && d.bankOnly.some((b: any) => b.status === 'bank_only' && b.amount === 3.25), 'bank money with no ticket: $3.25 and the $500 (large)');
  assert(d.summary.problems === 5, `5 things to check: 2 tickets, 1 short shift, 2 bank lines (got ${d.summary.problems})`);
  assert(d.summary.qr.matched === 2 && d.summary.qr.noMoney === 1, 'QR summary: 2 matched, 1 no money');
  const times = dayShift.tickets.map((t: any) => t.time);
  assert(times[0] === '12:00' && times[times.length - 1] === '14:00', 'times are shown in local time, in order');
  const empty = officeDay('2026-12-01');
  assert(empty.shifts.length === 0 && empty.summary.problems === 0, 'a day with nothing shows nothing to check');
  const json = JSON.stringify(d);
  assert(!/PERSON/.test(json), 'no payer names anywhere in the day');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
