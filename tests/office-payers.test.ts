/**
 * BackStreet Office — Known payers and money accounts: business-side payers are labelled, guests'
 * names are never kept, and each ACLEDA message knows its QR stand.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-office-payers-'));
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
const { payerKey } = require('../main/services/office-payers');
const { officeDay } = require('../main/services/office-day');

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
  for (const role of ['owner', 'manager']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role, `${role}@payers.test`, role);
  }
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00', usd_khr_exchange_rate: '4100' });
  const owner = `Bearer ${token('owner')}`;

  console.log('\nNames');
  assert(payerKey('CHENDA KEO') === payerKey('096***4547 Keo Chenda'), 'the same person written two ways gives one key');
  assert(payerKey('010**7975 Keo Chenda') === 'CHENDA KEO', 'masked phone numbers are dropped');
  assert(payerKey('SALY KUON') !== payerKey('CHENDA KEO'), 'different people stay different');

  console.log('\nWho may change the list');
  const mgr = await request(app).post('/api/office/payers').set('Authorization', `Bearer ${token('manager')}`).send({ bankName: 'X Y', who: 'x', kind: 'other' });
  assert(mgr.status === 403, `a manager is refused (got ${mgr.status})`);
  const add = await request(app).post('/api/office/payers').set('Authorization', owner).send({ bankName: 'CHENDA KEO', who: 'Thida · partner', kind: 'owner_money' });
  assert(add.status === 200 && add.body.payers.length === 1 && add.body.payers[0].who === 'Thida · partner', 'the owner adds a known payer');
  const dup = await request(app).post('/api/office/payers').set('Authorization', owner).send({ bankName: 'Keo Chenda', who: 'again', kind: 'owner_money' });
  assert(dup.status === 409, 'the same person cannot be added twice');
  const bad = await request(app).post('/api/office/payers').set('Authorization', owner).send({ bankName: 'A B', who: 'x', kind: 'steal' });
  assert(bad.status === 400, 'an unknown kind is refused');

  console.log('\nBank messages');
  const chat = [
    'Received 40.00 USD from 010**7975 Keo Chenda, 05-Dec-2026, 06:27 PM. Ref.ID: 63446595916, at BackStreet Riverside STAND: 0001047124.',
    'Received  3.25 USD from GUEST PERSON,ABA Bank by KHQR,on 05-Dec-2026 09:00PM, at BackStreet Riverside , STAND:0001074034 (Hash. bbbb0001).',
    'Received  286.00 USD from SALY KUON,ABA Bank by KHQR,on 05-Dec-2026 05:46PM, at BackStreet Riverside , STAND:0001047124 (Hash. bbbb0002).',
  ].join('\n');
  addDeposits(chat, null);
  const rows = db.prepare('SELECT amount, stand, known_id FROM bank_deposits ORDER BY amount').all() as { amount: number; stand: string; known_id: number | null }[];
  assert(rows.length === 3 && rows.every((r) => r.stand), 'each message keeps its QR stand');
  assert(rows.find((r) => r.amount === 40)?.known_id === add.body.payers[0].id, 'the known payer is linked by id');
  assert(rows.filter((r) => r.known_id !== null).length === 1, 'guests and people not on the list get no link');
  const cols = (db.prepare('PRAGMA table_info(bank_deposits)').all() as { name: string }[]).map((c) => c.name).join(',');
  assert(!/name|sender|phone/i.test(cols), 'the bank table has no column for names or phones');
  const dump = JSON.stringify(db.prepare('SELECT * FROM bank_deposits').all());
  assert(!/GUEST|PERSON|KUON|CHENDA|7975/i.test(dump), 'no payer name or phone is stored with the messages');

  console.log('\nSales check');
  let d = officeDay('2026-12-05');
  const line = (amt: number) => d.bankOnly.find((b: any) => b.amount === amt);
  assert(line(40)?.explanation?.auto === true && line(40)?.explanation?.reasonLabel === 'Owner or partner money' && line(40)?.payer?.who === 'Thida · partner', 'the $40 is labelled "Owner or partner money · Thida" by itself');
  assert(!line(286)?.explanation && !line(3.25)?.explanation, 'payments from people not on the list still need a look');
  assert(!/GUEST|KUON|CHENDA|7975/i.test(JSON.stringify(d)), 'Sales check shows who it is, never the bank name');
  const before = d.summary.problems;

  const ly = await request(app).post('/api/office/payers').set('Authorization', owner).send({ bankName: 'SALY KUON', who: 'Ly · cashier', kind: 'envelope_cash' });
  assert(ly.status === 200, 'Ly is added after the chat was uploaded');
  addDeposits(chat, null);
  d = officeDay('2026-12-05');
  assert(line(286)?.explanation?.reasonLabel === 'Envelope cash sent by phone', 'uploading the chat again labels her older payment');
  assert(d.summary.problems === before - 1, 'one less thing to check');
  assert(db.prepare('SELECT COUNT(*) AS n FROM bank_deposits').get().n === 3, 'nothing is counted twice');

  const own = await request(app).post('/api/office/explain').set('Authorization', owner).send({ date: '2026-12-05', key: line(286).key, reason: 'own_transfer', note: 'ABA to ACLEDA for Ly to pay bills' });
  const ownLine = own.body.bankOnly?.find((b: any) => b.amount === 286);
  assert(own.status === 200 && ownLine?.explanation?.reasonLabel === 'Moved from our other account' && ownLine?.explanation?.note === 'ABA to ACLEDA for Ly to pay bills' && !ownLine?.explanation?.auto, 'the owner can mark a line "Moved from our other account" (own explanation replaces the label)');
  const ownPayer = await request(app).post('/api/office/payers').set('Authorization', owner).send({ bankName: 'BACKSTREET RIVERSIDE ABA', who: 'Our ABA account', kind: 'own_transfer' });
  assert(ownPayer.status === 200 && ownPayer.body.payers.some((p: any) => p.kindLabel === 'Moved from our other account'), 'our own other account can be a known payer, so its transfers are labelled by themselves');
  const thida = ly.body.payers.find((p: any) => p.who.startsWith('Thida'));
  const rm = await request(app).post(`/api/office/payers/${thida.id}/remove`).set('Authorization', owner).send({});
  assert(rm.status === 200 && rm.body.payers.length === 2, 'the owner removes a payer');
  d = officeDay('2026-12-05');
  assert(!line(40)?.explanation, 'a removed payer\'s money needs a look again');

  console.log('\nAccounts');
  const acc = await request(app).get('/api/office/accounts').set('Authorization', owner);
  const stands = acc.body.stands.map((a: any) => `${a.stand}:${a.messages}`).sort().join(' ');
  assert(stands === '0001047124:2 0001074034:1', `messages are counted per QR stand (got ${stands})`);
  assert(acc.body.stands.find((a: any) => a.stand === '0001074034')?.name === 'Day shift QR · ACLEDA …6863-23', 'BackStreet Riverside: the day QR is named until the owner renames it');
  const { ACCOUNT_BY_CODE } = require('../shared/office-accounts');
  assert(/evening/.test(ACCOUNT_BY_CODE.get('10215')?.name) && /day/.test(ACCOUNT_BY_CODE.get('10216')?.name) && ACCOUNT_BY_CODE.get('10216')?.type === 'Asset', 'chart of accounts: ACLEDA evening (10215) and day (10216)');
  const named = await request(app).post('/api/office/accounts/name').set('Authorization', owner).send({ stand: '0001047124', name: 'Night QR' });
  assert(named.body.stands.find((a: any) => a.stand === '0001047124')?.name === 'Night QR', 'the owner names a QR stand');
  const badStand = await request(app).post('/api/office/accounts/name').set('Authorization', owner).send({ stand: 'x; drop', name: 'y' });
  assert(badStand.status === 400, 'a bad stand is refused');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
