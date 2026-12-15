/**
 * BackStreet Riverside — Staff → Staff tab and Days off (services/staff-board.ts).
 * One row per person; hours each day (All / Off / from a time) kept with the usual shift and in step with
 * days_off; salary only for staff · pay (a manager never gets it, cannot change it); saving a salary
 * from the row keeps phone, Telegram and pay day; days off entered by a manager; the schedule warns
 * (never blocks) for a day off, a usual day off or before the "from" time.
 * Run: node tests/run-electron-node-test.cjs tests/staff-board.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-staff-board-'));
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
const { initTestDb } = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const { staffBoardRoutes } = require('../main/routes/staff-board');
const sb = require('../main/services/staff-board');
const sp = require('../main/services/staff-pay');
const { usualShifts } = require('../main/services/shift-profit');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

async function main() {
  initTestDb();
  const db = require('../main/db').getDatabase();
  const addUser = (id: string, role: string, email: string | null = `${id}@sb.test`) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, id, email, role);
  addUser('own', 'owner'); addUser('mgr', 'manager'); addUser('stu', 'server', null); addUser('ipad', 'server', 'reg@device.local');

  console.log('rows');
  let b = sb.board(true);
  assert(b.rows.some((r: { id: string }) => r.id === 'stu') && !b.rows.some((r: { id: string }) => r.id === 'ipad'), 'people, not device accounts');
  assert(b.rows.find((r: { id: string }) => r.id === 'stu').hours.join() === 'all,all,all,all,all,all,all', 'hours start as any time');

  console.log('hours each day');
  sb.saveHours('stu', { shift: 'evening', hours: ['17:00', '17:00', '17:00', '17:00', '17:00', 'all', 'off'] }, 'Owner');
  const stu = sb.board(false).rows.find((r: { id: string }) => r.id === 'stu');
  assert(stu.shift === 'evening' && stu.hours[0] === '17:00' && stu.hours[6] === 'off', 'shift and hours saved');
  assert(usualShifts(db).find((u: { userId: string }) => u.userId === 'stu').daysOff.join() === '6', 'Sunday off is also in days_off (shift report)');
  let threw = ''; try { sb.saveHours('stu', { hours: ['17', 'all', 'all', 'all', 'all', 'all', 'all'] }, 'Owner'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('All, Off or a time'), 'a bad time is refused');
  sb.saveHours('stu', { shift: 'both' }, 'Owner');
  assert(sb.board(false).rows.find((r: { id: string }) => r.id === 'stu').hours[0] === '17:00', 'changing the shift keeps the hours');

  console.log('salary');
  sp.savePay('stu', { salary: 20000, payDay: 5, phone: '012 345 678', telegram: 'stu_t' }, { id: 'own', name: 'Owner' });
  sb.saveSalary('stu', 25000, 'Owner');
  const pay = sp.getPay('stu');
  assert(pay.salaryCents === 25000 && pay.payDay === 5 && pay.phone === '012 345 678' && pay.telegram === 'stu_t', 'salary from the row keeps phone, Telegram and pay day');
  sb.saveSalary('mgr', 30000, 'Owner');
  assert(sp.getPay('mgr').salaryCents === 30000, 'a first salary from the row works too');
  assert(sb.board(false).rows.every((r: Record<string, unknown>) => !('salaryCents' in r)), 'no salaries without staff · pay');

  console.log('days off');
  sb.addDayOff({ userId: 'stu', from: '2026-12-19', to: '2026-12-20', reason: 'school exam' }, 'mgr');
  threw = ''; try { sb.addDayOff({ userId: 'stu', from: '2026-12-20', to: '2026-12-19' }, 'mgr'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('before the first'), 'last day before the first is refused');
  const lim = sb.scheduleLimits('2026-12-14', '2026-12-20');
  assert(lim.off.stu['2026-12-19'] === 'school exam' && lim.off.stu['2026-12-20'] && !lim.off.stu['2026-12-18'], 'both days show as off on the schedule');
  assert(sb.shiftWarning('stu', '2026-12-19', '17:00') === 'Day off that day (school exam).', 'a shift on a day off warns');
  assert(sb.shiftWarning('stu', '2026-12-14', '11:00') === 'Only from 17:00 that day.', 'a Monday shift at 11:00 warns: only from 17:00');
  assert(sb.shiftWarning('stu', '2026-12-14', '17:00') === null, 'from 17:00 is fine');
  assert(sb.shiftWarning('stu', '2026-12-13', '17:00') === 'That is their usual day off.', 'Sunday: usual day off');

  sb.addDayOff({ userId: 'stu', from: '2026-11-03', reason: 'old' }, 'mgr');
  const realToday = new Date().toISOString().slice(0, 10);
  if (realToday > '2026-11-03' && realToday < '2027-01-15') {
    assert(sb.pastDaysOff().some((o: { reason: string }) => o.reason === 'old') && !sb.daysOff().some((o: { reason: string }) => o.reason === 'old'), 'a past day off moves to Past');
  }

  console.log('who may do what');
  const app = express(); app.use(express.json());
  app.use((req: any, _res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); } catch { /* none */ } next(); });
  app.use('/api/staff-board', staffBoardRoutes);
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role }, getJWTSecret())}`;
  const m = await request(app).get('/api/staff-board').set('Authorization', tok('mgr', 'manager'));
  assert(m.status === 200 && !JSON.stringify(m.body).includes('salaryCents') && m.body.withSalary === false, 'a manager gets the rows without any salary');
  assert(!JSON.stringify(m.body).includes('25000') && !JSON.stringify(m.body).includes('dailyCost'), 'not even a daily cost');
  const ms = await request(app).put('/api/staff-board/stu/salary').set('Authorization', tok('mgr', 'manager')).send({ salaryCents: 1 });
  assert(ms.status === 403 && sp.getPay('stu').salaryCents === 25000, 'a manager cannot change a salary');
  const mh = await request(app).put('/api/staff-board/stu/hours').set('Authorization', tok('mgr', 'manager')).send({ shift: 'evening' });
  assert(mh.status === 200, 'a manager can change shift and hours');
  const md = await request(app).post('/api/staff-board/days-off').set('Authorization', tok('mgr', 'manager')).send({ userId: 'stu', from: '2026-12-24' });
  assert(md.status === 200 && md.body.daysOff.some((d: { from: string }) => d.from === '2026-12-24'), 'a manager adds a day off (no approval step)');
  const o = await request(app).get('/api/staff-board').set('Authorization', tok('own', 'owner'));
  assert(o.body.rows.find((r: { id: string }) => r.id === 'stu').salaryCents === 25000, 'the owner sees salaries');
  assert((await request(app).get('/api/staff-board').set('Authorization', tok('stu', 'server'))).status === 403, 'a server cannot open it');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
