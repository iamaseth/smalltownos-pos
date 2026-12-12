/**
 * BackStreet Riverside — Change payment on a paid ticket (rung QR, guest paid cash…).
 * Only while the shift is open; the drawer's expected cash moves at once; the line keeps its place;
 * a double tap changes nothing twice; a closed shift is refused; Office → Cashiers counts it.
 * Run: node tests/run-electron-node-test.cjs tests/payment-change.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-pay-change-'));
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
const { paymentChangeRoutes } = require('../main/routes/payment-change');
const { changePayment, openShiftPayments } = require('../main/services/payment-change');
const { sessionExpectedCash } = require('../main/routes/cash-closures');
const { expectedByCurrency } = require('../main/routes/cash-handover');
const { cashierPerformance } = require('../main/services/office-performance');
const { phoneRequestProblem } = require('../main/services/phone-access');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/payment-changes', paymentChangeRoutes);
const token = (role: string) => jwt.sign({ userId: `u-${role}`, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' });

async function main() {
  initDatabase();
  const db = getDatabase();
  for (const role of ['owner', 'cashier']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role === 'cashier' ? 'ly' : 'thida', `${role}@pc.test`, role);
  }
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00', usd_khr_exchange_rate: '4100' });
  const aclId = Number((db.prepare("INSERT INTO payment_methods (name) VALUES ('ACLEDA') ON CONFLICT(name) DO UPDATE SET name = name RETURNING id").get() as { id: number }).id);

  const nowUtc = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const closedId = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status, closed_at) VALUES ('u-cashier', 'ly', datetime('now', '-5 hours'), 0, 'closed', datetime('now', '-2 hours'))`).run().lastInsertRowid);
  const openId = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status) VALUES ('u-cashier', 'ly', datetime('now', '-90 minutes'), 0, 'open')`).run().lastInsertRowid);
  let n = 0;
  const sale = (amount: number, session: number, lines: Record<string, unknown>[]) => {
    n += 1;
    const orderId = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, ?, ?)`)
      .run(`ORD-PC-${n}`, amount, nowUtc, nowUtc).lastInsertRowid);
    return Number(db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at) VALUES (?, ?, ?, ?, 'paid', ?, ?, ?)`)
      .run(`B-PC-${n}`, orderId, amount, amount, JSON.stringify(lines.map((l) => ({ timestamp: nowUtc, taken_by: 'u-cashier', taken_by_name: 'ly', cash_session_id: session, amount_omitted: false, ...l }))), nowUtc, nowUtc).lastInsertRowid);
  };
  const qr = (amount: number) => ({ method: 'ACLEDA', payment_method_id: aclId, amount, requested_amount: amount });
  const qrBill = sale(11.25, openId, [qr(11.25)]);
  const splitBill = sale(30, openId, [{ method: 'card', amount: 10, requested_amount: 10 }, qr(20)]);
  const oldBill = sale(5, closedId, [qr(5)]);
  const session = db.prepare('SELECT * FROM cash_sessions WHERE id = ?').get(openId);
  const end = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const cashBefore = sessionExpectedCash(db, session, end);
  const usdBefore = expectedByCurrency(db, session, end).expected_usd_cents;

  console.log('The open shift list');
  {
    const list = openShiftPayments(db, 'qr');
    assert(list.sessionId === openId, 'it is the open shift');
    assert(list.payments.length === 2 && list.payments.every((p: any) => p.kind === 'qr'), 'only this shift\'s QR lines (not the closed shift\'s)');
  }

  console.log('QR → cash (dollars)');
  {
    const res = await request(app).post('/api/payment-changes').set('Authorization', `Bearer ${token('cashier')}`)
      .send({ bill_id: qrBill, line_index: 0, from: 'qr', to: 'cash' });
    assert(res.status === 200 && res.body.to === 'Cash', 'the cashier changes it');
    const line = JSON.parse((db.prepare('SELECT payment_details FROM bills WHERE id = ?').get(qrBill) as any).payment_details)[0];
    assert(line.method === 'cash' && line.payment_method_id === undefined, 'the line is now cash');
    assert(line.amount === 11.25 && line.taken_by_name === 'ly' && line.timestamp === nowUtc, 'amount, who rang it and when stay the same');
    assert(line.cash_usd_in === 11.25 && line.tendered_amount === 11.25 && line.change_amount === 0, 'shaped like a real cash line (dollars in)');
    assert(Array.isArray(line.changes) && line.changes[0].from === 'qr' && line.changes[0].by_name === 'ly', 'the change is written on the line');
    const s2 = sessionExpectedCash(db, session, end);
    assert(Math.round(s2 - cashBefore) === 1125, `drawer expects $11.25 more (${cashBefore} → ${s2})`);
    const byCur = expectedByCurrency(db, session, end);
    assert(byCur.expected_usd_cents - usdBefore === 1125 && byCur.untracked_cash_lines === 0, 'closing count expects $11.25 more, with a dollar/riel split');
    const again = await request(app).post('/api/payment-changes').set('Authorization', `Bearer ${token('cashier')}`)
      .send({ bill_id: qrBill, line_index: 0, from: 'qr', to: 'cash' });
    assert(again.status === 409 && again.body.code === 'already_changed', 'a double tap changes nothing twice');
    assert(Math.round(sessionExpectedCash(db, session, end) - cashBefore) === 1125, 'drawer still $11.25 more');
    const audit = db.prepare("SELECT COUNT(*) AS c FROM order_audit_log WHERE action = 'payment_method_changed'").get() as any;
    assert(audit.c === 1, 'one entry in the order log');
  }

  console.log('Split ticket, riel, and back');
  {
    changePayment(db, { billId: splitBill, lineIndex: 1, from: 'qr', to: 'cash', riel: true, userId: 'u-cashier' });
    const lines = JSON.parse((db.prepare('SELECT payment_details FROM bills WHERE id = ?').get(splitBill) as any).payment_details);
    assert(lines.length === 2 && lines[0].method === 'card' && lines[1].method === 'cash', 'only the chosen part changed; the line keeps its place');
    assert(lines[1].cash_khr_in === 82000 && lines[1].cash_usd_in === 0, '$20 in riel = 82,000 ៛');
    assert(expectedByCurrency(db, session, end).expected_khr_riel === 82000, 'closing count expects 82,000 ៛');
    changePayment(db, { billId: splitBill, lineIndex: 1, from: 'cash', to: 'qr', userId: 'u-owner' });
    const back = JSON.parse((db.prepare('SELECT payment_details FROM bills WHERE id = ?').get(splitBill) as any).payment_details)[1];
    assert(back.method === 'ACLEDA' && back.payment_method_id === aclId && back.cash_khr_in === undefined && back.tendered_amount === undefined, 'back to QR: cash fields gone');
    assert(back.changes.length === 2, 'both changes kept on the line');
    assert(expectedByCurrency(db, session, end).expected_khr_riel === 0, 'riel no longer expected');
  }

  console.log('Refused');
  {
    const closed = await request(app).post('/api/payment-changes').set('Authorization', `Bearer ${token('cashier')}`)
      .send({ bill_id: oldBill, line_index: 0, from: 'qr', to: 'cash' });
    assert(closed.status === 409 && closed.body.code === 'shift_closed', 'a closed shift\'s ticket is refused (owner fixes it in the Office)');
    const same = await request(app).post('/api/payment-changes').set('Authorization', `Bearer ${token('cashier')}`)
      .send({ bill_id: qrBill, line_index: 0, from: 'cash', to: 'cash' });
    assert(same.status === 400, 'same method refused');
    const bad = await request(app).post('/api/payment-changes').set('Authorization', `Bearer ${token('cashier')}`)
      .send({ bill_id: qrBill, line_index: 3, from: 'cash', to: 'card' });
    assert(bad.status === 404, 'a line that is not there');
    assert(!!phoneRequestProblem('POST', '/api/payment-changes', true), 'staff phones cannot change payments (till only)');
  }

  console.log('Office → Cashiers');
  {
    const today = new Date().toISOString().slice(0, 10);
    const perf = cashierPerformance(today.slice(0, 7), today, db);
    const ly = perf.people.find((p: any) => p.name === 'ly');
    assert(!!ly && ly.paymentChanges === 3, `ly rang 3 payments that were changed (got ${ly?.paymentChanges})`);
    assert(!!ly && ly.incidents.some((i: any) => i.kind === 'payment_changed' && i.note.includes('changed by thida')), 'shows who changed it when it was someone else');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
