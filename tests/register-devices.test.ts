/**
 * Approval for the staff logins (the register login): computers are listed while approval is off;
 * turning it on keeps the ticked ones; anything else waits; phones, the iPad, the kitchen screens and
 * the owner login are not affected; managers cannot manage it; Railway can switch it off.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-register-devices-'));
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
const { registerDeviceRoutes } = require('../main/routes/register-device');
const R = require('../main/services/register-devices');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.set('trust proxy', 1);
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/register-device', registerDeviceRoutes);
const token = (claims: Record<string, unknown>) => `Bearer ${jwt.sign({ tenantId: 1, ...claims }, getJWTSecret(), { expiresIn: '1h' })}`;
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15';

async function main() {
  initDatabase();
  const db = getDatabase();
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  const add = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@t.test`, role);
  add('u-owner', 'thida/main', 'owner'); add('u-open', 'thida/open', 'manager'); add('u-alex', 'alex', 'cashier');
  const regLogin = token({ userId: 'u-open', role: 'manager' });
  const owner = token({ userId: 'u-owner', role: 'owner' });
  const staff = { userId: 'u-open', role: 'manager' };

  console.log('\nWhile approval is off, computers are listed');
  const counter = await request(app).post('/api/register-device/hello').set('Authorization', regLogin).set('User-Agent', WIN).set('X-Forwarded-For', '152.233.15.120');
  assert(counter.status === 200 && /^[0-9a-f]{64}$/.test(counter.body.token) && counter.body.approvalOn === false, 'the counter computer gets a token');
  const mac = await request(app).post('/api/register-device/hello').set('Authorization', regLogin).set('User-Agent', MAC);
  const again = await request(app).post('/api/register-device/hello').set('Authorization', regLogin).set('X-Register-Device', counter.body.token).set('User-Agent', WIN);
  assert(again.body.token === counter.body.token, 'saying hello again keeps the same token');
  const ownerHello = await request(app).post('/api/register-device/hello').set('Authorization', owner);
  assert(ownerHello.body.state === 'not_needed' && !ownerHello.body.token, 'the owner login does not need it');
  assert(R.registerDeviceProblem(staff, undefined, '/api/orders', null) === null, 'approval off: nothing is blocked');
  const list = await request(app).get('/api/register-device/manage/list').set('Authorization', owner);
  assert(list.status === 200 && list.body.devices.length === 2 && list.body.devices.some((d: any) => d.device === 'Chrome on Windows' && d.lastUser === 'thida/open'), 'the owner sees 2 computers: "Chrome on Windows", used by thida/open');
  assert((await request(app).get('/api/register-device/manage/list').set('Authorization', regLogin)).status === 403, 'a manager cannot see or manage the list');

  console.log('\nTurning approval on');
  const ids = list.body.devices.map((d: any) => d) as any[];
  const counterId = ids.find((d) => d.device === 'Chrome on Windows').id;
  const macId = ids.find((d) => d.device === 'Safari on Mac').id;
  assert((await request(app).post('/api/register-device/manage/turn-on').set('Authorization', owner).send({ ids: [] })).status === 400, 'turning on with nothing ticked is refused (the till would stop)');
  const on = await request(app).post('/api/register-device/manage/turn-on').set('Authorization', owner).send({ ids: [counterId], labels: { [counterId]: 'Counter PC' } });
  assert(on.status === 200 && on.body.approvalOn === true && on.body.devices.find((d: any) => d.id === counterId).label === 'Counter PC', 'on, with the counter kept and named');
  assert(R.registerDeviceProblem(staff, counter.body.token, '/api/orders', null) === null, 'the counter computer keeps working');
  assert(R.registerDeviceProblem({ userId: 'u-alex', role: 'cashier', registerSession: true }, counter.body.token, '/api/orders', null) === null, 'staff PINs on the counter keep working');
  const p1 = R.registerDeviceProblem(staff, mac.body.token, '/api/orders', null);
  assert(p1?.code === 'register_device_pending', 'the Mac now waits for approval');
  assert(R.registerDeviceProblem({ userId: 'u-alex', role: 'cashier', registerSession: true }, mac.body.token, '/api/register-access/unlock', null)?.code === 'register_device_pending', 'a staff PIN on the Mac waits too');
  assert(R.registerDeviceProblem(staff, undefined, '/api/orders', null)?.code === 'register_device_pending', 'a computer with no token waits');
  assert(R.registerDeviceProblem(staff, mac.body.token, '/api/register-device/hello', null) === null && R.registerDeviceProblem(staff, mac.body.token, '/api/auth/logout', null) === null, 'a waiting computer can still ask and log out');

  console.log('\nNot affected');
  assert(R.registerDeviceProblem({ userId: 'u-owner', role: 'owner' }, undefined, '/api/office', null) === null, 'the owner login (own approval)');
  assert(R.registerDeviceProblem({ userId: 'u-alex', role: 'cashier', phoneLink: 'x' }, undefined, '/api/orders', null) === null, 'a staff phone (QR card)');
  assert(R.registerDeviceProblem({ userId: 'u-alex', role: 'cashier', registerSession: true, purchasingPhone: 'p' }, undefined, '/api/purchasing/list', null) === null, 'a Purchasing phone');
  assert(R.registerDeviceProblem({ userId: 'u-alex', role: 'cashier', registerSession: true, payablesPhone: 'p' }, undefined, '/api/payees', null) === null, 'a Payables phone');
  assert(R.registerDeviceProblem({ userId: 'register-ipad', role: 'server' }, undefined, '/api/mini/orders', null) === null, 'the Register iPad pairing');
  assert(R.registerDeviceProblem(staff, undefined, '/api/kds/orders', null) === null, 'the kitchen screens');

  console.log('\nApprove, refuse, block, emergency off');
  await request(app).post(`/api/register-device/manage/${macId}/refuse`).set('Authorization', owner);
  assert(R.registerDeviceProblem(staff, mac.body.token, '/api/orders', null)?.code === 'register_device_refused', 'refused: the Mac is told it is blocked');
  const back = await request(app).post('/api/register-device/hello').set('Authorization', regLogin).set('X-Register-Device', mac.body.token);
  assert(back.body.state === 'refused' && back.body.token === mac.body.token, 'saying hello again does not undo a refusal');
  await request(app).post(`/api/register-device/manage/${counterId}/refuse`).set('Authorization', owner);
  assert(R.registerDeviceProblem(staff, counter.body.token, '/api/orders', null)?.code === 'register_device_refused', 'blocking an approved computer stops it');
  await request(app).post(`/api/register-device/manage/${counterId}/approve`).set('Authorization', owner).send({ label: 'Counter PC' });
  assert(R.registerDeviceProblem(staff, counter.body.token, '/api/orders', null) === null, 'approving it again lets it back');
  process.env.REGISTER_DEVICE_APPROVAL = 'off';
  assert(R.registerDeviceProblem(staff, mac.body.token, '/api/orders', null) === null, 'Railway REGISTER_DEVICE_APPROVAL=off switches it off');
  delete process.env.REGISTER_DEVICE_APPROVAL;
  await request(app).post('/api/register-device/manage/turn-off').set('Authorization', owner);
  assert(R.registerDeviceProblem(staff, mac.body.token, '/api/orders', null) === null, 'turned off in Office: nothing is blocked');
  assert(!JSON.stringify(db.prepare('SELECT * FROM register_devices').all()).includes(counter.body.token), 'only a hash of the token is stored');

  console.log(`\n${failed ? '❌' : '✅'} Register devices: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
