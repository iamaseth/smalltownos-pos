/**
 * Who we pay → a vendor → Add a bill we owe: date, number, amount and photo; shows as Not paid in Payables;
 * never twice; no stock change; only for people with payables.manage.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-owed-bills-'));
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
const { payablesOverview } = require('../main/services/payables-overview');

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
  const add = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@bills.test`, role);
  add('u-owner', 'thida/main', 'owner'); add('u-bobo', 'bobo', 'manager');
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  db.prepare(`INSERT INTO vendors (id, name, phone, is_active, payment_terms_days, created_at, updated_at) VALUES ('ven-gas', 'Gas shop', '017855145', 1, 30, datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO vendors (id, name, phone, is_active, created_at, updated_at) VALUES ('ven-egg', 'Bopha (eggs)', '078886362', 1, datetime('now'), datetime('now'))`).run();
  const owner = token('u-owner', 'owner'); const bobo = token('u-bobo', 'manager');
  const url = (v: string) => `/api/payees/${encodeURIComponent(`v:${v}`)}/bills`;
  const count = () => Number((db.prepare('SELECT COUNT(*) AS n FROM purchase_orders').get() as { n: number }).n);
  const stock = () => Number((db.prepare('SELECT COUNT(*) AS n FROM supply_movements').get() as { n: number }).n);
  const stockBefore = stock();

  console.log('\nWho may add bills');
  assert((await request(app).get(url('ven-gas')).set('Authorization', bobo)).status === 403, 'a manager without payables.manage cannot');
  const empty = await request(app).get(url('ven-gas')).set('Authorization', owner);
  assert(empty.status === 200 && empty.body.bills.length === 0, 'the owner sees no bills yet');

  console.log('\nChecks before saving');
  const bad = async (body: Record<string, unknown>, want: RegExp, msg: string) => {
    const r = await request(app).post(url('ven-gas')).set('Authorization', owner).send(body);
    assert(r.status === 400 && want.test(r.body.error), `${msg} (${r.body.error})`);
  };
  await bad({ billDate: '2026-12-02', amount: '72', currency: 'USD' }, /photo/i, 'a photo is required');
  await bad({ billDate: '', amount: '72', photo: PNG }, /date/i, 'the date is required');
  await bad({ billDate: '2099-01-01', amount: '72', photo: PNG }, /future/i, 'no future dates');
  await bad({ billDate: '2026-12-02', amount: '0', photo: PNG }, /amount/i, 'no zero amount');
  await bad({ billDate: '2026-12-02', amount: '7.2.1', photo: PNG }, /amount/i, 'no odd amount');
  await bad({ billDate: '2026-12-02', amount: '72', photo: 'data:text/html;base64,PGI+' }, /photo/i, 'only real photos');
  assert((await request(app).post(`/api/payees/${encodeURIComponent('p:1')}/bills`).set('Authorization', owner).send({ billDate: '2026-12-02', amount: '72', photo: PNG })).status === 400, 'only vendors have bills');
  assert((await request(app).post(url('nope')).set('Authorization', owner).send({ billDate: '2026-12-02', amount: '72', photo: PNG })).status === 404, 'unknown vendor refused');
  assert(count() === 0, 'nothing saved by refused tries');

  console.log('\nAdd the gas bill');
  const gas = await request(app).post(url('ven-gas')).set('Authorization', owner).send({ billDate: '2026-12-02', billNumber: '002023', amount: '72', currency: 'USD', photo: PNG });
  assert(gas.status === 201, 'saved');
  const b = gas.body.bill;
  assert(b.usdCents === 7200 && b.khrRiel === 0 && !b.paid, '$72, not paid');
  assert(b.billDate === '2026-12-02' && b.billNumber === '002023', 'date and bill number kept');
  assert(b.dueDate === '2027-01-01', 'due date = bill date + the vendor\'s 30 days');
  assert(!!b.invoiceId, 'photo kept');
  const row = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(b.id) as any;
  assert(row.status === 'received' && row.payment_status === 'unpaid' && row.kind === 'order', 'a received purchase, not paid');
  assert(row.received_at.startsWith('2026-12-02'), 'counted on the bill date');
  assert(row.paid_with === null && row.cash_movement_id === null, 'no money taken from the till');
  assert(stock() === stockBefore, 'stock not touched');
  const lines = db.prepare('SELECT * FROM purchase_order_lines WHERE order_id = ?').all(b.id) as any[];
  assert(lines.length === 1 && lines[0].supply_id === null, 'one line, no stock item');
  const pic = await request(app).get(`${url('ven-gas')}/${b.id}/photo/${b.invoiceId}`).set('Authorization', owner);
  assert(pic.status === 200 && pic.body.photo === PNG, 'the photo can be opened');
  assert((await request(app).get(`${url('ven-egg')}/${b.id}/photo/${b.invoiceId}`).set('Authorization', owner)).status === 404, 'not through another vendor');

  console.log('\nNever twice');
  const same = await request(app).post(url('ven-gas')).set('Authorization', owner).send({ billDate: '2026-12-05', billNumber: '002023', amount: '72', photo: PNG });
  assert(same.status === 409 && /already/.test(same.body.error), 'same bill number refused');
  const twin = await request(app).post(url('ven-gas')).set('Authorization', owner).send({ billDate: '2026-12-02', amount: '72', photo: PNG });
  assert(twin.status === 409, 'same date and amount refused');
  assert(count() === 1, 'still one bill');

  console.log('\nRiel bill');
  const egg = await request(app).post(url('ven-egg')).set('Authorization', owner).send({ billDate: '2026-11-28', amount: '75,000', currency: 'KHR', photo: PNG });
  assert(egg.status === 201 && egg.body.bill.khrRiel === 75000 && egg.body.bill.usdCents === 0, '75,000 riel kept as riel');
  assert(egg.body.bill.dueDate === '2026-11-28', 'no terms: due on the bill date');

  console.log('\nPayables');
  const ov = payablesOverview('2026-12', '2026-12-16', true, db);
  const gasRow = ov.rows.find((r: any) => r.name === 'Gas shop');
  assert(!!gasRow && gasRow.status.text === '1 open · $72' && gasRow.dueCents === 7200, `Payables shows it owed (${gasRow?.status.text})`);
  const list = await request(app).get(url('ven-gas')).set('Authorization', owner);
  assert(list.body.bills.length === 1 && list.body.bills[0].paid === false, 'listed as not paid');
  db.prepare("UPDATE purchase_orders SET payment_status = 'paid', paid_at = datetime('now') WHERE id = ?").run(b.id);
  const after = await request(app).get(url('ven-gas')).set('Authorization', owner);
  assert(after.body.bills[0].paid === true, 'shows Paid once paid');

  console.log(`\n${passed} passed, ${failed} failed`);
  fs.rmSync(testDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
