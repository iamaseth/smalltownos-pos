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
const { addDeposits, setCardPayoutSenders } = require('../main/services/bank-check');
const { officeDay, officeWeek } = require('../main/services/office-day');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

// Test-only server, bearer tokens and no cookies; rate-limited like the real one.
const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json({ limit: '2mb' }));
// The deposit app is not behind the staff login: it checks the phone and the PIN itself.
app.use('/api/deposit-app', require('../main/routes/deposit-app').depositAppRoutes);
app.use((req: any, res: any, next: any) => {
  try {
    const user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()) as any;
    req.user = user; next();
  } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/office', officeRoutes);
app.use('/api/deposits', require('../main/routes/deposits').depositRoutes);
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
  const m = d.summary.money;
  assert(m.qrUsd === -8.75, `QR: $3.25 came with no ticket, $12 ticket got no money: -$8.75 (got ${m.qrUsd})`);
  assert(m.rungAsCashUsd === 17.25, 'the $17.25 rung as cash but paid by QR is money in the bank');
  assert(m.shortUsd === Math.round((m.cashUsd + m.rungAsCashUsd + m.qrUsd) * 100) / 100 && m.state === (m.shortUsd < -0.005 ? 'short' : m.shortUsd > 0.005 ? 'over' : 'balanced'), `short/over adds up (got ${JSON.stringify(m)})`);
  assert(m.salesUsd > 0 && m.cardWaiting >= 1 && m.cardWaitingUsd >= 15, 'total sales and card tickets waiting for payout');
  assert(dayShift.part === 'morning' || dayShift.part === 'night', 'each shift says day or night');
  const times = dayShift.tickets.map((t: any) => t.time);
  assert(times[0] === '12:00' && times[times.length - 1] === '14:00', 'times are shown in local time, in order');
  const empty = officeDay('2026-12-01');
  assert(empty.shifts.length === 0 && empty.summary.problems === 0, 'a day with nothing shows nothing to check');
  const json = JSON.stringify(d);
  assert(!/PERSON/.test(json), 'no payer names anywhere in the day');

  console.log('\nExplain');
  const ownerAuth = `Bearer ${token('owner')}`;
  const ticketKey = (amount: number, method: string) => officeDay('2026-12-05').shifts.flatMap((s: any) => s.tickets).find((t: any) => t.amount === amount && t.method === method)?.key;
  const noMoneyKey = ticketKey(12, 'qr');
  const mgr = await request(app).post('/api/office/explain').set('Authorization', `Bearer ${token('manager')}`).send({ date: '2026-12-05', key: noMoneyKey, reason: 'paid_other_way' });
  assert(mgr.status === 403, 'a manager cannot explain');
  const badReason = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: noMoneyKey, reason: 'tip' });
  assert(badReason.status === 400, 'a reason from another list is refused');
  const noNote = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: noMoneyKey, reason: 'other', note: '  ' });
  assert(noNote.status === 400, '"Other" needs a note');
  const okKey = ticketKey(9.5, 'qr');
  const notProblem = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: okKey, reason: 'other', note: 'x' });
  assert(notProblem.status === 404, 'a proven line cannot be explained');
  const done = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: noMoneyKey, reason: 'money_other_day', note: 'came on the 6th' });
  assert(done.body.summary.money.qrUsd !== m.qrUsd || done.body.summary.money.cashUsd !== m.cashUsd || done.body.summary.money.rungAsCashUsd !== m.rungAsCashUsd, 'an explained line drops out of short/over');
  assert(done.status === 200 && done.body.summary.problems === 4 && done.body.summary.explained === 1, `explaining one line leaves 4 to check (got ${done.body.summary?.problems})`);
  const explainedTicket = done.body.shifts.flatMap((s: any) => s.tickets).find((t: any) => t.key === noMoneyKey);
  assert(explainedTicket?.explanation?.reasonLabel === 'Money came on another day' && explainedTicket.explanation.note === 'came on the 6th' && explainedTicket.explanation.by === 'owner', 'the line shows the reason, the note and who explained it');
  assert(explainedTicket?.status === 'no_money', 'the ticket itself is unchanged');
  const again = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: noMoneyKey, reason: 'paid_other_way' });
  assert(again.status === 409, 'a line cannot be explained twice');

  // Make the day shift short by exactly the $17.25 rung as cash: one explanation closes both.
  db.prepare('UPDATE cash_reconciliations SET variance_usd_cents = -1725, variance_combined_usd_cents = -1725, actual_usd_cents = expected_usd_cents - 1725 WHERE session_id = ?').run(day);
  const linked = officeDay('2026-12-05');
  const rung = linked.shifts[0].tickets.find((t: any) => t.amount === 17.25);
  assert(rung?.links?.[0] === linked.shifts[0].key && linked.shifts[0].links?.includes(rung.key), 'the $17.25 rung as cash is linked to its shift short $17.25');
  const both = await request(app).post('/api/office/explain').set('Authorization', ownerAuth).send({ date: '2026-12-05', key: rung.key, reason: 'rung_wrong', withLinks: true });
  assert(both.status === 200 && both.body.summary.problems === 2 && both.body.summary.explained === 3, `one explanation closes the ticket and the shift (left ${both.body.summary?.problems})`);
  const shiftAfter = both.body.shifts[0];
  assert(shiftAfter.explanation?.reason === 'rung_wrong' && shiftAfter.explanation.alsoKeys.includes(rung.key), 'the shift says it was closed with the ticket');

  const undo = await request(app).post(`/api/office/explain/${shiftAfter.explanation.id}/undo`).set('Authorization', ownerAuth).send({ date: '2026-12-05' });
  assert(undo.status === 200 && undo.body.summary.problems === 4 && undo.body.summary.explained === 1, 'undo opens both linked lines again');
  const undoAgain = await request(app).post(`/api/office/explain/${shiftAfter.explanation.id}/undo`).set('Authorization', ownerAuth).send({ date: '2026-12-05' });
  assert(undoAgain.status === 404, 'undo twice is refused');
  const kept = db.prepare('SELECT COUNT(*) AS n FROM office_explanations').get() as { n: number };
  assert(kept.n === 3, 'undone explanations are kept, not deleted');

  console.log('\nRiel counted as dollars');
  db.prepare('UPDATE cash_reconciliations SET variance_usd_cents = 7317, variance_khr_riel = -300000, variance_combined_usd_cents = 0 WHERE session_id = ?').run(night);
  const swapped = officeDay('2026-12-05').shifts.find((sh: any) => sh.sessionId === night);
  assert(swapped?.cash.status === 'balanced' && swapped.cash.differenceUsd === 0 && swapped.cash.dollarsOnlyUsd === 73.17 && swapped.cash.differenceKhr === -300000, 'dollars +$73.17 and riel -300,000 together is balanced, not over');
  db.prepare('UPDATE cash_reconciliations SET variance_usd_cents = 0, variance_khr_riel = 0, variance_combined_usd_cents = 0 WHERE session_id = ?').run(night);

  console.log('\nCard payouts');
  const payoutMsg = 'Received  14.55 USD from CARD AGENT,ABA Bank by KHQR,on 06-Dec-2026 05:00PM, at X , STAND:1 (Hash. cccc0001).';
  addDeposits(payoutMsg, null);
  const sunBefore = officeDay('2026-12-06');
  assert(sunBefore.bankOnly.some((b: any) => b.amount === 14.55), 'before the agent is named, the payout is just bank money with no ticket');
  const named = await request(app).post('/api/office/card/settings').set('Authorization', ownerAuth).send({ senders: ['card agent'], feePercent: 3 });
  assert(named.status === 200 && named.body.senders[0] === 'CARD AGENT', 'the owner names the card agent');
  addDeposits(payoutMsg, null);
  const sunAfter = officeDay('2026-12-06');
  assert(!sunAfter.bankOnly.some((b: any) => b.amount === 14.55), 'uploading again labels it a card payout: no longer bank money with no ticket');
  const cp = await request(app).get('/api/office/card').set('Authorization', ownerAuth);
  const line = cp.body.payouts.find((x: any) => x.amountCents === 1455);
  assert(line?.suggestion?.from === '2026-12-05' && line.suggestion.to === '2026-12-05' && line.suggestion.salesCents === 1500 && line.suggestion.matches, 'Office suggests Saturday: card $15.00 less 3% = $14.55');
  assert((await request(app).get('/api/office/card').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open card payouts');
  const conf = await request(app).post('/api/office/card/confirm').set('Authorization', ownerAuth).send({ depositId: line.depositId, from: '2026-12-05', to: '2026-12-05' });
  assert(conf.status === 200 && conf.body.payouts.find((x: any) => x.amountCents === 1455)?.confirmed?.feeCents === 45, 'confirmed with a $0.45 fee');
  const satCard = officeDay('2026-12-05').shifts.flatMap((sh: any) => sh.tickets).filter((t: any) => t.method === 'card');
  assert(satCard.length > 0 && satCard.every((t: any) => t.status === 'ok' && t.paidOut === '2026-12-06'), 'Saturday\'s card tickets show "Paid out 6 Dec"');
  const twice = await request(app).post('/api/office/card/confirm').set('Authorization', ownerAuth).send({ depositId: line.depositId, from: '2026-12-05', to: '2026-12-05' });
  assert(twice.status === 409, 'a payout cannot be confirmed twice');
  const confirmedId = conf.body.payouts.find((x: any) => x.amountCents === 1455).confirmed.id;
  const undoCard = await request(app).post(`/api/office/card/${confirmedId}/undo`).set('Authorization', ownerAuth).send({});
  assert(undoCard.status === 200 && officeDay('2026-12-05').shifts.flatMap((sh: any) => sh.tickets).filter((t: any) => t.method === 'card').every((t: any) => t.status === 'to_verify'), 'undo puts the card tickets back to "to verify"');
  setCardPayoutSenders([]);

  console.log('\nWeek');
  const wk = officeWeek('2026-12-05');
  const wkDay = wk.days.find((x: any) => x.date === '2026-12-05');
  assert(wkDay && wkDay.short === officeDay('2026-12-05').summary.money.shortUsd && wkDay.money === officeDay('2026-12-05').summary.money.state, 'the week shows each day\'s short/over, same as the day');
  assert(wk.days.find((x: any) => x.date === '2026-12-01')?.money === 'none', 'a day with nothing has no short/over');
  assert(wk.start === '2026-11-30' && wk.end === '2026-12-06' && wk.days.length === 7, 'the week runs Monday 30 Nov to Sunday 6 Dec');
  const sat = wk.days.find((x: any) => x.date === '2026-12-05');
  assert(sat?.state === 'to_check' && sat.problems === 4 && sat.explained === 1, `Saturday shows 4 to check, 1 explained (got ${sat?.state} ${sat?.problems})`);
  assert(Math.abs(sat.sales - 87.75) < 0.001 && sat.cash === 45.25 && sat.card === 15 && sat.qr === 27.5, `Saturday sales add up by method (got ${sat?.sales})`);
  const mon = wk.days.find((x: any) => x.date === '2026-11-30');
  assert(mon?.state === 'empty' && mon.sales === 0, 'a day with no sales says so');
  const wkHttp = await request(app).get('/api/office/week?date=2026-12-05').set('Authorization', ownerAuth);
  assert(wkHttp.status === 200 && wkHttp.body.days.length === 7, 'the owner can open the week');
  const wkMgr = await request(app).get('/api/office/week?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`);
  assert(wkMgr.status === 403, 'a manager cannot open the week');

  console.log('\nDeposits');
  db.prepare(`INSERT INTO cash_envelopes (session_id, usd_cents, khr_riel, created_by, created_at) VALUES (?, 3600, 0, 'u-owner', '2026-12-05 09:30:00')`).run(day);
  db.prepare(`INSERT INTO cash_envelopes (session_id, usd_cents, khr_riel, created_by, created_at) VALUES (?, 2000, 4000, 'u-owner', '2026-12-05 18:30:00')`).run(night);
  const page = await request(app).get('/api/office/deposits').set('Authorization', ownerAuth);
  assert(page.status === 200 && page.body.inSafe.length === 2 && page.body.inSafe[0].usdCents === 3600 && page.body.inSafe[1].khrRiel === 4000, 'both envelopes wait in the safe, with their amounts');
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const base = { bank: 'ABA', on: '2026-12-06', usdCents: 5600, khrRiel: 4000, sessionIds: [day, night], photo };
  const post = (body: Record<string, unknown>, auth = ownerAuth) => request(app).post('/api/office/deposits').set('Authorization', auth).send(body);
  assert((await post(base, `Bearer ${token('manager')}`)).status === 403, 'a manager cannot record a deposit');
  assert((await post({ ...base, photo: '' })).status === 400, 'a deposit needs the receipt photo');
  assert((await post({ ...base, photo: 'data:text/html;base64,PGI+' })).status === 400, 'only an image is taken as the photo');
  assert((await post({ ...base, bank: 'Wing' })).status === 400, 'only ABA or ACLEDA');
  assert((await post({ ...base, on: '2099-01-01' })).status === 400, 'a deposit date cannot be in the future');
  assert((await post({ ...base, usdCents: 0, khrRiel: 0 })).status === 400, 'a deposit needs an amount');
  assert((await post({ ...base, sessionIds: [] })).status === 400, 'a deposit needs at least one envelope');
  const saved = await post({ ...base, usdCents: 5500, note: 'one dollar short at the bank' });
  assert(saved.status === 200 && saved.body.inSafe.length === 0, 'after the deposit nothing is left in the safe');
  const dep = saved.body.deposits[0];
  assert(dep.bank === 'ABA' && dep.on === '2026-12-06' && dep.usdCents === 5500 && dep.expectedUsdCents === 5600 && dep.expectedKhrRiel === 4000 && dep.shifts.length === 2, 'the deposit keeps the receipt amount and what the envelopes held');
  const dayAfter = officeDay('2026-12-05');
  assert(dayAfter.shifts.every((sh: any) => sh.banked?.on === '2026-12-06' && sh.banked.bank === 'ABA'), 'both shifts now show "Banked 6 Dec, ABA"');
  assert((await post(base)).status === 409, 'an envelope cannot go into two deposits');
  const pic = await request(app).get(`/api/office/deposits/${dep.id}/receipt`).set('Authorization', ownerAuth);
  assert(pic.status === 200 && String(pic.headers['content-type']).startsWith('image/png'), 'the owner can see the receipt photo');
  const picMgr = await request(app).get(`/api/office/deposits/${dep.id}/receipt`).set('Authorization', `Bearer ${token('manager')}`);
  assert(picMgr.status === 403, 'a manager cannot see the receipt photo');
  const undone = await request(app).post(`/api/office/deposits/${dep.id}/undo`).set('Authorization', ownerAuth).send({ note: 'wrong bank' });
  assert(undone.status === 200 && undone.body.inSafe.length === 2 && undone.body.deposits.length === 0, 'undo puts the envelopes back in the safe');
  assert(officeDay('2026-12-05').shifts.every((sh: any) => !sh.banked), 'the shifts no longer show as banked');
  const keptDep = db.prepare('SELECT COUNT(*) AS n FROM office_deposits WHERE undone_at IS NOT NULL').get() as { n: number };
  assert(keptDep.n === 1, 'an undone deposit is kept, not deleted');

  console.log('\nOffice start date');
  const setStart = (date: string | null, auth = ownerAuth) => request(app).post('/api/office/deposits/start').set('Authorization', auth).send({ date });
  assert((await setStart('2026-12-06', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot set the start date');
  assert((await setStart('06/12/2026')).status === 400, 'the start date must be a date');
  const started = await setStart('2026-12-06');
  assert(started.status === 200 && started.body.start === '2026-12-06' && started.body.inSafe.length === 0, 'envelopes before the start date are no longer listed as in the safe');
  assert(officeDay('2026-12-05').shifts.every((sh: any) => sh.banked?.bank === 'before'), 'their shifts show "Banked before Office"');
  assert((await post({ ...base, khrRiel: 4000 })).status === 400, 'an envelope from before the start date cannot go into a deposit');
  const cleared = await setStart(null);
  assert(cleared.status === 200 && cleared.body.start === null && cleared.body.inSafe.length === 2, 'removing the start date lists them again');

  console.log('\nBank deposit mini app');
  const cashierAuth = `Bearer ${token('cashier')}`;
  assert((await request(app).get('/api/deposits').set('Authorization', cashierAuth)).status === 403, 'a cashier cannot record deposits until the owner allows it');
  assert((await request(app).get('/api/deposits').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot either, by default');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('u-cashier', 'cash.bank-deposits', 'allow', 'u-owner')`).run();
  const staffView = await request(app).get('/api/deposits').set('Authorization', cashierAuth);
  assert(staffView.status === 200 && staffView.body.inSafe.length === 2 && Array.isArray(staffView.body.recent), 'once allowed, the cashier sees the envelopes in the safe');
  assert(staffView.body.deposits === undefined, 'staff see only the last few deposits, not the full history');
  const recorded = await request(app).post('/api/deposits').set('Authorization', cashierAuth)
    .send({ bank: 'ACLEDA', on: '2026-12-06', usdCents: 5600, khrRiel: 4000, sessionIds: [day, night], photo, wentBy: 'driver' });
  assert(recorded.status === 200 && recorded.body.inSafe.length === 0 && recorded.body.recent.length === 1, 'the cashier records the deposit with the receipt photo');
  const row = db.prepare('SELECT id, created_by_name, note, bank FROM office_deposits WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1').get() as any;
  assert(row.created_by_name === 'cashier' && row.bank === 'ACLEDA' && String(row.note).includes('Went to the bank: driver'), 'Office sees who recorded it and who went to the bank');
  assert((await request(app).post('/api/deposits').set('Authorization', cashierAuth).send({ bank: 'ABA', on: '2026-12-06', usdCents: 100, sessionIds: [day], photo })).status === 409, 'an envelope already banked cannot be recorded again');
  assert((await request(app).post(`/api/office/deposits/${row.id}/undo`).set('Authorization', cashierAuth).send({})).status === 403, 'only the owner can undo a deposit (in Office)');
  const ownerUndo = await request(app).post(`/api/office/deposits/${row.id}/undo`).set('Authorization', ownerAuth).send({ note: 'test' });
  assert(ownerUndo.status === 200 && ownerUndo.body.inSafe.length === 2, 'the owner undoes it in Office and the envelopes are back in the safe');

  console.log('\nMoney out');
  const before = JSON.stringify(officeDay('2026-12-05').shifts.map((sh: any) => sh.cash));
  const payOut = (session: number, usd: number, khr: number, reason: string, at: string) => Number(db.prepare(`INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, amount_khr_riel, reason, created_by, created_at, cash_session_id) VALUES ('2026-12-05', 'pay_out', ?, ?, ?, 'u-cashier', ?, ?)`)
    .run(usd, khr, reason, at, session).lastInsertRowid);
  payOut(day, 125, 0, 'Tip jar · bill INV-20261205-0004', '2026-12-05 05:10:00');
  payOut(day, 300, 0, 'Gasolin', '2026-12-05 05:20:00');
  const voided = payOut(day, 999, 0, 'mistake', '2026-12-05 05:25:00');
  db.prepare("UPDATE cash_drawer_movements SET voided_at = '2026-12-05 05:26:00', voided_by = 'u-owner' WHERE id = ?").run(voided);
  const marketMove = payOut(night, 2000, 8000, 'Market run', '2026-12-05 10:00:00');
  let poN = 0;
  const po = (kind: string, fields: Record<string, unknown>, lineType: string | null = null, supply = false) => {
    poN += 1;
    const cols = { number: `PO-T-${poN}`, kind, status: 'received', created_by: 'u-owner', created_at: '2026-12-05 03:00:00', updated_at: '2026-12-05 03:00:00', ...fields };
    const keys = Object.keys(cols);
    const id = Number(db.prepare(`INSERT INTO purchase_orders (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => (cols as any)[k])).lastInsertRowid);
    if (lineType || supply) db.prepare(`INSERT INTO purchase_order_lines (order_id, description, expense_type, created_at) VALUES (?, 'line', ?, '2026-12-05 03:00:00')`).run(id, lineType);
    return id;
  };
  po('market', { vendor_name: 'Psar Leu', paid_with: 'till', payment_status: 'paid', received_at: '2026-12-05 10:00:00', paid_at: '2026-12-05 10:00:00', total_usd_cents: 2000, total_khr_riel: 8000, cash_movement_id: marketMove });
  po('other', { vendor_name: 'Soap shop', paid_with: 'other', payment_status: 'paid', received_at: '2026-12-05 08:00:00', paid_at: '2026-12-05 08:00:00', total_usd_cents: 1500 }, 'cleaning');
  po('other', { vendor_name: 'Next day', paid_with: 'other', payment_status: 'paid', received_at: '2026-12-06 08:00:00', paid_at: '2026-12-06 08:00:00', total_usd_cents: 700 }, 'repair');
  const late = po('order', { vendor_name: 'Ice Co', payment_status: 'unpaid', due_date: '2026-12-01', received_at: '2026-11-28 03:00:00', total_usd_cents: 4000 });
  po('order', { vendor_name: 'Meat Co', payment_status: 'unpaid', due_date: '2099-01-01', received_at: '2026-12-05 03:00:00', total_khr_riel: 120000 });
  po('order', { vendor_name: 'Cancelled', status: 'cancelled', payment_status: 'unpaid', due_date: '2026-12-01', total_usd_cents: 100 });

  const money = await request(app).get('/api/office/money?date=2026-12-05').set('Authorization', ownerAuth);
  assert(money.status === 200, 'the owner can open Money out');
  assert((await request(app).get('/api/office/money?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open Money out');
  const moneyLines = money.body.day.lines;
  assert(moneyLines.length === 4, 'the day lists tips, the gas pay-out, the market run and the bill the owner paid (not the voided pay-out, not the next day)');
  assert(moneyLines.find((l: any) => l.what.startsWith('Tip jar'))?.kind === 'tips', 'a tip-jar pay-out shows as tips to staff');
  const market = moneyLines.find((l: any) => l.order?.vendor === 'Psar Leu');
  assert(market?.source === 'till' && market.type === 'stock' && market.usdCents === 2000 && market.khrRiel === 8000, 'the market run paid from the till shows its order, in dollars and riel');
  assert(moneyLines.find((l: any) => l.what === 'Gasolin')?.type === 'till_other', 'a pay-out with no order is till spending');
  const soap = moneyLines.find((l: any) => l.order?.vendor === 'Soap shop');
  assert(soap?.source === 'owner' && soap.type === 'cleaning', 'a bill paid outside the till shows as paid by the owner, typed as cleaning');
  const tot = money.body.day.totals;
  assert(tot.till.usdCents === 2300 && tot.till.khrRiel === 8000 && tot.owner.usdCents === 1500 && tot.tips.usdCents === 125, 'totals: till $23 + 8,000 riel, owner $15, tips $1.25');
  assert(JSON.stringify(officeDay('2026-12-05').shifts.map((sh: any) => sh.cash)) === before, 'money out does not change any shift\'s short or over');
  const owed = money.body.owed;
  assert(owed.bills.length === 2 && owed.bills[0].vendor === 'Ice Co' && owed.bills[0].overdue && !owed.bills[1].overdue, 'owed bills: oldest due first, overdue marked, cancelled left out');
  assert(owed.total.usdCents === 4000 && owed.total.khrRiel === 120000 && owed.overdue === 1, 'owed total in dollars and riel');
  const spendWk = money.body.spending.week;
  assert(spendWk.from === '2026-11-30' && spendWk.to === '2026-12-06', 'the week runs Monday to Sunday');
  const spendRow = (t: string) => spendWk.rows.find((r: any) => r.type === t);
  assert(spendRow('stock')?.usdCents === 2000 && spendRow('cleaning')?.usdCents === 1500 && spendRow('repair')?.usdCents === 700 && spendRow('till_other')?.usdCents === 300 && spendRow('tips')?.usdCents === 125, 'spending by type for the week');
  assert(spendWk.totalUsdCents === 4500 && spendWk.totalKhrRiel === 8000, 'the week total leaves tips out');
  assert(money.body.spending.month.from === '2026-12-01' && money.body.spending.month.to === '2026-12-31', 'the month runs 1 to 31 December');
  const SHOT = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
  assert((await request(app).post(`/api/office/owed/${late}/paid?date=2026-12-05`).set('Authorization', ownerAuth).send({})).status === 400, 'paying by QR from Office needs the screenshot');
  const payIt = (auth = ownerAuth) => request(app).post(`/api/office/owed/${late}/paid?date=2026-12-05`).set('Authorization', auth).send({ photo: SHOT, reference: 'ACL 1' });
  assert((await payIt(`Bearer ${token('manager')}`)).status === 403, 'a manager cannot mark a bill paid from Office');
  const paidIt = await payIt();
  assert(paidIt.status === 200 && paidIt.body.owed.bills.length === 1, 'marking the overdue bill paid takes it off the owed list');
  const paidRow = db.prepare('SELECT paid_with, payment_status, cash_movement_id FROM purchase_orders WHERE id = ?').get(late) as any;
  assert(paidRow.paid_with === 'other' && paidRow.payment_status === 'paid' && paidRow.cash_movement_id === null, 'Office pays outside the till: no cash leaves the drawer');
  assert((await payIt()).status === 409, 'a bill cannot be paid twice');
  const qrRec = db.prepare('SELECT method, status, reference FROM purchase_payments WHERE order_id = ?').get(late) as any;
  assert(qrRec && qrRec.method === 'qr' && qrRec.status === 'recorded' && qrRec.reference === 'ACL 1', 'the QR payment is recorded with its reference, waiting for the bank to confirm');

  console.log('\nBooks');
  let catN = 0;
  const cat = (name: string, parent: string | null) => { catN += 1; const id = `cat-${catN}`; db.prepare('INSERT INTO categories (id, name, parent_id) VALUES (?, ?, ?)').run(id, name, parent); return id; };
  const western = cat('WESTERN', null);
  const beer = cat('BEER', null);
  const mystery = cat('SPECIALS', null);
  const burgerCat = cat('Burger', western);
  const draftCat = cat('Draft', beer);
  const prod = (name: string, c: string) => { const id = `prod-${name}`; db.prepare('INSERT INTO products (id, name, category_id) VALUES (?, ?, ?)').run(id, name, c); return id; };
  const burger = prod('Burger', burgerCat); const draft = prod('Draft', draftCat); const special = prod('Special', mystery);
  const billOf = (num: string) => db.prepare('SELECT b.id, b.order_id FROM bills b WHERE b.bill_number = ?').get(num) as { id: number; order_id: number };
  const item = (order: number, product: string, name: string, amount: number, comped = false) => db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, total, comped_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`).run(order, product, name, amount, amount, amount, comped ? '2026-12-05 05:00:00' : null);
  // Bill 1 ($9.50 QR): burger $6 + beer $3.50. Bill 4 ($20 cash): burgers $22 less a $2 discount.
  const b1 = billOf('B-OD-1'); db.prepare('UPDATE bills SET subtotal = 9.5 WHERE id = ?').run(b1.id);
  item(b1.order_id, burger, 'Burger', 6); item(b1.order_id, draft, 'Draft', 3.5); item(b1.order_id, draft, 'Free beer', 3.5, true);
  const b4 = billOf('B-OD-4'); db.prepare('UPDATE bills SET subtotal = 22, discount_amount = 2 WHERE id = ?').run(b4.id);
  item(b4.order_id, burger, 'Burger', 22);
  const b5 = billOf('B-OD-5'); db.prepare('UPDATE bills SET subtotal = 15 WHERE id = ?').run(b5.id);
  item(b5.order_id, special, 'Special', 15);
  for (const num of ['B-OD-2', 'B-OD-3', 'B-OD-6', 'B-OD-7']) {
    const b = billOf(num); const total = (db.prepare('SELECT total FROM bills WHERE id = ?').get(b.id) as { total: number }).total;
    db.prepare('UPDATE bills SET subtotal = ? WHERE id = ?').run(total, b.id); item(b.order_id, draft, 'Draft', total);
  }
  assert((await request(app).get('/api/office/books?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open the books');
  const books = await request(app).get('/api/office/books?date=2026-12-05').set('Authorization', ownerAuth);
  assert(books.status === 200, 'the owner can open the books');
  const bd = books.body.day;
  assert(bd.checks.balancedUsd && bd.checks.balancedKhr, 'debits equal credits, in dollars and in riel');
  assert(bd.checks.matchesDay, 'cash, card and QR booked are the Day view\'s boxes');
  const salesE = bd.entries.find((e: any) => e.key === 'sales');
  const acct = (code: string) => salesE.lines.find((l: any) => l.code === code) ?? { debitUsd: 0, creditUsd: 0 };
  assert(acct('10110').debitUsd === 45.25 && acct('10220').debitUsd === 15 && acct('10230').debitUsd === 27.5, 'money in: cash $45.25, card $15, QR $27.50');
  assert(acct('40100').creditUsd === 28 && acct('49000').debitUsd === 2, 'food sales $28 (burgers), discount $2 booked on its own');
  assert(acct('40200').creditUsd === 3.5 + 12 + 17.25 + 8 + 6, 'drink sales by menu group; a free beer is not a sale');
  assert(acct('49999').creditUsd === 15, 'a menu group with no account yet goes to uncategorized income');
  assert(bd.needsAccount.some((x: any) => x.code === '49999' && x.usd === 15), 'and it is listed as needing an account');
  const revenue = salesE.lines.filter((l: any) => l.code.startsWith('4')).reduce((a: number, l: any) => a + l.creditUsd - l.debitUsd, 0);
  assert(Math.abs(revenue - 87.75) < 0.001, 'sales booked equal the money taken ($87.75)');
  const out = bd.entries.filter((e: any) => e.key !== 'sales');
  assert(out.some((e: any) => e.lines.some((l: any) => l.code === '61400' && l.debitUsd === 15) && e.lines.some((l: any) => l.code === '39007')), 'the cleaning bill the owner paid: cleaning expense, paid by the owner');
  assert(out.some((e: any) => e.lines.some((l: any) => l.code === '50000' && l.debitUsd === 20 && l.debitKhr === 8000) && e.lines.some((l: any) => l.code === '10105' && l.creditKhr === 8000)), 'the market run from the till: stock cost, dollars and riel out of the drawer');
  assert(bd.notBooked.length === 1 && bd.notBooked[0].usd === 1.25, 'tips to staff are not booked as an expense');

  const badAcct = await request(app).post('/api/office/books/settings?date=2026-12-05').set('Authorization', ownerAuth).send({ groups: { [mystery]: '61400' } });
  assert(badAcct.status === 400, 'a menu group can only go to a sales account');
  const setIt = await request(app).post('/api/office/books/settings?date=2026-12-05').set('Authorization', ownerAuth).send({ groups: { [mystery]: '40100' }, kinds: { till_other: '61800' } });
  const salesAfter = setIt.body.day.entries.find((e: any) => e.key === 'sales');
  assert(setIt.status === 200 && salesAfter.lines.find((l: any) => l.code === '40100').creditUsd === 43 && !salesAfter.lines.some((l: any) => l.code === '49999'), 'once the owner picks food sales, it moves there');
  assert(setIt.body.day.entries.some((e: any) => e.lines.some((l: any) => l.code === '61800' && l.debitUsd === 3)), 'and the gas pay-out goes to transport once chosen');
  const vat = await request(app).post('/api/office/books/settings?date=2026-12-05').set('Authorization', ownerAuth).send({ vat: 'included' });
  const vs = vat.body.day.entries.find((e: any) => e.key === 'sales');
  const vatLine = vs.lines.find((l: any) => l.code === '23300');
  assert(vat.body.day.checks.balancedUsd && vatLine && Math.abs(vatLine.creditUsd - 87.75 / 11) < 0.011, 'with VAT included in prices, 1/11 of sales is VAT owed, and it still balances');
  await request(app).post('/api/office/books/settings').set('Authorization', ownerAuth).send({ vat: 'none' });
  const month = await request(app).get('/api/office/books/month?date=2026-12-05').set('Authorization', ownerAuth);
  assert(month.status === 200 && month.body.balanced && month.body.from === '2026-12-01', 'the month adds up the days and balances');

  console.log('\nProfit and loss, receivables');
  assert((await request(app).get('/api/office/reports/pl?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open profit and loss');
  const plRes = await request(app).get('/api/office/reports/pl?date=2026-12-05').set('Authorization', ownerAuth);
  const plSec = (k: string) => plRes.body.sections.find((x: any) => x.key === k);
  assert(plRes.status === 200 && plRes.body.from === '2026-12-01' && plRes.body.balanced, 'profit and loss for December, from books that balance');
  assert(Math.abs(plSec('sales').usd - 87.75) < 0.001, 'sales in profit and loss = sales booked ($87.75)');
  assert(Math.abs(plRes.body.grossProfitUsd - (plSec('sales').usd - plSec('cost').usd)) < 0.001, 'gross profit = sales − cost of food and drinks');
  assert(Math.abs(plRes.body.netUsd - (plRes.body.grossProfitUsd - plSec('expenses').usd)) < 0.001, 'net profit = gross profit − running costs');
  assert(plSec('cost').lines.some((l: any) => l.code === '50000'), 'the market run is cost of food and drinks');
  const tabOrder = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, tab_name, created_at, updated_at) VALUES ('ORD-TAB-1', 'dine_in', 'completed', 12, 'Mr Tom', '2026-12-05 08:00:00', '2026-12-05 08:00:00')`).run().lastInsertRowid);
  db.prepare(`INSERT INTO bills (bill_number, order_id, total, balance, payment_status, created_at) VALUES ('B-TAB-1', ?, 12, 12, 'unpaid', '2026-12-05 08:00:00')`).run(tabOrder);
  assert((await request(app).get('/api/office/receivables').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open receivables');
  const rc = await request(app).get('/api/office/receivables').set('Authorization', ownerAuth);
  assert(rc.status === 200 && rc.body.unpaid.bills.some((b: any) => b.label === 'Mr Tom' && b.usd === 12), 'an unpaid tab is owed to BackStreet');
  assert(Math.abs(rc.body.totalUsd - (rc.body.card.usd + rc.body.unpaid.usd)) < 0.001, 'total owed = card agent + unpaid bills');

  console.log('\nTax');
  assert((await request(app).get('/api/office/tax?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open tax');
  const tx = await request(app).get('/api/office/tax?date=2026-12-05').set('Authorization', ownerAuth);
  assert(tx.status === 200 && tx.body.dueOn === '2027-01-25', 'December is filed by 25 January');
  assert(Math.abs(tx.body.prepayment.usd - tx.body.turnoverUsd * 0.01) < 0.006 && tx.body.turnoverUsd > 0, 'prepayment of tax on income is 1% of sales');
  assert(tx.body.vatReturn === null, 'not VAT-registered: no VAT lines');
  await request(app).post('/api/office/books/settings').set('Authorization', ownerAuth).send({ vat: 'included' });
  const txv = await request(app).get('/api/office/tax?date=2026-12-05').set('Authorization', ownerAuth);
  assert(txv.body.vatReturn && txv.body.vatReturn.outputUsd > 0 && Math.abs(txv.body.vatReturn.payableUsd - txv.body.vatReturn.outputUsd) < 0.001, 'VAT-registered: VAT on sales is owed (no purchase tax invoices yet)');
  assert(Math.abs(txv.body.turnoverUsd + txv.body.vatReturn.outputUsd - tx.body.turnoverUsd) < 0.02, 'sales for the 1% leave the VAT out');
  await request(app).post('/api/office/books/settings').set('Authorization', ownerAuth).send({ vat: 'none' });

  console.log('\nBank reconciliation');
  assert((await request(app).get('/api/office/bankrec?date=2026-12-05').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'a manager cannot open bank reconciliation');
  const br = await request(app).get('/api/office/bankrec?date=2026-12-05').set('Authorization', ownerAuth);
  assert(br.status === 200 && br.body.from === '2026-12-01', 'bank reconciliation for December');
  assert(br.body.arrived.count === 6 && Math.abs(br.body.arrived.usd - 550.55) < 0.001, 'every bank payment is counted: 5 QR messages and the card payout ($550.55)');
  assert(br.body.byKind.unexplained.count === 2 && br.body.byKind.card_unconfirmed.count === 1, 'not explained yet: $3.25 and $500 with no ticket; the card payout waits to be confirmed');
  assert(br.body.byKind.qr.count === 2 && br.body.byKind.qr_rung_other.count === 1, 'QR sales matched to tickets, one rung as cash');
  assert(br.body.onTheWay.qrNoMoney.count === 1 && br.body.onTheWay.qrNoMoney.usd === 12, 'missing: the QR rung with no money ($12)');
  const kinds = Object.values(br.body.byKind) as { usd: number; count: number }[];
  assert(kinds.reduce((a, k) => a + k.count, 0) === br.body.arrived.count, 'each payment is in exactly one group');

  console.log('\nDeposit app on phones');
  const bcrypt = require('bcryptjs');
  const { isDepositAppPath } = require('../main/routes/deposit-app');
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('1234', 4), 'u-cashier');
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('5678', 4), 'u-manager');
  assert((await request(app).get('/api/office/deposit-phones').set('Authorization', `Bearer ${token('manager')}`)).status === 403, 'only the owner manages deposit phones');
  const phonesList = await request(app).get('/api/office/deposit-phones').set('Authorization', ownerAuth);
  assert(phonesList.status === 200 && phonesList.body.people.some((p: any) => p.id === 'u-cashier') && !phonesList.body.people.some((p: any) => p.id === 'u-manager'), 'allowed people: those ticked for bank deposits who have a PIN');
  assert((await request(app).post('/api/office/deposit-phones/code').set('Authorization', ownerAuth).send({ userId: 'u-manager' })).status === 400, 'no code for someone not allowed');
  const mk = await request(app).post('/api/office/deposit-phones/code').set('Authorization', ownerAuth).send({ userId: 'u-cashier' });
  assert(mk.status === 200 && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(mk.body.code) && mk.body.qr.startsWith('data:image/png') && mk.body.link.includes('/deposit#e='), 'a one-time code with a QR and a link (code after #, never sent to the server in the address)');
  assert((await request(app).post('/api/deposit-app/enroll').send({ code: 'AAAA-BBBB' })).status === 400, 'a wrong code is refused');
  const enrolled = await request(app).post('/api/deposit-app/enroll').send({ code: mk.body.code.toLowerCase(), label: "cashier's phone" });
  assert(enrolled.status === 200 && enrolled.body.token && enrolled.body.name === 'cashier', 'the phone is set up for that person (code typed in any case)');
  assert((await request(app).post('/api/deposit-app/enroll').send({ code: mk.body.code })).status === 400, 'a code works only once');
  const lateCode = await request(app).post('/api/office/deposit-phones/code').set('Authorization', ownerAuth).send({ userId: 'u-cashier' });
  const codes = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'deposit_app_codes'").get().value);
  for (const c of codes) c.expires_ms = Date.now() - 1000;
  upsertSettings({ deposit_app_codes: JSON.stringify(codes) });
  assert((await request(app).post('/api/deposit-app/enroll').send({ code: lateCode.body.code })).status === 400, 'an expired code is refused');
  const dev = `Device ${enrolled.body.token}`;
  assert((await request(app).get('/api/deposit-app/deposits').set('Authorization', dev)).status === 401, 'no PIN yet: nothing to see');
  const otherPin = await request(app).post('/api/deposit-app/unlock').set('Authorization', dev).send({ pin: '5678' });
  assert(otherPin.status === 401 && otherPin.body.code === 'wrong_pin', "another person's PIN does not open this phone");
  const un = await request(app).post('/api/deposit-app/unlock').set('Authorization', dev).send({ pin: '1234' });
  assert(un.status === 200 && un.body.session && un.body.name === 'cashier', 'their own PIN opens it');
  const view = await request(app).get('/api/deposit-app/deposits').set('Authorization', dev).set('X-Deposit-Session', un.body.session);
  assert(view.status === 200 && view.body.inSafe.length >= 1 && view.body.deposits === undefined, 'they see the envelopes in the safe, not the full history');
  const env = view.body.inSafe.map((e: any) => e.sessionId);
  const rec = await request(app).post('/api/deposit-app/deposits').set('Authorization', dev).set('X-Deposit-Session', un.body.session)
    .send({ bank: 'ACLEDA', on: '2026-12-06', usdCents: 100, khrRiel: 0, sessionIds: env, photo, wentBy: 'driver' });
  const recRow = db.prepare('SELECT id, created_by_name, note FROM office_deposits WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1').get() as any;
  assert(rec.status === 200 && recRow.created_by_name === 'cashier' && String(recRow.note).includes('deposit app'), 'the deposit is recorded in their name, from the app');
  await request(app).post(`/api/office/deposits/${recRow.id}/undo`).set('Authorization', ownerAuth).send({ note: 'test' });
  const parts = await request(app).post('/api/deposit-app/deposits').set('Authorization', dev).set('X-Deposit-Session', un.body.session)
    .send({ bank: 'ACLEDA', on: '2026-12-06', sessionIds: env, receipts: [{ usdCents: 5000, khrRiel: 0, photo }, { usdCents: 600, khrRiel: 4000, photo }], note: 'Not deposited $1.00: Brought back to the safe' });
  const partRow = db.prepare('SELECT id, usd_cents, khr_riel FROM office_deposits WHERE undone_at IS NULL ORDER BY id DESC LIMIT 1').get() as any;
  const partRows = db.prepare('SELECT position, usd_cents, khr_riel FROM office_deposit_receipts WHERE deposit_id = ? ORDER BY position').all(partRow.id) as any[];
  assert(parts.status === 200 && partRow.usd_cents === 5600 && partRow.khr_riel === 4000 && partRows.length === 2, 'a deposit made in two parts: two receipts, added together');
  const second = await request(app).get(`/api/office/deposits/${partRow.id}/receipt?i=1`).set('Authorization', ownerAuth);
  assert(second.status === 200 && String(second.headers['content-type']).startsWith('image/'), 'Office can open the second receipt');
  const listed = await request(app).get('/api/office/deposits').set('Authorization', ownerAuth);
  assert(listed.body.deposits.find((x: any) => x.id === partRow.id)?.receipts.length === 2 && typeof listed.body.rate === 'number', 'Office lists both receipts and the rate');
  assert((await request(app).post('/api/deposit-app/deposits').set('Authorization', dev).set('X-Deposit-Session', un.body.session)
    .send({ bank: 'ACLEDA', on: '2026-12-06', sessionIds: env, receipts: [{ usdCents: 0, khrRiel: 0, photo }] })).status >= 400, 'every receipt needs an amount');
  await request(app).post(`/api/office/deposits/${partRow.id}/undo`).set('Authorization', ownerAuth).send({ note: 'test' });
  assert(!isDepositAppPath('POST', '/api/deposit-app/deposits/1/undo') && !isDepositAppPath('GET', '/api/deposit-app/enroll') && !isDepositAppPath('POST', '/api/deposit-appx/enroll'), 'only the exact app paths skip the staff login');
  assert((await request(app).post(`/api/deposit-app/deposits/${recRow.id}/undo`).set('Authorization', dev).set('X-Deposit-Session', un.body.session).send({})).status !== 200, 'there is no undo on the phone (refused)');
  db.prepare("UPDATE user_permission_overrides SET effect = 'deny' WHERE user_id = 'u-cashier' AND permission_id = 'cash.bank-deposits'").run();
  const cut = await request(app).get('/api/deposit-app/deposits').set('Authorization', dev).set('X-Deposit-Session', un.body.session);
  assert(cut.status === 403 && cut.body.code === 'not_allowed', 'untick the person and the phone stops at once');
  db.prepare("UPDATE user_permission_overrides SET effect = 'allow' WHERE user_id = 'u-cashier' AND permission_id = 'cash.bank-deposits'").run();
  for (let i = 0; i < 4; i += 1) await request(app).post('/api/deposit-app/unlock').set('Authorization', dev).send({ pin: '0000' });
  const fifth = await request(app).post('/api/deposit-app/unlock').set('Authorization', dev).send({ pin: '0000' });
  assert(fifth.body.code === 'phone_removed', 'five wrong PINs remove the phone');
  const gone = await request(app).post('/api/deposit-app/unlock').set('Authorization', dev).send({ pin: '1234' });
  assert(gone.status === 401 && gone.body.code === 'phone_unknown', 'after that even the right PIN needs a new code');
  const mk2 = await request(app).post('/api/office/deposit-phones/code').set('Authorization', ownerAuth).send({ userId: 'u-cashier' });
  const en2 = await request(app).post('/api/deposit-app/enroll').send({ code: mk2.body.code });
  const list2 = await request(app).get('/api/office/deposit-phones').set('Authorization', ownerAuth);
  const id2 = list2.body.phones[0].id;
  await request(app).post(`/api/office/deposit-phones/${id2}/remove`).set('Authorization', ownerAuth).send({});
  const removed = await request(app).post('/api/deposit-app/unlock').set('Authorization', `Device ${en2.body.token}`).send({ pin: '1234' });
  assert(removed.status === 401 && removed.body.code === 'phone_unknown', 'a phone removed in Office stops at once');

  console.log('\nMaybe the same guest (no money arrived, bank money with no ticket)');
  {
    // Ly, 6 Dec: shift 12:57–16:50. Ticket F1 $12.75 QR at 13:08, no money. Bank: $13.00 at 12:21 (before the
    // shift opened), $14.00 at 13:30, $20.00 at 13:10 (too much), $12.00 at 13:20 (less), $13.50 at 18:30 (too late).
    const ly = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status, closed_at) VALUES ('u-owner', 'ly', '2026-12-06 05:57:00', 10000, 'closed', '2026-12-06 09:50:00')`).run().lastInsertRowid);
    n += 1;
    const oid = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', 12.75, '2026-12-06 06:08:00', '2026-12-06 06:08:00')`).run(`ORD-20261206-${n}`).lastInsertRowid);
    db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at) VALUES (?, ?, 12.75, 12.75, 'paid', ?, '2026-12-06 06:08:00', '2026-12-06 06:08:00')`)
      .run(`B-SG-${n}`, oid, JSON.stringify([{ amount: 12.75, timestamp: '2026-12-06 06:08:00', taken_by_name: 'ly', cash_session_id: ly, ...qr }]));
    addDeposits([
      'Received  13.00 USD from F PERSON,ABA Bank by KHQR,on 06-Dec-2026 12:21PM, at X , STAND:1 (Hash. bbbb0001).',
      'Received  14.00 USD from G PERSON,ABA Bank by KHQR,on 06-Dec-2026 01:30PM, at X , STAND:1 (Hash. bbbb0002).',
      'Received  20.00 USD from H PERSON,ABA Bank by KHQR,on 06-Dec-2026 01:10PM, at X , STAND:1 (Hash. bbbb0003).',
      'Received  12.00 USD from I PERSON,ABA Bank by KHQR,on 06-Dec-2026 01:20PM, at X , STAND:1 (Hash. bbbb0004).',
      'Received  13.50 USD from J PERSON,ABA Bank by KHQR,on 06-Dec-2026 06:30PM, at X , STAND:1 (Hash. bbbb0005).',
    ].join('\n'), null);
    const d6 = officeDay('2026-12-06');
    const tk = d6.shifts.flatMap((s: any) => s.tickets).find((t: any) => t.amount === 12.75);
    const bank = (amt: number) => d6.bankOnly.find((b: any) => b.amount === amt);
    assert(tk?.status === 'no_money', 'the $12.75 ticket: no money arrived');
    assert(tk?.maybe?.length === 2 && tk.maybe[0].amount === 14 && tk.maybe[0].minutes === 22 && tk.maybe[1].amount === 13 && tk.maybe[1].minutes === -47 && tk.maybe[1].extraUsd === 0.25,
      `maybe: $14.00 22 min later, then $13.00 47 min earlier (+$0.25); not $20, $12 or the 18:30 one (got ${JSON.stringify(tk?.maybe)})`);
    assert(bank(13)?.maybe?.[0]?.key === tk.key && bank(13).maybe[0].table !== undefined, 'the $13.00 bank line shows the ticket back');
    assert(!bank(20)?.maybe && !bank(12)?.maybe && !bank(13.5)?.maybe, 'too much, less, or outside the shift: no suggestion');
    const ownerAuth6 = `Bearer ${token('owner')}`;
    const cashierTry = await request(app).post('/api/office/explain/same-guest').set('Authorization', `Bearer ${token('cashier')}`).send({ date: '2026-12-06', ticketKey: tk.key, bankKey: bank(13).key });
    assert(cashierTry.status === 403, 'a cashier cannot pair them');
    const wrong = await request(app).post('/api/office/explain/same-guest').set('Authorization', ownerAuth6).send({ date: '2026-12-06', ticketKey: tk.key, bankKey: bank(20).key });
    assert(wrong.status === 409, 'a bank payment that is not suggested is refused');
    const yes = await request(app).post('/api/office/explain/same-guest').set('Authorization', ownerAuth6).send({ date: '2026-12-06', ticketKey: tk.key, bankKey: bank(13).key });
    const tk2 = yes.body.shifts?.flatMap((s: any) => s.tickets).find((t: any) => t.key === tk.key);
    const b13 = yes.body.bankOnly?.find((b: any) => b.amount === 13);
    assert(yes.status === 200 && tk2?.explanation?.reason === 'same_guest' && b13?.explanation?.reason === 'same_guest' && tk2.explanation.alsoKeys.includes(b13.key), 'Yes, same guest: one explanation closes the ticket and the $13.00');
    assert(/Paid by QR: \$13\.00 at 12:21 \(47 min before the ticket\), \$0\.25 tip\./.test(tk2?.explanation?.note || ''), `the note is written for you (got "${tk2?.explanation?.note}")`);
    assert(tk2?.explanation?.reasonLabel === 'Same guest: paid by QR' && !tk2.maybe, 'labelled, and no more suggestions on it');
    assert(!yes.body.bankOnly.find((b: any) => b.amount === 14)?.maybe, 'the $14.00 no longer suggests the ticket (it is explained)');
    const again = await request(app).post('/api/office/explain/same-guest').set('Authorization', ownerAuth6).send({ date: '2026-12-06', ticketKey: tk.key, bankKey: bank(14).key });
    assert(again.status === 404, 'pairing it twice is refused');
    const undo = await request(app).post(`/api/office/explain/${tk2.explanation.id}/undo`).set('Authorization', ownerAuth6).send({ date: '2026-12-06' });
    const tk3 = undo.body.shifts?.flatMap((s: any) => s.tickets).find((t: any) => t.key === tk.key);
    assert(undo.status === 200 && !tk3?.explanation && tk3?.maybe?.length === 2 && !undo.body.bankOnly.find((b: any) => b.amount === 13)?.explanation, 'Undo opens both again, with the suggestions back');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
