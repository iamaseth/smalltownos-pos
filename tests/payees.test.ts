/**
 * Who we pay: payee profiles (QR, our customer number, bank statement names, how they are paid),
 * vendors with payment extras, and who may see them.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-payees-'));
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
const { payeeRoutes } = require('../main/routes/payees');
const { payeeForStatementName } = require('../main/services/payees');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json({ limit: '3mb' }));
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/payees', payeeRoutes);
const token = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function main() {
  initDatabase();
  const db = getDatabase();
  const add = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@payee.test`, role);
  add('u-owner', 'thida/main', 'owner'); add('u-ly', 'ly', 'manager'); add('u-bobo', 'bobo', 'manager');
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('u-ly', 'payables.manage', 'allow', 'u-owner')`).run();
  db.prepare(`INSERT INTO vendors (id, name, phone, is_active, created_at, updated_at) VALUES ('ven-1', 'Phsar Veg', '012999888', 1, datetime('now'), datetime('now'))`).run();
  const owner = token('u-owner', 'owner'); const ly = token('u-ly', 'manager'); const bobo = token('u-bobo', 'manager');

  console.log('\nWho may see it');
  assert((await request(app).get('/api/payees').set('Authorization', owner)).status === 200, 'the owner can');
  assert((await request(app).get('/api/payees').set('Authorization', ly)).status === 200, 'Ly can once allowed');
  assert((await request(app).get('/api/payees').set('Authorization', bobo)).status === 403, 'a manager without the permission cannot');

  console.log('\nProfiles');
  const edc = await request(app).post('/api/payees').set('Authorization', ly).send({
    name: 'EDC', kind: 'electricity', contactName: 'Office', phone: '023 723 871', telegram: '@edc', qrLabel: 'ACLEDA · EDC',
    ourAccountNo: '1234567-89', statementNames: ['ELECTRICITE DU CAMBODGE', 'EDC'], payKind: 'monthly', dueDay: 5, termsDays: 0,
  });
  assert(edc.status === 200 && edc.body.key.startsWith('p:') && edc.body.ourAccountNo === '1234567-89' && edc.body.payKind === 'monthly' && edc.body.dueDay === 5, 'EDC saved with our customer number and due day');
  const rent = await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'Landlord', kind: 'landlord', payKind: 'fixed', fixedAmount: 1000, dueDay: 1, statementNames: 'SOK DARA' });
  assert(rent.status === 200 && rent.body.fixedCents === 100000, 'rent: fixed $1,000 on the 1st');
  assert((await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'x', kind: 'landlord', payKind: 'fixed', dueDay: 1 })).status === 400, 'fixed needs an amount');
  assert((await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'x', kind: 'water', payKind: 'monthly', dueDay: 31 })).status === 400, 'due day above 28 is refused');
  assert((await request(app).post('/api/payees').set('Authorization', owner).send({ name: '', kind: 'water' })).status === 400, 'a name is needed');
  assert((await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'edc', kind: 'electricity' })).status === 409, 'the same name twice is refused');
  const taken = await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'Water', kind: 'water', statementNames: ['Dara Sok'] });
  assert(taken.status === 409 && /Landlord/.test(taken.body.error), 'a bank statement name can belong to only one payee');
  const edit = await request(app).put(`/api/payees/${edc.body.key}`).set('Authorization', owner).send({ ...edc.body, name: 'EDC Electricity', statementNames: edc.body.statementNames });
  assert(edit.status === 200 && edit.body.name === 'EDC Electricity', 'a profile can be changed (its own bank names stay allowed)');
  assert((await request(app).put(`/api/payees/${edc.body.key}/qr`).set('Authorization', ly).send({ photo: PNG })).body.hasQr, 'QR picture saved');
  const qr = await request(app).get(`/api/payees/${edc.body.key}/qr`).set('Authorization', ly);
  assert(qr.status === 200 && qr.headers['content-type'] === 'image/png', 'QR picture shown');

  console.log('\nVendors');
  const list = (await request(app).get('/api/payees').set('Authorization', owner)).body.payees;
  const veg = list.find((p: any) => p.key === 'v:ven-1');
  assert(veg && veg.source === 'vendor' && veg.phone === '012999888', 'vendors from Purchasing are on the list');
  const vegSave = await request(app).put('/api/payees/v:ven-1').set('Authorization', owner).send({ name: 'renamed?', ourAccountNo: 'C-77', statementNames: ['PHSAR VEG CO'], qrLabel: 'ABA · VEG' });
  assert(vegSave.status === 200 && vegSave.body.ourAccountNo === 'C-77' && vegSave.body.name === 'Phsar Veg', 'vendor gets payment extras; its name stays from Purchasing');
  assert((await request(app).put('/api/payees/v:ven-1/qr').set('Authorization', owner).send({ photo: PNG })).body.hasQr, 'vendor QR saved');
  assert((await request(app).post('/api/payees/v:ven-1/remove').set('Authorization', owner)).status === 409, 'vendors are removed in Purchasing, not here');

  console.log('\nStatement names');
  assert(payeeForStatementName('Electricite du Cambodge') === edc.body.key, 'a statement line finds EDC');
  assert(payeeForStatementName('PHSAR VEG CO') === 'v:ven-1', 'and a vendor');
  assert(payeeForStatementName('Somebody Else') === null, 'unknown names find nobody');

  console.log('\nRemove');
  assert((await request(app).post(`/api/payees/${rent.body.key}/remove`).set('Authorization', owner)).status === 200, 'a payee can be removed');
  assert(!(await request(app).get('/api/payees').set('Authorization', owner)).body.payees.some((p: any) => p.key === rent.body.key), 'and is gone from the list');
  assert(payeeForStatementName('SOK DARA') === null, 'its bank name is free again');

  console.log('\nEveryone on one page');
  await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'Landlord', kind: 'landlord', payKind: 'fixed', fixedAmount: 1800, dueDay: 1 });
  await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'Keo Chenda (Thida)', kind: 'owner', payKind: 'fixed', fixedAmount: 1000, dueDay: 1 });
  await request(app).post('/api/payees').set('Authorization', owner).send({ name: 'Partners', kind: 'partners', payKind: 'per_bill' });
  const month = new Date().toISOString().slice(0, 7);
  db.prepare(`INSERT INTO purchase_orders (number, kind, status, vendor_id, vendor_name, total_usd_cents, total_khr_riel, payment_status, due_date, created_by, created_at, updated_at) VALUES ('PO-1', 'order', 'received', 'ven-1', 'Phsar Veg', 4500, 0, 'unpaid', '2020-01-01', 'u-owner', datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO purchase_orders (number, kind, status, vendor_id, vendor_name, total_usd_cents, total_khr_riel, payment_status, due_date, created_by, created_at, updated_at) VALUES ('PO-2', 'order', 'received', 'ven-1', 'Phsar Veg', 1000, 0, 'unpaid', '2999-01-01', 'u-owner', datetime('now'), datetime('now'))`).run();
  const ov = (await request(app).get('/api/payees/overview').query({ month }).set('Authorization', owner)).body;
  const row = (n: string) => ov.rows.find((r: any) => r.name === n);
  assert(row('Landlord')?.group === 'bill' && row('Landlord')?.status.text === 'Due on the 1st', 'rent: a bill, due on the 1st (never "paid" or "late" by guess)');
  assert(row('Keo Chenda (Thida)')?.group === 'owner' && row('Keo Chenda (Thida)')?.howMuch === '$1,000 / month', 'Thida\'s fee: under owners and partners, $1,000 / month');
  assert(row('Partners')?.status.text === '$0 for now', 'partners: $0 for now');
  assert(row('Phsar Veg')?.group === 'vendor' && row('Phsar Veg')?.status.text === '1 late · $45', 'vendor: 1 late bill $45 (and one not due yet)');
  assert(ov.totals.lateCount === 1 && ov.totals.lateCents === 4500, 'late: 1 · $45');
  assert(ov.totals.dueCents >= 180000 + 100000 + 5500, 'still to pay: rent + fee + vendor bills');
  assert(ov.salariesHidden === false || ov.salariesHidden === true, 'says whether salaries are shown');
  const lyView = (await request(app).get('/api/payees/overview').query({ month }).set('Authorization', ly)).body;
  assert(lyView.salariesHidden === true && !lyView.rows.some((r: any) => r.group === 'staff'), 'without "staff · pay": no salaries on the page');
  assert((await request(app).get('/api/payees/overview').query({ month: 'nope' }).set('Authorization', owner)).status === 400, 'a bad month is refused');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
