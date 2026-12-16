/**
 * Vendor import: preview then confirm; never makes a vendor twice or changes one; a bad row stops
 * everything; bank names and our account number go to Who we pay only for people with payables.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-vendor-import-'));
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
const { vendorRoutes } = require('../main/routes/vendors');
const { payeeForStatementName, listPayees } = require('../main/services/payees');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json({ limit: '3mb' }));
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/vendors', vendorRoutes);
const token = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;

async function main() {
  initDatabase();
  const db = getDatabase();
  const add = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@vi.test`, role);
  add('u-owner', 'thida/main', 'owner'); add('u-mgr', 'bobo', 'manager'); add('u-cook', 'cook', 'server');
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  db.prepare(`INSERT INTO vendors (id, name, phone, notes, is_active, created_at, updated_at) VALUES ('ven-old', 'Gas (Khun Kheang)', '011', 'keep me', 1, datetime('now'), datetime('now'))`).run();
  const owner = token('u-owner', 'owner'); const mgr = token('u-mgr', 'manager'); const cook = token('u-cook', 'server');
  const rows = [
    { name: 'L-Y (Len-Yen)', contact_name: 'Mak Rotana & Mongkol', phone: '012 22 66 02', phone_2: '012 62 02 08', notes: 'Telegram chat: Supply food', payment_terms_days: '15', bank_names: 'SUM SAM OL', bank_account: 'ABA 012 226 602' },
    { name: 'gas (khun kheang)', phone: '999', payment_terms_days: '30', bank_names: 'KHUN KHENG' },
    { name: 'LSH', contact_name: 'Pireakyuth', payment_terms_days: '0', our_account_no: '004672' },
    { name: 'Dada / Ada', payment_terms_days: '' },
  ];

  console.log('\nWho may import');
  assert((await request(app).post('/api/vendors/import').set('Authorization', cook).send({ rows })).status === 403, 'a cook cannot');

  console.log('\nPreview');
  const pv = await request(app).post('/api/vendors/import').set('Authorization', owner).send({ rows });
  assert(pv.status === 200 && pv.body.dry_run === true, 'preview by default');
  assert(pv.body.to_create.length === 3 && pv.body.already_there.length === 1 && pv.body.already_there[0].name === 'gas (khun kheang)', 'a vendor already there (any case) is not made again');
  assert(db.prepare('SELECT COUNT(*) AS n FROM vendors').get().n === 1, 'preview changes nothing');
  const bad = await request(app).post('/api/vendors/import').set('Authorization', owner).send({ rows: [...rows, { name: 'X', telegram: 'Supply food chat' }, { name: 'LSH' }] });
  assert(bad.body.errors.length === 2, 'a chat name in Telegram and a vendor twice in the file are errors');
  const badRun = await request(app).post('/api/vendors/import').set('Authorization', owner).send({ rows: [...rows, { name: 'X', telegram: 'bad name' }], dry_run: false });
  assert(badRun.status === 400 && db.prepare('SELECT COUNT(*) AS n FROM vendors').get().n === 1, 'one bad row: nothing is imported');

  console.log('\nImport');
  const run = await request(app).post('/api/vendors/import').set('Authorization', owner).send({ rows, dry_run: false });
  assert(run.status === 200 && run.body.created === 3, 'three vendors made');
  const ly = db.prepare(`SELECT * FROM vendors WHERE name = 'L-Y (Len-Yen)'`).get();
  assert(ly && ly.phone === '012 22 66 02' && ly.phone_2 === '012 62 02 08' && ly.payment_terms_days === 15 && ly.contact_name === 'Mak Rotana & Mongkol' && ly.notes === 'Telegram chat: Supply food', 'L-Y has its details and 15-day terms');
  assert(db.prepare(`SELECT payment_terms_days AS t FROM vendors WHERE name = 'Dada / Ada'`).get().t === null, 'unknown terms stay empty');
  const old = db.prepare(`SELECT * FROM vendors WHERE id = 'ven-old'`).get();
  assert(old.phone === '011' && old.notes === 'keep me', 'the vendor already there is not changed');
  assert(payeeForStatementName('SUM SAM OL') === `v:${ly.id}`, 'L-Y bank name is in Who we pay');
  assert(listPayees().payees.find((p: any) => p.name === 'LSH')?.ourAccountNo === '004672', 'LSH account 004672 is in Who we pay');
  assert(listPayees().payees.find((p: any) => p.name === 'L-Y (Len-Yen)')?.theirAccount === 'ABA 012 226 602', 'L-Y bank account ABA 012 226 602 is kept');
  assert(pv.body.to_create.find((v: any) => v.name === 'L-Y (Len-Yen)')?.bank_account === 'ABA 012 226 602', 'the preview shows the bank account');
  assert(payeeForStatementName('KHUN KHENG') === null, 'nothing is added for the vendor that was already there');
  const again = await request(app).post('/api/vendors/import').set('Authorization', owner).send({ rows, dry_run: false });
  assert(again.status === 200 && again.body.created === 0 && db.prepare('SELECT COUNT(*) AS n FROM vendors').get().n === 4, 'the same file again adds nothing');

  console.log('\nWithout payables');
  const m = await request(app).post('/api/vendors/import').set('Authorization', mgr).send({ rows: [{ name: 'JT International', bank_names: 'RITHY SAK KRENG' }], dry_run: false });
  assert(m.status === 200 && m.body.created === 1 && m.body.payables_skipped === true && payeeForStatementName('RITHY SAK KRENG') === null, 'a manager without payables imports the vendor but not the bank names (told so)');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
