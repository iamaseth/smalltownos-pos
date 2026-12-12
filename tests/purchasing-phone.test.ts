/**
 * BackStreet Purchasing on phones: approve once (QR code from the owner), then just a PIN.
 * Own phone: that person's PIN only. Shared phone: the PIN says who it is (like the till).
 * The PIN session reaches /api/purchasing only, stops when the phone is removed or Purchasing is
 * turned off, and 5 wrong PINs remove the phone. Goes through the real login gate (requireAuth).
 * Run: node tests/run-electron-node-test.cjs tests/purchasing-phone.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchasing-phone-'));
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
const { purchasingAppRoutes, isPurchasingAppPath } = require('../main/routes/purchasing-app');
const { getJWTSecret } = require('../main/routes/auth');

function seedPerson(db: any, id: string, role: string, pin: string | null): Record<string, string> {
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Purchasing phones');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  const M = seedPerson(db, 'mgr', 'manager', '1111');
  seedPerson(db, 'cook', 'server', '2468');
  seedPerson(db, 'cook2', 'server', '1357');
  seedPerson(db, 'waiter', 'server', '9999');
  seedPerson(db, 'nopin', 'server', null);
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('cook', 'purchasing.order', 'allow', ?), ('cook2', 'purchasing.order', 'allow', ?), ('nopin', 'purchasing.order', 'allow', ?)`).run(ownerId, ownerId, ownerId);

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(requireAuth);
  app.use('/api/purchasing', purchasingRoutes);
  app.use('/api/purchasing-app', purchasingAppRoutes);
  app.get('/api/orders', (_req: any, res: any) => res.json({ ok: true }));
  app.get('/api/purchasing-appx', (_req: any, res: any) => res.json({ ok: true }));
  const { baseUrl, server } = await startServer(app);
  const dev = (token: string) => ({ Authorization: `Device ${token}` });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  try {
    console.log('\n─── the gate ───');
    assertOrThrow(isPurchasingAppPath('POST', '/api/purchasing-app/unlock') && !isPurchasingAppPath('GET', '/api/purchasing-app/unlock') && !isPurchasingAppPath('POST', '/api/purchasing-app/unlock/x') && !isPurchasingAppPath(undefined as any, '/api/purchasing-app/unlock'), 'only the exact paths skip the staff login');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-appx', {})).status, 401, 'a lookalike path still needs a login');

    console.log('\n─── owner makes codes ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/phones', { headers: M })).status, 403, 'a manager cannot approve phones (owner only)');
    const page = (await api(baseUrl, '/api/purchasing/phones', { headers: O })).data;
    assertOrThrow(page.people.some((p: any) => p.id === 'cook') && page.people.some((p: any) => p.id === 'mgr') && !page.people.some((p: any) => p.id === 'waiter' || p.id === 'nopin'), 'people with Purchasing and a PIN (not the waiter, not one without a PIN)');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/phones/code', { method: 'POST', headers: O, body: { userId: 'waiter' } })).data.code, 'not_allowed', 'no code for someone without Purchasing');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/phones/code', { method: 'POST', headers: O, body: { userId: 'nopin' } })).data.code, 'no_pin', 'no code for someone without a PIN');
    const own = (await api(baseUrl, '/api/purchasing/phones/code', { method: 'POST', headers: O, body: { userId: 'cook' } })).data;
    assertOrThrow(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(own.code) && own.link.endsWith(`/purchasing#p=${own.code.replace('-', '')}`) && own.qr.startsWith('data:image/png') && own.name === 'cook', 'a code, a link and a QR for cook');
    const shared = (await api(baseUrl, '/api/purchasing/phones/code', { method: 'POST', headers: O, body: { userId: 'shared' } })).data;
    assertOrThrow(shared.name === null, 'a code for a shared phone');

    console.log('\n─── cook’s own phone ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/enroll', { method: 'POST', body: { code: 'AAAA-BBBB' } })).status, 400, 'a wrong code is refused');
    const e1 = (await api(baseUrl, '/api/purchasing-app/enroll', { method: 'POST', body: { code: own.code.toLowerCase(), label: 'Cook phone' } })).data;
    assertOrThrow(e1.token && e1.name === 'cook' && e1.shared === false, 'approved for cook');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/enroll', { method: 'POST', body: { code: own.code } })).status, 400, 'a code works only once');
    const p1 = (await api(baseUrl, '/api/purchasing-app/people', { method: 'POST', headers: dev(e1.token) })).data;
    assertOrThrow(p1.shared === false && p1.people.length === 1 && p1.people[0].name === 'cook', 'own phone: only cook');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e1.token), body: { pin: '1357' } })).data.code, 'wrong_pin', 'another person’s PIN does not open cook’s phone');
    const u1 = await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e1.token), body: { pin: '2468', userId: 'mgr' } });
    assertOrThrow(u1.status === 200 && u1.data.name === 'cook', 'cook’s PIN opens it as cook (a different name sent is ignored)');
    const t1 = u1.data.access_token;
    const me = (await api(baseUrl, '/api/purchasing/me', { headers: bearer(t1) })).data;
    assertOrThrow(me.name === 'cook' && me.can_order === true && me.phone === true && me.can_manage_phones === false, 'Purchasing works on the phone');
    assertEqualOrThrow((await api(baseUrl, '/api/orders', { headers: bearer(t1) })).data.code, 'buy_only', 'the phone session cannot reach the POS');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/phones', { headers: bearer(t1) })).status, 403, 'nor the phone approvals');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/people', { method: 'POST', headers: dev('x'.repeat(40)) })).data.code, 'buy_phone_unknown', 'an unknown phone gets nothing');

    console.log('\n─── shared kitchen phone ───');
    const e2 = (await api(baseUrl, '/api/purchasing-app/enroll', { method: 'POST', body: { code: shared.code, label: 'Kitchen phone' } })).data;
    const p2 = (await api(baseUrl, '/api/purchasing-app/people', { method: 'POST', headers: dev(e2.token) })).data;
    assertOrThrow(p2.shared === true && p2.people.length === 0, 'shared phone: no name list, just a PIN pad');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '9999' } })).data.code, 'wrong_pin', 'the waiter’s PIN (no Purchasing) does not open it');
    const asCook = await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '2468', userId: 'cook2' } });
    assertOrThrow(asCook.status === 200 && asCook.data.name === 'cook', 'cook’s PIN opens it as cook (the PIN decides, not a name sent)');
    const u2 = await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '1357' } });
    assertOrThrow(u2.status === 200 && u2.data.name === 'cook2', 'cook2’s PIN opens it as cook2');
    const t2 = u2.data.access_token;
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: bearer(t2) })).data.name, 'cook2', 'works as cook2');
    await api(baseUrl, '/api/purchasing-app/lock', { method: 'POST', headers: bearer(t2) });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: bearer(t2) })).status, 401, 'Lock ends the session (the next person needs their own PIN)');

    db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('2468', 4), 'cook2');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '2468' } })).data.code, 'pin_not_unique', 'two people with the same PIN: refused, not guessed');
    db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('1357', 4), 'cook2');

    console.log('\n─── turning things off ───');
    db.prepare(`UPDATE user_permission_overrides SET effect = 'deny' WHERE user_id = 'cook' AND permission_id = 'purchasing.order'`).run();
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: bearer(t1) })).data.code, 'buy_not_allowed', 'Purchasing turned off → the open session stops at once');
    db.prepare(`UPDATE user_permission_overrides SET effect = 'allow' WHERE user_id = 'cook' AND permission_id = 'purchasing.order'`).run();
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: bearer(t1) })).status, 200, 'turned back on → works again');
    const phones = (await api(baseUrl, '/api/purchasing/phones', { headers: O })).data.phones;
    assertOrThrow(phones.length === 2 && phones.some((p: any) => p.shared && p.label === 'Kitchen phone') && phones.some((p: any) => p.userName === 'cook' && p.lastUsedAt), 'owner sees both phones, who and when last used');
    await api(baseUrl, `/api/purchasing/phones/${phones.find((p: any) => !p.shared).id}/remove`, { method: 'POST', headers: O, body: {} });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: bearer(t1) })).data.code, 'buy_phone_unknown', 'phone removed → the open session stops at once');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e1.token), body: { pin: '2468' } })).data.code, 'buy_phone_unknown', 'and the PIN no longer opens it');

    console.log('\n─── wrong PINs ───');
    // The PIN step allows 20 tries a minute from one place; wait for a fresh minute.
    await new Promise((resolve) => setTimeout(resolve, 61_000));
    for (let i = 1; i <= 4; i += 1) {
      const r = await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '0000' } });
      assertEqualOrThrow(r.data.code, 'wrong_pin', `wrong PIN ${i}: ${r.data.error}`);
    }
    const ok = await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '2468' } });
    assertEqualOrThrow(ok.status, 200, 'a right PIN resets the count');
    for (let i = 1; i <= 4; i += 1) await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '0000' } });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(e2.token), body: { pin: '0000', userId: 'cook2' } })).data.code, 'buy_phone_removed', '5 wrong PINs in a row remove the phone');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing-app/people', { method: 'POST', headers: dev(e2.token) })).data.code, 'buy_phone_unknown', 'the phone then needs a new approval');
    console.log('\n✅ Purchasing phone tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
