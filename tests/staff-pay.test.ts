/**
 * Staff pay: who may see it, salary details, advances (drawer advances are a shift pay-out),
 * the monthly salary list and Paid. No ID numbers or home addresses are ever kept.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-staff-pay-'));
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
const { staffPayRoutes } = require('../main/routes/staff-pay');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json({ limit: '3mb' }));
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/staff-pay', staffPayRoutes);
const token = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function main() {
  initDatabase();
  const db = getDatabase();
  const add = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@pay.test`, role);
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, schedule_only, created_at, updated_at) VALUES ('u-cook', 'neang', 'neang@pay.test', 'x', 'server', 1, 1, datetime('now'), datetime('now'))`).run();
  add('u-owner', 'thida/main', 'owner'); add('u-ly', 'ly', 'manager'); add('u-bobo', 'bobo', 'manager'); add('u-alex', 'alex', 'cashier'); add('u-mose', 'mose', 'server');
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00' });
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('u-ly', 'staff.pay', 'allow', 'u-owner')`).run();
  const owner = token('u-owner', 'owner'); const ly = token('u-ly', 'manager'); const alex = token('u-alex', 'cashier'); const bobo = token('u-bobo', 'manager');

  console.log('\nWho may see pay');
  assert((await request(app).get('/api/staff-pay/people').set('Authorization', owner)).status === 200, 'the owner can');
  assert((await request(app).get('/api/staff-pay/people').set('Authorization', ly)).status === 200, 'Ly can once the owner allows her');
  assert((await request(app).get('/api/staff-pay/people').set('Authorization', bobo)).status === 403, 'a manager without the permission cannot');
  assert((await request(app).get('/api/staff-pay/people').set('Authorization', alex)).status === 403, 'a morning manager/cashier cannot');
  assert((await request(app).post('/api/staff-pay/advances').set('Authorization', alex).send({ userId: 'u-mose', amount: 10, source: 'aba' })).status === 403, 'and cannot give an advance');
  const people = (await request(app).get('/api/staff-pay/people').set('Authorization', owner)).body;
  assert(!people.some((p: any) => p.userId === 'u-owner'), 'the owner login is not on the salary list');
  assert(people.some((p: any) => p.userId === 'u-cook'), 'staff who are only on the schedule are on it');

  console.log('\nPay details');
  const save = await request(app).put('/api/staff-pay/people/u-ly').set('Authorization', owner).send({ salary: 350, payDay: 1, phone: '012 345 678', telegram: '@ly_bs', qrLabel: 'ABA · LY S.', papers: { contract: true, id: true }, idNumber: 'N123', address: 'Street 1' });
  assert(save.status === 200 && save.body.salaryCents === 35000 && save.body.papers.contract && !save.body.papers.permit, 'salary, phone and papers saved');
  const cols = (db.prepare('PRAGMA table_info(staff_pay)').all() as any[]).map((c) => c.name).join(',');
  assert(!/id_number|passport|address/i.test(cols), 'there is nowhere to keep ID numbers or addresses');
  assert(!JSON.stringify(db.prepare('SELECT * FROM staff_pay').all()).includes('N123'), 'an ID number sent anyway is not kept');
  assert((await request(app).put('/api/staff-pay/people/u-ly').set('Authorization', owner).send({ salary: -5 })).status === 400, 'a negative salary is refused');
  assert((await request(app).put('/api/staff-pay/people/u-ly').set('Authorization', owner).send({ salary: 350, payDay: 31 })).status === 400, 'pay day above 28 is refused');
  const foreign = await request(app).put('/api/staff-pay/people/u-alex').set('Authorization', owner).send({ salary: 240, isForeign: true, permitExpires: '2027-03-31', papers: { permit: true } });
  assert(foreign.body.isForeign && foreign.body.permitExpires === '2027-03-31' && foreign.body.papers.permit, 'foreign staff: only the permit expiry date');
  assert((await request(app).put('/api/staff-pay/people/u-ly/qr').set('Authorization', owner).send({ photo: PNG })).body.hasQr, 'QR picture saved');
  const qr = await request(app).get('/api/staff-pay/people/u-ly/qr').set('Authorization', ly);
  assert(qr.status === 200 && qr.headers['content-type'] === 'image/png', 'QR picture is shown');
  assert((await request(app).put('/api/staff-pay/people/u-ly/qr').set('Authorization', owner).send({ photo: 'data:text/html;base64,PHNjcmlwdD4=' })).status === 400, 'a non-picture is refused');

  console.log('\nAdvances');
  assert((await request(app).post('/api/staff-pay/advances').set('Authorization', ly).send({ userId: 'u-mose', amount: 20, source: 'drawer' })).status === 409, 'from the drawer with no shift open is refused');
  db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES ('u-owner', 'Owner', datetime('now'), 'open')`).run();
  const drawer = await request(app).post('/api/staff-pay/advances').set('Authorization', ly).send({ userId: 'u-ly', amount: 50, source: 'drawer', note: 'family' });
  assert(drawer.status === 200 && drawer.body.pay.openAdvancesCents === 5000, 'drawer advance given by Ly');
  const mv = db.prepare(`SELECT movement_type, amount_cents, reason FROM cash_drawer_movements ORDER BY id DESC LIMIT 1`).get() as any;
  assert(mv && mv.movement_type === 'pay_out' && mv.amount_cents === 5000 && mv.reason === 'Staff advance · ly', 'it is a pay-out on the open shift');
  const aba = await request(app).post('/api/staff-pay/advances').set('Authorization', owner).send({ userId: 'u-ly', amount: 5, source: 'aba' });
  assert(aba.body.pay.openAdvancesCents === 5500, 'a second advance adds up');
  assert((await request(app).post(`/api/staff-pay/advances/${drawer.body.advance.id}/remove`).set('Authorization', owner)).status === 409, 'a drawer advance cannot be removed');
  assert((await request(app).post(`/api/staff-pay/advances/${aba.body.advance.id}/remove`).set('Authorization', owner)).status === 200, 'a mistake from ABA can be removed');
  await request(app).post('/api/staff-pay/advances').set('Authorization', owner).send({ userId: 'u-ly', amount: 5, source: 'aba' });

  console.log('\nSalary list');
  const dec = (await request(app).get('/api/staff-pay/salaries?month=2026-12').set('Authorization', owner)).body;
  const lyLine = dec.lines.find((l: any) => l.userId === 'u-ly');
  assert(dec.dueOn === '2027-01-01', 'December pay is due 1 January');
  assert(lyLine.salaryCents === 35000 && lyLine.advancesCents === 5500 && lyLine.toPayCents === 29500, 'salary − advances = to pay ($295)');
  assert(!dec.lines.some((l: any) => l.userId === 'u-mose'), 'someone with no salary set is not listed');
  assert(dec.totals.toPayCents === 29500 + 24000 && dec.totals.leftCents === dec.totals.toPayCents, 'totals add up');
  assert((await request(app).get('/api/staff-pay/salaries?month=2026-13').set('Authorization', owner)).status === 400, 'a bad month is refused');
  const paid = await request(app).post('/api/staff-pay/salaries/paid').set('Authorization', ly).send({ userId: 'u-ly', month: '2026-12', via: 'qr', proof: PNG });
  const lyPaid = paid.body.lines.find((l: any) => l.userId === 'u-ly');
  assert(paid.status === 200 && lyPaid.paid.cents === 29500 && lyPaid.paid.hasProof && paid.body.totals.leftCents === 24000, 'marked paid with a screenshot');
  assert((await request(app).post('/api/staff-pay/salaries/paid').set('Authorization', owner).send({ userId: 'u-ly', month: '2026-12', via: 'qr' })).status === 409, 'cannot be paid twice');
  const after = (await request(app).get('/api/staff-pay/people/u-ly').set('Authorization', owner)).body;
  assert(after.pay.openAdvancesCents === 0 && after.advances.every((a: any) => a.takenOffMonth === '2026-12'), 'advances are taken off in full');
  const jan = (await request(app).get('/api/staff-pay/salaries?month=2027-01').set('Authorization', owner)).body;
  assert(jan.lines.find((l: any) => l.userId === 'u-ly').advancesCents === 0, 'next month starts with no advances');
  await request(app).put('/api/staff-pay/people/u-ly').set('Authorization', owner).send({ salary: 400 });
  const decAgain = (await request(app).get('/api/staff-pay/salaries?month=2026-12').set('Authorization', owner)).body;
  assert(decAgain.lines.find((l: any) => l.userId === 'u-ly').salaryCents === 35000, 'a paid month keeps the salary it was paid with');
  const undo = await request(app).post('/api/staff-pay/salaries/undo').set('Authorization', owner).send({ userId: 'u-ly', month: '2026-12' });
  assert(undo.status === 200 && undo.body.lines.find((l: any) => l.userId === 'u-ly').paid === null, 'Paid by mistake can be undone');
  assert((await request(app).get('/api/staff-pay/people/u-ly').set('Authorization', owner)).body.pay.openAdvancesCents === 5500, 'and the advances come back');
  await request(app).post('/api/staff-pay/advances').set('Authorization', owner).send({ userId: 'u-alex', amount: 300, source: 'cash' });
  const tooBig = await request(app).post('/api/staff-pay/salaries/paid').set('Authorization', owner).send({ userId: 'u-alex', month: '2026-12', via: 'cash' });
  assert(tooBig.status === 409, 'advances bigger than the salary stop Paid');
  const cash = await request(app).post('/api/staff-pay/salaries/paid').set('Authorization', owner).send({ userId: 'u-ly', month: '2026-12', via: 'cash' });
  assert(cash.status === 200 && cash.body.lines.find((l: any) => l.userId === 'u-ly').paid.via === 'cash', 'paid in cash');

  console.log('\nStaff pay mini app: wages owed, paid in parts, advances');
  const svc = require('../main/services/staff-pay');
  const { payablesPhoneProblem, enrollForPerson } = require('../main/services/payables-phone');
  add('u-hai', 'hai', 'server');
  if (!db.prepare("SELECT 1 FROM cash_sessions WHERE status = 'open'").get()) db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES ('u-owner', 'Owner', datetime('now'), 'open')`).run();
  await request(app).put('/api/staff-pay/people/u-hai').set('Authorization', owner).send({ salary: 200, payDay: 1 });
  db.prepare("UPDATE staff_pay SET tracked_from = '2026-11' WHERE user_id = 'u-hai'").run();
  const TODAY = '2026-12-13';
  const lyActor = { id: 'u-ly', name: 'ly' };
  let o = svc.owedPage(TODAY).people.find((p: any) => p.userId === 'u-hai');
  assert(o.owedCents === 20000 && o.months[0].month === '2026-11' && o.months[0].daysLate === 12, 'November wages $200 owed, 12 days late (due 1 Dec)');
  svc.payStaff({ userId: 'u-hai', amount: 20, source: 'aba', kind: 'advance' }, lyActor, db, '2026-12-05');
  const r1 = svc.payStaff({ userId: 'u-hai', amount: 60, source: 'drawer', kind: 'wages', month: '2026-11' }, lyActor, db, TODAY);
  o = r1.page.people.find((p: any) => p.userId === 'u-hai');
  assert(o.months[0].paidCents === 6000 && o.owedCents === 14000, 'paid $60 of November: $140 still owed');
  assert(o.advancesThisMonthCents === 2000, 'the December advance is shown for December, not taken off November');
  const wageMv = db.prepare("SELECT reason, amount_cents FROM cash_drawer_movements WHERE reason LIKE 'Staff wages%' ORDER BY id DESC LIMIT 1").get() as any;
  assert(wageMv?.reason === 'Staff wages 2026-11 · hai' && wageMv.amount_cents === 6000, 'from the drawer it is a pay-out of the open shift');
  let tooMuch: any = null; try { svc.payStaff({ userId: 'u-hai', amount: 200, source: 'aba', kind: 'wages', month: '2026-11' }, lyActor, db, TODAY); } catch (e) { tooMuch = e; }
  assert(tooMuch?.code === 'more_than_owed', 'cannot pay more than is owed for the month (the rest is an advance)');
  const r2 = svc.payStaff({ userId: 'u-hai', amount: 140, source: 'acleda', kind: 'wages', month: '2026-11' }, lyActor, db, TODAY);
  o = r2.page.people.find((p: any) => p.userId === 'u-hai');
  assert(o.owedCents === 0 && o.upToDate, 'paying the rest: November is paid');
  const nov = svc.salaryMonth('2026-11').lines.find((l: any) => l.userId === 'u-hai');
  assert(nov.paid?.via === 'parts' && nov.paid.cents === 20000, 'the November salary list says paid in parts, $200');
  const decHai = svc.salaryMonth('2026-12').lines.find((l: any) => l.userId === 'u-hai');
  assert(decHai.advancesCents === 2000 && decHai.toPayCents === 18000, 'December: the $20 advance comes off, $180 to pay');
  let none: any = null; try { svc.payStaff({ userId: 'u-hai', amount: 5, source: 'aba', kind: 'wages' }, lyActor, db, TODAY); } catch (e) { none = e; }
  assert(none?.code === 'nothing_owed', 'nothing owed: wages refused, give an advance instead');
  const hist = (await request(app).get('/api/staff-pay/history/u-hai').set('Authorization', ly)).body.items;
  assert(hist.filter((h: any) => h.kind === 'wages').length === 2 && hist.some((h: any) => h.kind === 'advance') && hist.some((h: any) => h.kind === 'month_paid'), 'history: two wage parts, the advance, November paid');
  const viaRoute = await request(app).post('/api/staff-pay/pay').set('Authorization', ly).send({ userId: 'u-hai', amount: 10, source: 'aba', kind: 'advance' });
  assert(viaRoute.status === 200 && viaRoute.body.page.people.some((p: any) => p.userId === 'u-hai'), 'Ly pays through the app');
  assert((await request(app).post('/api/staff-pay/pay').set('Authorization', bobo).send({ userId: 'u-hai', amount: 10, source: 'aba', kind: 'advance' })).status === 403, 'a manager without Staff pay cannot');
  const sneaky = await request(app).post('/api/staff-pay/advances').set('Authorization', owner).send({ userId: 'u-hai', amount: 1, source: 'aba', forMonth: '2026-10' });
  assert(sneaky.status === 200 && sneaky.body.advance.forMonth === null, 'the old advance button cannot fake a wage part');

  console.log('\nStaff pay on the Payables phone');
  db.prepare("UPDATE users SET pin_hash = 'x' WHERE id = 'u-ly'").run(); // a phone needs a staff PIN
  const phone = enrollForPerson('u-ly', 'Ly phone', 'test');
  void phone;
  const dev = (JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'payables_app_devices'").get() as any).value) as any[]).find((d) => d.user_id === 'u-ly');
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'GET', '/api/staff-pay/owed') === null, 'Ly\'s phone opens Staff pay');
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'POST', '/api/staff-pay/pay') === null, 'and can pay');
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'PUT', '/api/staff-pay/people/u-hai')?.statusCode === 403, 'but cannot change a salary from the phone');
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'GET', '/api/staff-pay/people/u-hai/qr')?.statusCode === 403, 'or see QR pictures');
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'GET', '/api/payees')?.statusCode === 403, 'Payables bills stay off unless "payables · manage" is on for her');
  db.prepare("INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('u-ly', 'staff.pay', 'deny', 'u-owner') ON CONFLICT(user_id, permission_id) DO UPDATE SET effect = 'deny'").run();
  require('../main/services/authorization').clearPermissionCache?.();
  assert(payablesPhoneProblem(dev.id, 'u-ly', 'GET', '/api/staff-pay/owed')?.statusCode === 403, 'switch Staff pay off: the phone is refused at once');

  console.log('\nStart date');
  const spSvc = require('../main/services/staff-pay');
  const startActor = { id: 'u-owner', name: 'thida/main' };
  const startToday = '2026-12-17';
  spSvc.savePay('u-cook', { salary: 300, payDay: 1, startDate: '2026-12-01' }, startActor, db);
  let startPage = spSvc.owedPage(startToday, db);
  let cook = startPage.people.find((x: any) => x.userId === 'u-cook');
  assert(cook && cook.months.length === 0 && cook.owedCents === 0, 'started 1 Dec: nothing owed for November');
  spSvc.savePay('u-cook', { salary: 300, payDay: 1, startDate: '2026-11-21' }, startActor, db);
  startPage = spSvc.owedPage(startToday, db);
  cook = startPage.people.find((x: any) => x.userId === 'u-cook');
  const startNov = cook.months.find((m: any) => m.month === '2026-11');
  assert(startNov && startNov.daysWorked === 10 && startNov.daysInMonth === 30 && startNov.owedCents === 10000, `started 21 Nov: 10 of 30 days = $100 owed (${startNov && startNov.owedCents})`);
  assert(!cook.months.some((m: any) => m.month < '2026-11'), 'nothing owed before the start month');
  assert(spSvc.getPay('u-cook', db).startDate === '2026-11-21', 'the start date is kept');
  assert((await request(app).put('/api/staff-pay/people/u-cook').set('Authorization', owner).send({ salary: 300, startDate: '21/11' })).status === 400, 'a start date that is not a date is refused');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
