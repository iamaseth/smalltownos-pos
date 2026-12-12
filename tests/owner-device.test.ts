/**
 * BackStreet: computer approval for the owner login. Off by default; turning it on approves that
 * computer only; other owner computers wait; staff sessions are not affected; Railway can switch it off.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-owner-device-'));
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
const crypto = require('crypto');
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { requireAuth } = require('../main/server');
const { officeRoutes } = require('../main/routes/office');
const { ownerDeviceRoutes } = require('../main/routes/owner-device');
const { ownerDeviceProblem, resetRecoveryLimitForTests } = require('../main/services/owner-devices');
const { createRegisterSession } = require('../main/services/register-session');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use(requireAuth);
app.use('/api/office', officeRoutes);
app.use('/api/owner-device', ownerDeviceRoutes);
const token = (id: string, role: string) => jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' });

async function main() {
  initDatabase();
  const db = getDatabase();
  for (const role of ['owner', 'manager']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role, `${role}@device.test`, role);
  }
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', business_day_start_time: '08:00' });
  const owner = `Bearer ${token('u-owner', 'owner')}`;
  const get = (path: string, dev?: string) => { const r = request(app).get(path).set('Authorization', owner); return dev ? r.set('X-Owner-Device', dev) : r; };
  const post = (path: string, dev?: string, body: object = {}) => { const r = request(app).post(path).set('Authorization', owner); return (dev ? r.set('X-Owner-Device', dev) : r).send(body); };
  // The owner's PIN session (Office needs the owner PIN unless the computer is approved).
  createRegisterSession('pin-1', 'u-owner');
  const ownerPin = `Bearer ${jwt.sign({ userId: 'u-owner', role: 'owner', tenantId: 1, registerSession: true, jti: 'pin-1' }, getJWTSecret(), { expiresIn: '1h' })}`;
  const pinPost = (path: string, dev?: string, body: object = {}) => { const r = request(app).post(path).set('Authorization', ownerPin); return (dev ? r.set('X-Owner-Device', dev) : r).send(body); };

  console.log('\nOff by default');
  const free = await get('/api/office/me');
  assert(free.status === 403 && free.body.code === 'office_pin', 'with approval off, the owner login alone does not open Office: it asks for the owner PIN');
  assert((await request(app).get('/api/office/me').set('Authorization', ownerPin)).status === 200, 'with the owner PIN, Office opens from any computer');

  console.log('\nTurning it on');
  const laptop = (await post('/api/owner-device/hello')).body.token as string;
  assert(/^[0-9a-f]{64}$/.test(laptop), 'a computer gets a random token');
  const sneaky = (await post('/api/owner-device/hello')).body.token as string;
  const preApprove = await pinPost('/api/owner-device/1/approve');
  assert(preApprove.status === 409, 'nothing can be approved while approval is off');
  const on = await pinPost('/api/owner-device/turn-on', laptop, { label: 'Owner laptop' });
  const codes: string[] = on.body.codes || [];
  assert(codes.length === 8 && codes.every((c) => /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/.test(c)), 'turning it on gives 8 recovery codes, shown once');
  const codeRows = JSON.stringify(db.prepare('SELECT * FROM owner_recovery_codes').all());
  assert(!codes.some((c) => codeRows.includes(c.replace('-', ''))), 'the codes themselves are not stored');
  assert(on.status === 200 && on.body.approvalOn === true && on.body.devices.length === 1 && on.body.devices[0].thisOne, 'turning it on approves this computer, and only this one');
  const stored = JSON.stringify(db.prepare('SELECT * FROM owner_devices').all());
  assert(!stored.includes(laptop) && stored.includes(crypto.createHash('sha256').update(laptop).digest('hex')), 'only a hash of the token is stored');

  console.log('\nOther computers wait');
  assert((await get('/api/office/me', laptop)).status === 200, 'the approved laptop still opens Office');
  const none = await get('/api/office/me');
  assert(none.status === 403 && none.body.code === 'device_pending', 'a computer without a token waits');
  assert((await get('/api/office/me', sneaky)).status === 403, 'a computer that asked while approval was off is not approved');
  const other = (await post('/api/owner-device/hello')).body.token as string;
  assert((await get('/api/owner-device/status', other)).body.state === 'pending', 'a new computer can ask, and sees "waiting"');
  const self = await post('/api/owner-device/2/approve', other);
  assert(self.status === 403, 'a waiting computer cannot approve anything, itself included');
  const list = (await get('/api/owner-device/list', laptop)).body;
  const waitingId = list.devices.find((d: any) => d.state === 'pending' && !d.thisOne)?.id;
  assert(!!waitingId, 'the laptop sees the waiting computer');
  const ok = await post(`/api/owner-device/${waitingId}/approve`, laptop, { label: 'Office PC' });
  assert(ok.status === 200, 'the laptop approves it');

  console.log('\nRemoving');
  const pcId = ok.body.devices.find((d: any) => d.label === 'Office PC')?.id;
  const otherNow = (await post('/api/owner-device/hello', other)).body;
  assert(otherNow.state === 'approved', 'the approved computer is now in');
  const ownself = await post(`/api/owner-device/${ok.body.devices.find((d: any) => d.thisOne).id}/remove`, laptop);
  assert(ownself.status === 409, 'you cannot remove the computer you are using');
  assert((await post(`/api/owner-device/${pcId}/remove`, laptop)).status === 200, 'the laptop removes the PC');
  assert((await get('/api/office/me', other)).status === 403, 'a removed computer stops at once');

  console.log('\nRecovery codes');
  const lost = (await post('/api/owner-device/hello')).body.token as string;
  const wrong = await post('/api/owner-device/recover', lost, { code: 'AAAA-AAAA' });
  assert(wrong.status === 400 && wrong.body.code === 'bad_code', 'a wrong code does not work');
  const good = await post('/api/owner-device/recover', lost, { code: codes[0].toLowerCase().replace('-', ' ') });
  assert(good.status === 200 && good.body.state === 'approved', 'a waiting computer types a paper code and is approved');
  assert((await get('/api/office/me', lost)).status === 200, 'it opens Office at once');
  const again = (await post('/api/owner-device/hello')).body.token as string;
  assert((await post('/api/owner-device/recover', again, { code: codes[0] })).status === 400, 'each code works only once');
  const left = (await get('/api/owner-device/list', laptop)).body.codesLeft;
  assert(left === 7, `7 codes left (got ${left})`);
  const fresh = await post('/api/owner-device/codes', laptop);
  assert(fresh.status === 200 && fresh.body.codes.length === 8 && fresh.body.codesLeft === 8, 'the laptop makes a new set of 8');
  assert((await post('/api/owner-device/recover', again, { code: codes[1] })).status === 400, 'old unused codes stop working after a new set');
  for (let i = 0; i < 5; i++) await post('/api/owner-device/recover', again, { code: 'ZZZZ-ZZZZ' });
  const blocked = await post('/api/owner-device/recover', again, { code: fresh.body.codes[0] });
  assert(blocked.status === 429, 'after 5 wrong codes in an hour even a right one waits: guessing is useless');
  resetRecoveryLimitForTests();
  assert((await post('/api/owner-device/codes', again)).status === 403, 'a waiting computer cannot make new codes');

  console.log('\nNot affected');
  const mgr = await request(app).get('/api/office/me').set('Authorization', `Bearer ${token('u-manager', 'manager')}`);
  assert(mgr.status === 403 && mgr.body.code !== 'device_pending', 'a manager is refused by the owner-only rule, not asked for approval');
  assert(ownerDeviceProblem({ role: 'owner', registerSession: true }, undefined, '/api/orders') === null, 'a staff PIN session at the till is not checked');
  assert(ownerDeviceProblem({ role: 'owner', phoneLink: 'x' }, undefined, '/api/orders') === null, 'a staff phone is not checked');
  assert(ownerDeviceProblem({ role: 'owner' }, undefined, '/api/auth/logout') === null, 'a waiting computer can still log out');

  console.log('\nSwitching it off');
  process.env.OWNER_DEVICE_APPROVAL = 'off';
  const offEnv = await get('/api/office/me');
  assert(offEnv.status === 403 && offEnv.body.code === 'office_pin', 'OWNER_DEVICE_APPROVAL=off on Railway: no computer check, only the owner PIN');
  assert((await request(app).get('/api/office/me').set('Authorization', ownerPin)).status === 200, 'OWNER_DEVICE_APPROVAL=off on Railway lets the owner in again with the PIN');
  delete process.env.OWNER_DEVICE_APPROVAL;
  assert((await get('/api/office/me')).status === 403, 'without it, approval is back');
  assert((await post('/api/owner-device/turn-off', laptop)).body.approvalOn === false, 'the laptop can turn approval off');
  assert((await request(app).get('/api/office/me').set('Authorization', ownerPin)).status === 200, 'and then any computer works again, with the owner PIN');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
