/**
 * BackStreet Riverside Office → Staff access: the owner switches apps on per person and makes one-time
 * setup codes (days, one per person). The phone types the code + that person's OWN PIN and joins the
 * phone apps; the existing per-request phone checks then apply. Goes through the real login gate.
 * Run: node tests/run-electron-node-test.cjs tests/staff-access.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-staff-access-'));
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
  console.log('Staff access');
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
  const { baseUrl, server } = await startServer(app);
  const dev = (token: string) => ({ Authorization: `Device ${token}` });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const P = '/api/office/staff-access';
  try {
    console.log('\n─── gates ───');
    assertOrThrow(isStaffJoinPath('POST', '/api/staff-join/redeem') && !isStaffJoinPath('GET', '/api/staff-join/redeem') && !isStaffJoinPath('POST', '/api/staff-join/redeem/x'), 'only the exact phone paths skip the staff login');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-joinx', {})).status, 401, 'a lookalike path still needs a login');
    assertOrThrow(needsOfficePin('/api/office/staff-access') && needsOfficePin('/api/office/staff-access/codes'), 'the owner page is behind the Office PIN');
    assertEqualOrThrow((await api(baseUrl, P, { headers: M })).status, 403, 'a manager cannot open Staff access (owner only)');

    console.log('\n─── the page ───');
    let page = (await api(baseUrl, P, { headers: O })).data;
    const names = page.staff.map((s: any) => s.id);
    assertOrThrow(names.includes('bobo') && names.includes('ly') && names.includes('nopin') && !page.staff.some((s: any) => s.id === 'register-ipad' && !s.device) && page.staff.some((s: any) => s.role === 'owner'), 'all staff with a login and the owner, not device accounts');
    const bobo0 = page.staff.find((s: any) => s.id === 'bobo');
    assertOrThrow(bobo0.apps.map((a: any) => a.key).join() === 'purchasing,payables,events,talentpay,staffpay,deposit,phone', 'seven apps in card order');
    assertOrThrow(bobo0.apps.find((a: any) => a.key === 'events').available === true && bobo0.apps.find((a: any) => a.key === 'phone').available === true, 'Events and POS on phone can be switched');
    assertEqualOrThrow(page.staff.find((s: any) => s.id === 'nopin').hasPin, false, 'no PIN shows');

    console.log('\n─── switches are the permissions ───');
    assertEqualOrThrow((await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'bobo', app: 'nothing', on: true } })).data.code, 'bad_app', 'an unknown app cannot be switched');
    page = (await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'bobo', app: 'purchasing', on: true } })).data;
    assertOrThrow(page.staff.find((s: any) => s.id === 'bobo').apps.find((a: any) => a.key === 'purchasing').on, 'Purchasing on for Bobo');
    assertEqualOrThrow(db.prepare("SELECT effect FROM user_permission_overrides WHERE user_id='bobo' AND permission_id='purchasing.order'").get().effect, 'allow', 'written as his till permission');
    page = (await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'ly', app: 'payables', on: true } })).data;
    assertOrThrow(page.staff.find((s: any) => s.id === 'ly').apps.find((a: any) => a.key === 'payables').on, 'Payables on for Ly');

    console.log('\n─── codes ───');
    const made = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['bobo', 'ly', 'alex', 'nopin'], days: 3 } })).data;
    assertEqualOrThrow(made.made.length, 2, 'codes for Bobo and Ly');
    assertOrThrow(made.skipped.some((s: any) => s.userId === 'alex' && /Switch on/.test(s.reason)) && made.skipped.some((s: any) => s.userId === 'nopin' && /PIN/.test(s.reason)), 'Alex (no app) and no-PIN skipped with a reason');
    const bc = made.made.find((m: any) => m.userId === 'bobo');
    assertOrThrow(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(bc.code) && bc.link.endsWith(`/join#join=${bc.code.replace('-', '')}`) && bc.qr.startsWith('data:image/png') && bc.apps.join() === 'Purchasing', 'a code, link and QR for Bobo with his apps');
    assertOrThrow(bc.expiresMs > Date.now() + 2.9 * 86400000 && bc.expiresMs < Date.now() + 3.1 * 86400000, 'lasts 3 days');
    assertEqualOrThrow((await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['bobo'], days: 30 } })).data.code, 'bad_days', 'at most 7 days');
    assertOrThrow(db.prepare("SELECT COUNT(*) n FROM staff_setup_codes WHERE code_hash LIKE '%' || ? || '%'").get(bc.code.replace('-', '')).n === 0, 'only the hash is kept');
    const lc = made.made.find((m: any) => m.userId === 'ly');

    console.log('\n─── the phone joins ───');
    const peek = (await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: bc.code } })).data;
    assertOrThrow(peek.name === 'bobo' && peek.apps.join() === 'Purchasing', 'the phone says Hi Bobo and his apps');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: bc.code, pin: '3691' } })).data.code, 'wrong_pin', "Bobo's code with Alex's PIN does not work");
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: bc.code, pin: '1111' } })).data.code, 'wrong_pin', "nor with Ly's PIN");
    const joined = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: bc.code, pin: '2468', label: 'Bobo iPhone' } })).data;
    assertOrThrow(joined.name === 'bobo' && joined.tokens.purchasing && joined.tokens.payables && joined.apps.join() === 'purchasing', 'joined with his own PIN; tokens for the phone apps');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: bc.code, pin: '2468' } })).data.code, 'bad_code', 'a code works once');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: joined.tokens } })).data.apps.join(), 'purchasing', 'My apps: only Purchasing (Payables is off)');

    console.log('\n─── the existing phone checks apply ───');
    const unlocked = (await api(baseUrl, '/api/purchasing-app/unlock', { method: 'POST', headers: dev(joined.tokens.purchasing), body: { pin: '2468' } })).data;
    assertOrThrow(typeof unlocked.access_token === 'string', 'Purchasing opens with his PIN');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/orders', { headers: bearer(unlocked.access_token) })).status, 200, 'he can use Purchasing');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(joined.tokens.payables), body: { pin: '2468' } })).status, 403, 'Payables is not open for him');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'bobo', app: 'payables', on: true } });
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: joined.tokens } })).data.apps.join(), 'purchasing,payables', 'switching Payables on later needs no new code');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'bobo', app: 'purchasing', on: false } });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/orders', { headers: bearer(unlocked.access_token) })).status, 403, 'switching Purchasing off stops his open session at once');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: joined.tokens } })).data.apps.join(), 'payables', 'and it leaves My apps');
    page = (await api(baseUrl, P, { headers: O })).data;
    const bobo = page.staff.find((s: any) => s.id === 'bobo');
    assertOrThrow(bobo.phones.length === 1 && bobo.phones[0].label === 'Bobo iPhone' && bobo.phones[0].apps.length === 3 && !bobo.code && bobo.lastJoinedAt, 'the page shows one phone (in its three apps) and no open code');

    console.log('\n─── Events app (the event coordinator, a server) ───');
    page = (await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'events', on: true } })).data;
    assertOrThrow(page.staff.find((s: any) => s.id === 'mong').apps.find((a: any) => a.key === 'events').on, 'Events on for Mong');
    assertEqualOrThrow(db.prepare("SELECT effect FROM user_permission_overrides WHERE user_id='mong' AND permission_id='events.manage'").get().effect, 'allow', 'written as her till permission (events · manage)');
    const mc = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['mong'], days: 1 } })).data.made[0];
    assertOrThrow(mc && mc.apps.join() === 'Events', 'a setup code for Mong with Events');
    const mj = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: mc.code, pin: '5791', label: 'Mong iPad' } })).data;
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: mj.tokens } })).data.apps.join(), 'events', 'My apps on her iPad: Events only');
    const mu = (await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(mj.tokens.payables), body: { pin: '5791' } })).data;
    assertOrThrow(typeof mu.access_token === 'string', 'Events opens with her PIN');
    assertEqualOrThrow((await api(baseUrl, '/api/office/events/week', { headers: bearer(mu.access_token) })).status, 200, 'she can open the events week');
    assertEqualOrThrow((await api(baseUrl, '/api/office/day', { headers: bearer(mu.access_token) })).status, 403, 'but not the rest of Office (Sales check)');
    assertEqualOrThrow((await api(baseUrl, '/api/payees', { headers: bearer(mu.access_token) })).status, 403, 'nor Payables');
    assertEqualOrThrow((await api(baseUrl, '/api/talent-pay', { headers: bearer(mu.access_token) })).status, 403, 'nor Talent pay (paying needs events · pay)');
    assertEqualOrThrow((await api(baseUrl, '/api/office/events/week', { headers: M })).status, 403, 'a manager without events · manage cannot open Events');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'events', on: false } });
    assertEqualOrThrow((await api(baseUrl, '/api/office/events/week', { headers: bearer(mu.access_token) })).status, 403, 'switching Events off stops her open session at once');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: mj.tokens } })).data.apps.length, 0, 'and it leaves My apps');

    console.log('\n─── the owner on her own phone: the apps, never the Office ───');
    db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(require('bcryptjs').hashSync('8642', 4), ownerId);
    const oc = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: [ownerId], days: 1 } })).data.made[0];
    assertOrThrow(oc && oc.apps.includes('Events') && oc.apps.includes('Purchasing'), 'the owner is on Staff access, with all her apps');
    const oj = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: oc.code, pin: '8642', label: 'Owner phone' } })).data;
    const ou = (await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(oj.tokens.payables), body: { pin: '8642' } })).data;
    assertOrThrow(typeof ou.access_token === 'string', 'her phone opens the apps with her PIN');
    assertEqualOrThrow((await api(baseUrl, '/api/office/events/week', { headers: bearer(ou.access_token) })).status, 200, 'Events on her phone');
    assertEqualOrThrow((await api(baseUrl, '/api/talent-pay', { headers: bearer(ou.access_token) })).status, 200, 'Talent pay on her phone');
    assertEqualOrThrow((await api(baseUrl, '/api/office/day', { headers: bearer(ou.access_token) })).status, 403, 'but the phone never opens the rest of Office');

    console.log('\n─── POS on phone joins with the same code (no card to scan) ───');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'phone', on: true } });
    assertEqualOrThrow(db.prepare("SELECT effect FROM user_permission_overrides WHERE user_id='mong' AND permission_id='pos.phone'").get().effect, 'allow', 'POS on phone switch = pos.phone');
    const pc = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['mong'], days: 1 } })).data.made[0];
    const pj = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: pc.code, pin: '5791', label: 'Mong phone' } })).data;
    const { getCard } = require('../main/services/phone-access');
    assertOrThrow(pj.tokens.phone === getCard().secret && pj.apps.includes('phone'), 'her code gives the phone the shop card (no card to scan)');
    assertOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: pj.tokens } })).data.apps.includes('phone'), 'My apps shows POS on phone');
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'phone', on: false } });
    await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'deposit', on: true } });
    const pc2 = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['mong'], days: 1 } })).data.made[0];
    const pj2 = (await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: pc2.code, pin: '5791' } })).data;
    assertOrThrow(!pj2.tokens.phone, 'switched off: no shop card on her phone');

    console.log('\n─── Deposit app joins with the same code (no second code) ───');
    page = (await api(baseUrl, `${P}/app`, { method: 'POST', headers: O, body: { userId: 'mong', app: 'deposit', on: true } })).data;
    assertEqualOrThrow(db.prepare("SELECT effect FROM user_permission_overrides WHERE user_id='mong' AND permission_id='cash.bank-deposits'").get().effect, 'allow', 'Deposit switch = bank deposits permission');
    assertEqualOrThrow(typeof mj.tokens.deposit, 'string', 'her setup code also joined the Deposit app');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: mj.tokens } })).data.apps.join(), 'deposit', 'switched on later: Deposit opens, no new code');
    assertEqualOrThrow((await api(baseUrl, '/api/deposit-app/unlock', { method: 'POST', headers: dev(mj.tokens.deposit), body: { pin: '2468' } })).status, 401, "Deposit refuses someone else's PIN");
    const du = await api(baseUrl, '/api/deposit-app/unlock', { method: 'POST', headers: dev(mj.tokens.deposit), body: { pin: '5791' } });
    assertOrThrow(du.status === 200 && du.data.name === 'mong', 'Deposit opens with her own PIN');
    page = (await api(baseUrl, P, { headers: O })).data;
    assertOrThrow(page.staff.find((s: any) => s.id === 'mong').phones[0].apps.includes('Deposit'), 'Staff access lists the phone in Deposit too');
    await api(baseUrl, `${P}/remove-phones`, { method: 'POST', headers: O, body: { userId: 'mong' } });
    assertEqualOrThrow((await api(baseUrl, '/api/deposit-app/unlock', { method: 'POST', headers: dev(mj.tokens.deposit), body: { pin: '5791' } })).status, 401, 'Remove phone removes it from Deposit too');

    console.log('\n─── wrong PINs, new code, remove ───');
    for (let i = 0; i < 4; i += 1) await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: lc.code, pin: '0000' } });
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: lc.code, pin: '0000' } })).data.code, 'code_cancelled', '5 wrong PINs cancel the code');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/redeem', { method: 'POST', body: { code: lc.code, pin: '1111' } })).data.code, 'bad_code', 'even the right PIN no longer works');
    const again = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['ly'], days: 1 } })).data.made[0];
    const again2 = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['ly'], days: 1 } })).data.made[0];
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: again.code } })).data.code, 'bad_code', 'a new code cancels the old one');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: again2.code } })).data.name, 'ly', 'the newest works');
    await api(baseUrl, `${P}/remove-phones`, { method: 'POST', headers: O, body: { userId: 'bobo' } });
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/my-apps', { method: 'POST', body: { tokens: joined.tokens } })).data.apps.length, 0, 'Remove phone: no apps open on it');
    assertEqualOrThrow((await api(baseUrl, '/api/payables-app/unlock', { method: 'POST', headers: dev(joined.tokens.payables), body: { pin: '2468' } })).status, 401, 'and the apps say it is not approved');
    db.prepare("UPDATE staff_setup_codes SET expires_ms = ? WHERE used_at IS NULL AND cancelled_at IS NULL").run(Date.now() - 1);
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: again2.code } })).data.code, 'bad_code', 'an expired code does not work');
    console.log('\n─── hide a shared login ───');
    const sh = (await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['ly'], days: 1 } })).data.made[0];
    page = (await api(baseUrl, `${P}/hide`, { method: 'POST', headers: O, body: { userId: 'ly', hide: true } })).data;
    assertOrThrow(!page.staff.some((s: any) => s.id === 'ly') && page.hidden.some((h: any) => h.id === 'ly'), 'hidden: off the cards, on the hidden list');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-join/peek', { method: 'POST', body: { code: sh.code } })).data.code, 'bad_code', 'hiding cancels its setup code');
    assertEqualOrThrow((await api(baseUrl, `${P}/codes`, { method: 'POST', headers: O, body: { userIds: ['ly'], days: 1 } })).data.skipped[0].reason, 'Hidden (shared login)', 'no new codes while hidden');
    assertOrThrow(!!db.prepare("SELECT pin_hash FROM users WHERE id = 'ly'").get()?.pin_hash, 'the login itself is untouched (PIN kept)');
    page = (await api(baseUrl, `${P}/hide`, { method: 'POST', headers: O, body: { userId: 'ly', hide: false } })).data;
    assertOrThrow(page.staff.some((s: any) => s.id === 'ly') && page.hidden.length === 0, 'Show again brings it back');
    console.log('\n✅ Staff access checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
