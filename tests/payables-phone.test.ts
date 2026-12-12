/**
 * BackStreet Riverside Payables on a phone: the owner approves a phone for ONE person (never shared),
 * then just their PIN. The PIN session reaches /api/payees only (never Office, settings, staff pay,
 * permissions, purchasing or the till), stops when the phone is removed or the permission is taken
 * away, and 5 wrong PINs remove the phone. Goes through the real login gate (requireAuth).
 * Run: node tests/run-electron-node-test.cjs tests/payables-phone.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-payables-phone-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { initTestDb, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { requireAuth } = require('../main/server');
const { payeeRoutes } = require('../main/routes/payees');
const { payablesAppRoutes, isPayablesAppPath } = require('../main/routes/payables-app');
const { getJWTSecret } = require('../main/routes/auth');

function seedPerson(db: any, id: string, role: string, pin: string | null): Record<string, string> {
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Payables phones');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  const M = seedPerson(db, 'mgr', 'manager', '1111');
  seedPerson(db, 'ly', 'manager', '2468');
  seedPerson(db, 'nopin', 'manager', null);
  db.prepare(`UPDATE users SET pin_hash = ? WHERE id = ?`).run(bcrypt.hashSync('8642', 4), ownerId);
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('ly', 'payables.manage', 'allow', ?), ('nopin', 'payables.manage', 'allow', ?)`).run(ownerId, ownerId);

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(requireAuth);
  app.use('/api/payees', payeeRoutes);
  app.use('/api/payables-app', payablesAppRoutes);
  for (const p of ['/api/office/day', '/api/settings', '/api/staff-pay/people', '/api/authorization/users', '/api/purchasing/me', '/api/orders', '/api/payeesx', '/api/backups']) {
    app.get(p, (_req: any, res: any) => res.json({ ok: true }));
  }
  const { baseUrl, server } = await startServer(app);
  const dev = (token: string) => ({ Authorization: `Device ${token}` });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  try {
    console.log('\n─── the gate ───');
    assertOrThrow(isPayablesAppPath('POST', '/api/payables-app/unlock') && !isPayablesAppPath('GET', '/api/payables-app/unlock') && !isPayablesAppPath('POST', '/api/payables-app/phones/code'), 'only the exact approve/PIN paths skip the staff login');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/phones', {})).status, 401, 'the phone list needs a login');

    console.log('\n─── owner makes codes ───');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/phones', { headers: M })).status, 403, 'a manager cannot approve phones (owner only)');
    const page = (await api(baseUrl, '/api/payables-app/phones', { headers: O })).data;
    assertOrThrow(page.people.some((p: any) => p.id === 'ly') && !page.people.some((p: any) => p.id === 'mgr' || p.id === 'nopin'), 'only people with Payables and a PIN can get a phone');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/phones/code', { method: 'POST', headers: O, body: { userId: 'shared' } })).data.code, 'bad_person', 'no shared Payables phones');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/phones/code', { method: 'POST', headers: O, body: { userId: 'mgr' } })).data.code, 'not_allowed', 'no code for someone without Payables');
    const code = (await api(baseUrl, '/api/payables-app/phones/code', { method: 'POST', headers: O, body: { userId: 'ly' } })).data;
    assertOrThrow(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code.code) && code.link.endsWith(`/payables-app#p=${code.code.replace('-', '')}`) && code.name === 'ly', 'a code and link for Ly');

    console.log('\n─── Ly’s phone ───');
    const e = (await api(baseUrl, '/api/payables-app/enroll', { method: 'POST', body: { code: code.code, label: 'Ly phone' } })).data;
    assertOrThrow(e.token && e.name === 'ly' && e.shared === false, 'approved for Ly');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/enroll', { method: 'POST', body: { code: code.code } })).status, 400, 'a code works only once');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(e.token), body: { pin: '1111' } })).data.code, 'wrong_pin', 'another person’s PIN does not open it');
    const u = (await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(e.token), body: { pin: '2468' } })).data;
    assertOrThrow(u.access_token && u.name === 'ly', 'Ly’s PIN opens it');
    const L = bearer(u.access_token);
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: L })).status, 200, 'it reaches Who we pay');
    for (const p of ['/api/office/day', '/api/settings', '/api/staff-pay/people', '/api/authorization/users', '/api/purchasing/me', '/api/orders', '/api/payeesx', '/api/backups', '/api/payables-app/phones']) {
      assertEqualOrThrow((await api(baseUrl, p, { headers: L })).status, 403, `but not ${p}`);
    }

    console.log('\n─── turned off ───');
    db.prepare(`DELETE FROM user_permission_overrides WHERE user_id = 'ly' AND permission_id = 'payables.manage'`).run();
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: L })).status, 403, 'untick the permission: the very next request is refused');
    db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('ly', 'payables.manage', 'allow', ?)`).run(ownerId);
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: L })).status, 200, 'and allowed again when ticked back');
    const phones = (await api(baseUrl, '/api/payables-app/phones', { headers: O })).data.phones;
    await api(baseUrl, `/api/payables-app/phones/${phones[0].id}/remove`, { method: 'POST', headers: O });
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: L })).status, 401, 'a removed phone stops straight away');

    console.log('\n─── the owner on a phone ───');
    const oc = (await api(baseUrl, '/api/payables-app/phones/code', { method: 'POST', headers: O, body: { userId: ownerId } })).data;
    const oe = (await api(baseUrl, '/api/payables-app/enroll', { method: 'POST', body: { code: oc.code } })).data;
    const ou = (await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(oe.token), body: { pin: '8642' } })).data;
    const OP = bearer(ou.access_token);
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: OP })).status, 200, 'the owner’s Payables phone reaches Who we pay');
    for (const p of ['/api/office/day', '/api/settings', '/api/authorization/users', '/api/backups']) {
      assertEqualOrThrow((await api(baseUrl, p, { headers: OP })).status, 403, `even the owner’s phone session cannot reach ${p}`);
    }

    console.log('\n─── wrong PINs ───');
    const c2 = (await api(baseUrl, '/api/payables-app/phones/code', { method: 'POST', headers: O, body: { userId: 'ly' } })).data;
    const e2 = (await api(baseUrl, '/api/payables-app/enroll', { method: 'POST', body: { code: c2.code } })).data;
    let last: any = null;
    for (let i = 0; i < 5; i += 1) last = await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '0000' } });
    assertEqualOrThrow(last.data.code, 'pay_phone_removed', '5 wrong PINs remove the phone');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '2468' } })).status, 401, 'then even the right PIN needs a new code');
    console.log('\nAll payables phone checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
