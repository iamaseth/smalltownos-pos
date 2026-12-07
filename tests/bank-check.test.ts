/**
 * BackStreet bank check: read ACLEDA "Received …" messages (pasted or a Telegram export), keep only
 * date, amount, currency and the bank's reference (never names or phones), and match them against
 * the POS ACLEDA payments.
 *
 * Run: node tests/run-electron-node-test.cjs tests/bank-check.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-bank-check-'));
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
const { bankCheckRoutes } = require('../main/routes/bank-check');
const { parseBankMessages, localToUtc, bankCheck } = require('../main/services/bank-check');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

// Test-only server, bearer tokens and no cookies; rate-limited like the real one.
const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json({ limit: '20mb' }));
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); }
  catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/bank-check', bankCheckRoutes);
const token = (role: string) => jwt.sign({ userId: `u-${role}`, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' });

const SAMPLE = [
  '[12/5/26 12:09 PM] ACLEDA: Received  29.00 USD from SOME PAYER NAME,Canadia Bank Plc by KHQR,on 05-Dec-2026 12:09PM, at BackStreet Riverside  , STAND:0001047124 (Hash. 4448ed2b).',
  '[12/5/26 6:01 PM] ACLEDA: Received 4.50 USD from 089**0312 ANOTHER PERSON, 05-Dec-2026, 06:01 PM. Ref.ID: 63395138921, at BackStreet Riverside STAND: 0001047124.',
  '[12/5/26 6:10 PM] ACLEDA: Received  41,000 KHR from THIRD PERSON,ABA Bank by KHQR,on 05-Dec-2026 06:10PM, at BackStreet Riverside  , STAND:0001047124 (Hash. aa11bb22).',
  '[12/5/26 7:00 PM] ACLEDA: Received  12.00 USD from TIP PERSON,ABA Bank by KHQR,on 05-Dec-2026 07:00PM, at BackStreet Riverside  , STAND:0001047124 (Hash. cc33dd44).',
  '[12/5/26 7:30 PM] ACLEDA: Received  6.00 USD from CASH MIXUP,ABA Bank by KHQR,on 05-Dec-2026 07:30PM, at BackStreet Riverside  , STAND:0001047124 (Hash. ee55ff66).',
  '[12/5/26 8:00 PM] ACLEDA: Received  500.00 USD from OWNER TRANSFER,ABA Bank by KHQR,on 05-Dec-2026 08:00PM, at BackStreet Riverside  , STAND:0001047124 (Hash. 99887766).',
  '[12/5/26 8:30 PM] ACLEDA: Received  3.25 USD from NOBODY,ABA Bank by KHQR,on 05-Dec-2026 08:30PM, at BackStreet Riverside  , STAND:0001047124 (Hash. 12121212).',
  '[12/5/26 9:00 PM] ACLEDA: Received 5.00 USD from BROKEN, this one has no date or reference',
].join('\n');

async function main() {
  initDatabase();
  const db = getDatabase();
  for (const role of ['owner', 'manager', 'cashier']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role, `${role}@bank-check.test`, role);
  }
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00', usd_khr_exchange_rate: '4100' });

  console.log('\nReading messages');
  const parsed = parseBankMessages(SAMPLE);
  assert(parsed.deposits.length === 7, `7 messages read (got ${parsed.deposits.length})`);
  assert(parsed.unreadable === 1, 'the broken one is counted as unreadable');
  const first = parsed.deposits[0];
  assert(first.amount === 29 && first.currency === 'USD' && first.localTime === '2026-12-05 12:09' && first.ref === 'h:4448ed2b', 'KHQR message: amount, time and hash');
  const second = parsed.deposits[1];
  assert(second.amount === 4.5 && second.localTime === '2026-12-05 18:01' && second.ref === 'r:63395138921' && second.kind === 'acleda', 'ACLEDA-to-ACLEDA message: Ref.ID and PM time');
  assert(parsed.deposits[2].amount === 41000 && parsed.deposits[2].currency === 'KHR', 'KHR with a thousands comma');
  const json = JSON.stringify(parsed.deposits);
  assert(!/PAYER|PERSON|089\*\*0312|Canadia/i.test(json), 'no names, phones or payer bank kept');
  const html = `<div class="text">Received  7.75 USD from A &amp; B,ABA Bank by KHQR,on 01-Dec-2026 09:05AM, at X (Hash. abcdef12).</div><br>`;
  const fromHtml = parseBankMessages(html);
  assert(fromHtml.deposits.length === 1 && fromHtml.deposits[0].localTime === '2026-12-01 09:05', 'Telegram HTML export works too');
  assert(parseBankMessages('Received 1.00 USD from X, on 01-Dec-2026 12:00AM (Hash. abcdef99)').deposits[0].localTime === '2026-12-01 00:00', '12 AM is midnight');
  // Telegram's export turns "Ref.ID" and all-digit hashes into links; both must still be read.
  const linked = `<div class="text">Received 10.00 USD from 098**5552 Someone, 23-Nov-2026, 09:11 PM. <a href="https://ref.id">Ref.ID</a>: 63276153087, at X STAND: 1.</div>
<div class="text">Received  5,000.00 USD from SOMEONE,ABA Bank by KHQR,on 27-Nov-2026 09:35PM, at X , STAND:1 (Hash. <a href="tel:11170790">11170790</a>).</div>`;
  const fromLinks = parseBankMessages(linked);
  assert(fromLinks.unreadable === 0 && fromLinks.deposits.length === 2, `export links: both messages read (got ${fromLinks.deposits.length}, unreadable ${fromLinks.unreadable})`);
  assert(fromLinks.deposits[0].ref === 'r:63276153087' && fromLinks.deposits[0].amount === 10, 'export: Ref.ID inside a link is read');
  assert(fromLinks.deposits[1].ref === 'h:11170790' && fromLinks.deposits[1].amount === 5000, 'export: all-digit hash inside a phone link is read');
  assert(localToUtc('2026-12-05 12:09', 'Asia/Phnom_Penh') === '2026-12-05 05:09:00', 'Phnom Penh time → UTC');

  console.log('\nPasting');
  const cashier = await request(app).post('/api/bank-check/paste').set('Authorization', `Bearer ${token('cashier')}`).send({ text: SAMPLE });
  assert(cashier.status === 403, `a cashier cannot paste (got ${cashier.status})`);
  const empty = await request(app).post('/api/bank-check/paste').set('Authorization', `Bearer ${token('owner')}`).send({ text: 'hello' });
  assert(empty.status === 400 && empty.body.code === 'nothing_found', 'text with no bank messages is refused');
  const pasted = await request(app).post('/api/bank-check/paste').set('Authorization', `Bearer ${token('owner')}`).send({ text: SAMPLE });
  assert(pasted.status === 200 && pasted.body.added === 7 && pasted.body.unreadable === 1, `owner pastes: 7 added (got ${JSON.stringify(pasted.body)})`);
  const again = await request(app).post('/api/bank-check/paste').set('Authorization', `Bearer ${token('owner')}`).send({ text: SAMPLE });
  assert(again.body.added === 0 && again.body.already === 7, 'pasting the same messages again adds nothing');
  const cols = (db.prepare('PRAGMA table_info(bank_deposits)').all() as { name: string }[]).map((c) => c.name);
  assert(!cols.some((c) => /name|phone|payer/i.test(c)), 'the table has no column for names or phones');

  console.log('\nMatching');
  const aclId = Number((db.prepare("INSERT INTO payment_methods (name) VALUES ('ACLEDA (Manual)') ON CONFLICT(name) DO UPDATE SET name = name RETURNING id").get() as { id: number }).id);
  let n = 0;
  const sale = (utc: string, amount: number, line: Record<string, unknown>) => {
    n += 1;
    const orderId = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', ?, ?, ?)`)
      .run(`ORD-BC-00${10 + n}`, amount, utc, utc).lastInsertRowid);
    db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at)
      VALUES (?, ?, ?, ?, 'paid', ?, ?, ?)`).run(`B-BC-${n}`, orderId, amount, amount, JSON.stringify([{ amount, timestamp: utc, taken_by_name: 'Ly', ...line }]), utc, utc);
  };
  const acl = { method: 'custom', payment_method_id: aclId };
  sale('2026-12-05 05:09:00', 29, acl);           // exact
  sale('2026-12-05 11:00:00', 4.5, acl);          // exact, 1 min off
  sale('2026-12-05 11:12:00', 10, acl);           // KHR 41,000 ≈ $10
  sale('2026-12-05 11:58:00', 10, acl);           // $12 deposit = $10 + $2 tip
  sale('2026-12-05 12:31:00', 6, { method: 'cash' }); // paid by QR, rung as cash
  sale('2026-12-05 13:20:00', 15, acl);           // rung as QR, no deposit
  const r = bankCheck('2026-12-05', '2026-12-05');
  assert(r.coverage.deposits === 7, 'all 7 deposits are in the 5 Dec business day');
  assert(r.totals.matched === 4, `4 deposits matched to QR tickets (got ${r.totals.matched})`);
  assert(r.tips.length === 1 && r.tips[0].amount === 10 && r.tips[0].bankAmount === 12, 'the $2 tip is shown');
  assert(r.wrongMethod.length === 1 && r.wrongMethod[0].method === 'Cash' && r.wrongMethod[0].amount === 6, 'the QR payment rung as cash is found');
  assert(r.posNoDeposit.length === 1 && r.posNoDeposit[0].amount === 15 && r.posNoDeposit[0].takenBy === 'Ly', 'the QR ticket with no deposit is listed with who took it');
  assert(r.largeDeposits.length === 1 && r.largeDeposits[0].amount === 500, 'the $500 transfer is set apart as large');
  assert(r.depositNoTicket.length === 1 && r.depositNoTicket[0].amount === 3.25, 'the small deposit with no ticket is listed');

  assert(r.days.length === 1 && r.days[0].date === '2026-12-05' && r.days[0].posCount === 5, 'one day row, 5 POS QR payments');
  const lines = r.days[0].lines;
  const count = (st: string) => lines.filter((l) => l.status === st).length;
  assert(lines.length === 8, `every line is listed by day: 5 QR tickets + 1 wrong method + 2 bank only (got ${lines.length})`);
  assert(count('matched') === 3 && count('tip') === 1, 'by day: 3 matched and 1 matched with a tip');
  assert(count('no_money') === 1 && count('wrong_method') === 1 && count('bank_only') === 1 && count('large') === 1, 'by day: one of each problem');
  assert(lines.every((l, i) => i === 0 || l.time >= lines[i - 1].time), 'lines are in time order');
  const khr = lines.find((l) => l.bankCurrency === 'KHR');
  assert(!!khr && khr.status === 'matched' && khr.posAmount === 10 && khr.bankAmount === 41000, 'a KHR payment shows both the ticket and the riel amount');
  const wrong = lines.find((l) => l.status === 'wrong_method');
  assert(!!wrong && wrong.method === 'Cash' && wrong.posAmount === 6 && wrong.order !== undefined, 'the wrong-method line shows what the ticket said');
  assert(lines.filter((l) => l.bankAmount !== undefined).every((l) => l.bankKind === 'khqr' || l.bankKind === 'acleda'), 'every bank line says how it came in (KHQR or ACLEDA)');
  assert(lines.filter((l) => l.posAmount !== undefined).every((l) => !!l.method), 'every POS line says how the ticket was paid');
  assert(r.days[0].toCheck === 4, `4 lines to check on the day (got ${r.days[0].toCheck})`);
  sale('2026-12-06 03:00:00', 20, acl);           // after the last pasted message: not judged
  assert(bankCheck('2026-12-05', '2026-12-06').posNoDeposit.length === 1, 'sales after the last pasted message are not called missing');
  const bad = await request(app).get('/api/bank-check?from=x&to=y').set('Authorization', `Bearer ${token('owner')}`);
  assert(bad.status === 400, 'bad dates are refused');
  const view = await request(app).get('/api/bank-check?from=2026-12-05&to=2026-12-05').set('Authorization', `Bearer ${token('cashier')}`);
  assert(view.status === 403, 'a cashier cannot see the bank check');

  console.log('\nClearing');
  const mgrClear = await request(app).delete('/api/bank-check/deposits').set('Authorization', `Bearer ${token('cashier')}`);
  assert(mgrClear.status === 403, 'a cashier cannot clear');
  const clear = await request(app).delete('/api/bank-check/deposits').set('Authorization', `Bearer ${token('owner')}`);
  assert(clear.status === 200 && clear.body.removed === 7, 'owner can clear the pasted messages');

  // The export's last message is usually a minute before the cashier rings the ticket up.
  db.prepare(`INSERT INTO bank_deposits (bank, ref, paid_at, amount, currency, kind, added_at) VALUES ('acleda', 'h:edge0001', '2026-12-08 07:15:00', 11, 'USD', 'khqr', '2026-12-08 08:00:00')`).run();
  sale('2026-12-08 06:54:00', 11, { method: 'cash' }); // same amount, rung as cash 20 min earlier
  sale('2026-12-08 07:16:30', 11, acl);               // the QR ticket, 1.5 min after the last message
  sale('2026-12-08 08:30:00', 7, acl);                // well after the last message: not judged
  const edge = bankCheck('2026-12-08', '2026-12-08');
  const edgeDay = edge.days[0];
  assert(edgeDay.lines.some((l: any) => l.status === 'matched' && l.posAmount === 11 && l.method === 'ACLEDA'), 'last message matches the QR ticket rung just after it');
  assert(!edgeDay.lines.some((l: any) => l.status === 'wrong_method'), 'it is not paired with the cash ticket instead');
  assert(!edgeDay.lines.some((l: any) => l.status === 'no_money'), 'a ticket after the last message is not called "no money"');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
