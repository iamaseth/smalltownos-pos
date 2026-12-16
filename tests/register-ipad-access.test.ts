/**
 * BackStreet Riverside: the Register iPad on the Staff access list (its own card, one switch, same setup
 * code; a manager's or the owner's PIN on the iPad approves it; Remove device / switch off cut it off).
 * Separate file so the join rate limit starts fresh. Office → Staff access: the owner switches apps on per person and makes one-time
 * setup codes (days, one per person). The phone types the code + that person's OWN PIN and joins the
 * phone apps; the existing per-request phone checks then apply. Goes through the real login gate.
 * Run: node tests/run-electron-node-test.cjs tests/staff-access.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-register-ipad-access-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { initTestDb, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { requireAuth } = require('../main/server');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { purchasingAppRoutes } = require('../main/routes/purchasing-app');
const { payablesAppRoutes } = require('../main/routes/payables-app');
const { staffAccessRoutes, staffJoinRoutes, isStaffJoinPath } = require('../main/routes/staff-access');
const { getJWTSecret } = require('../main/routes/auth');
const { needsOfficePin } = require('../main/services/office-pin');
const { createRegisterSession } = require('../main/services/register-session');

function seedPerson(db: any, id: string, role: string, pin: string | null, email: string | null = null): Record<string, string> {
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, email ?? `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Register iPad in Staff access');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  // The Office needs the owner PIN: an owner PIN session, as the till gives after the PIN pad.
  createRegisterSession('owner-pin-session', ownerId);
  const O = { Authorization: `Bearer ${jwt.sign({ userId: ownerId, email: 'owner@test.local', role: 'owner', registerSession: true, jti: 'owner-pin-session' }, getJWTSecret(), { expiresIn: '1h' })}` };
  const M = seedPerson(db, 'ly', 'manager', '1111');
  seedPerson(db, 'bobo', 'server', '2468');
  seedPerson(db, 'alex', 'cashier', '3691');
  seedPerson(db, 'nopin', 'server', null);
  seedPerson(db, 'register-ipad', 'server', null, 'register-ipad@device.local');
  seedPerson(db, 'mong', 'server', '5791');
  // POS on phone is on by default for sales roles; switch it off here so the app lists below stay simple.
  for (const id of ['ly', 'bobo', 'alex', 'nopin', 'mong']) db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at) VALUES (?, 'pos.phone', 'deny', ?, ?, ?)`).run(id, ownerId, now(), now());

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(requireAuth);
  app.use('/api/office/staff-access', staffAccessRoutes);
  app.use('/api/purchasing', purchasingRoutes);
  app.use('/api/purchasing-app', purchasingAppRoutes);
  app.use('/api/payables-app', payablesAppRoutes);
  app.use('/api/staff-join', staffJoinRoutes);
  app.get('/api/staff-joinx', (_req: any, res: any) => res.json({ ok: true }));
  app.get('/api/payees', (_req: any, res: any) => res.json({ ok: true }));
  app.use('/api/talent-pay', require('../main/routes/talent-pay').talentPayRoutes);
  app.use('/api/office/events', require('../main/routes/events').eventsRoutes);
  app.use('/api/deposit-app', require('../main/routes/deposit-app').depositAppRoutes);
  app.get('/api/office/day', (_req: any, res: any) => res.json({ ok: true }));
  app.use('/api/mini', require('../main/routes/mini').miniDeviceRoutes);
  const { baseUrl, server } = await startServer(app);
  const dev = (token: string) => ({ Authorization: `Device ${token}` });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const P = '/api/office/staff-access';
  try {
    let page: any;
    page = (await api(baseUrl, P, { headers: O })).data;
    const ipadCard = page.staff.find((s: any) => s.device);
    assertOrThrow(ipadCard && ipadCard.id === 'register-ipad' && ipadCard.name === 'Register iPad' && page.staff[0].device, 'the Register iPad has its own card, first on the list');
    assertOrThrow(ipadCard.apps.length === 1 && ipadCard.apps[0].key === 'register' && ipadCard.apps[0].on, 'one switch, Register iPad, on');
    assertOrThrow(!page.staff.filter((s: any) => !s.device).some((s: any) => s.apps.some((a: any) => a.key === 'register')), 'staff cards have no Register iPad switch');
    assertEqualOrThrow((await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'register-ipad', app: 'payables', on: true } })).status, 400, 'the iPad cannot get staff apps');
    const ic = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['register-ipad'], days: 2 } })).data.made[0];
    assertOrThrow(ic && ic.device && ic.name === 'Register iPad' && ic.apps.join() === 'Register iPad', 'a setup code for the iPad, no PIN needed on its card');
    const ipeek = (await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: ic.code } })).data;
    assertOrThrow(ipeek.device === true && ipeek.name === 'Register iPad', 'the iPad sees "Add this Register iPad"');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: ic.code, pin: '2468' } })).data.code, 'wrong_pin', "a server's PIN does not approve it");
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: ic.code, pin: '3691' } })).data.code, 'wrong_pin', "nor a cashier's");
    const ij = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: ic.code, pin: '1111', label: 'Counter iPad' } })).data;
    assertOrThrow(typeof ij.tokens?.register === 'string' && ij.apps.join() === 'register' && ij.approvedBy === 'ly', 'a manager PIN approves it: the iPad gets its device token');
    assertOrThrow(!ij.tokens.payables && !ij.tokens.purchasing && !ij.tokens.phone, 'and nothing else');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: ic.code, pin: '1111' } })).data.code, 'bad_code', 'the code works once');
    assertEqualOrThrow((await api(baseUrl, '/api/mini/floor', { headers: dev(ij.tokens.register) })).status, 200, 'the iPad opens the floor plan');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: ij.tokens } })).data.apps.join(), 'register', 'my-apps: Register iPad');
    page = (await api(baseUrl, P, { headers: O })).data;
    assertOrThrow(page.staff[0].phones.some((p: any) => p.label === 'Counter iPad'), 'Staff access lists it on the Register iPad card');
    page = (await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'register-ipad', app: 'register', on: false } })).data;
    assertEqualOrThrow((await api(baseUrl, '/api/mini/floor', { headers: dev(ij.tokens.register) })).status, 403, 'switch off: every iPad stops at once');
    assertEqualOrThrow((await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['register-ipad'], days: 1 } })).data.skipped[0].reason, 'Switch on Register iPad first', 'no code while it is off');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'register-ipad', app: 'register', on: true } });
    assertEqualOrThrow((await api(baseUrl, '/api/mini/floor', { headers: dev(ij.tokens.register) })).status, 200, 'switch on again: it works again');
    const ic2 = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['register-ipad'], days: 1 } })).data.made[0];
    for (let i = 0; i < 5; i += 1) await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: ic2.code, pin: '0000' } });
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: ic2.code } })).data.code, 'bad_code', '5 wrong PINs cancel the iPad code');
    page = (await api(baseUrl, `${P}/remove-phones`, { method: 'POST', headers: O, body: { userId: 'register-ipad' } })).data;
    assertEqualOrThrow((await api(baseUrl, '/api/mini/floor', { headers: dev(ij.tokens.register) })).status, 401, 'Remove device: the iPad is cut off');
    assertEqualOrThrow((await api(baseUrl, P, { headers: O })).data.staff[0].phones.length, 0, 'and its card shows no iPad');
    assertEqualOrThrow((await api(baseUrl, `${P}/hide`, { method: 'POST', headers: O, body: { userId: 'register-ipad', hide: true } })).status, 404, 'the iPad card cannot be hidden');
    console.log('\n✅ Register iPad access checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
