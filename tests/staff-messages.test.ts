/**
 * BackStreet Riverside Office → Messages: the owner writes to chosen staff; it opens on the till
 * when that person types their PIN; "Got it" is recorded; daily reminders show once a day.
 * Run: node tests/run-electron-node-test.cjs tests/staff-messages.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-staff-messages-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { initTestDb, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { requireAuth } = require('../main/server');
const { getJWTSecret } = require('../main/routes/auth');
const { needsOfficePin } = require('../main/services/office-pin');
const { createRegisterSession } = require('../main/services/register-session');
const { officeMessageRoutes, staffMessageRoutes } = require('../main/routes/staff-messages');
const msgs = require('../main/services/staff-messages');

function seedPerson(db: any, id: string, role: string, pin: string | null, email: string | null = null): Record<string, string> {
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, pin_hash, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?, ?)`)
    .run(id, id, email ?? `${id}@test.local`, role, pin ? bcrypt.hashSync(pin, 4) : null, now(), now());
  createRegisterSession(`pin-${id}`, id);
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role, registerSession: true, jti: `pin-${id}` }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Staff messages');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  createRegisterSession('owner-pin-session', ownerId);
  const O = { Authorization: `Bearer ${jwt.sign({ userId: ownerId, email: 'owner@test.local', role: 'owner', registerSession: true, jti: 'owner-pin-session' }, getJWTSecret(), { expiresIn: '1h' })}` };
  const LY = seedPerson(db, 'ly', 'manager', '1111');
  const ALEX = seedPerson(db, 'alex', 'cashier', '3691');
  const BOBO = seedPerson(db, 'bobo', 'server', '2468');
  seedPerson(db, 'nopin', 'server', null);
  seedPerson(db, 'register-ipad', 'server', null, 'register-ipad@device.local');

  const app = express();
  app.use(express.json());
  app.use(requireAuth);
  app.use('/api/office/messages', officeMessageRoutes);
  app.use('/api/staff-messages', staffMessageRoutes);
  const { baseUrl, server } = await startServer(app);
  const P = '/api/office/messages';
  try {
    console.log('\n─── the owner page ───');
    assertOrThrow(needsOfficePin('/api/office/messages'), 'behind the Office PIN');
    assertEqualOrThrow((await api(baseUrl, P, { headers: LY })).status, 403, 'a manager cannot open it (owner only)');
    let page = (await api(baseUrl, P, { headers: O })).data;
    const names = page.people.map((p: any) => p.id).sort().join();
    assertEqualOrThrow(names, 'alex,bobo,ly', 'people: staff with a till PIN; not the owner, not a device, not without PIN');

    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: O, body: { text: '  ', userIds: ['ly'] } })).status, 400, 'empty text refused');
    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'Hi', userIds: [] } })).status, 400, 'nobody chosen refused');
    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'Hi', userIds: ['nopin'] } })).status, 400, 'someone without a PIN refused');
    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'x'.repeat(501), userIds: ['ly'] } })).status, 400, 'too long refused');
    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'Hi', userIds: ['ly'], dailyUntil: '2020-01-01' } })).status, 400, 'a past date refused');

    page = (await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'Please mark owner food as Free.', userIds: ['ly', 'alex'] } })).data;
    const m1 = page.messages[0];
    assertOrThrow(m1.text === 'Please mark owner food as Free.' && m1.people.length === 2 && m1.people.every((p: any) => !p.readAt), 'sent to Ly and Alex, not read yet');

    console.log('\n─── on the till at the PIN ───');
    let mine = (await api(baseUrl, '/api/staff-messages/mine', { headers: LY })).data.messages;
    assertOrThrow(mine.length === 1 && mine[0].text === m1.text && mine[0].daily === false, 'Ly sees it after her PIN');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-messages/mine', { headers: BOBO })).data.messages.length, 0, 'Bobo (not chosen) sees nothing');
    assertEqualOrThrow((await api(baseUrl, `/api/staff-messages/${m1.id}/read`, { method: 'POST', headers: BOBO })).status, 404, 'Bobo cannot mark it read');
    assertEqualOrThrow((await api(baseUrl, `/api/staff-messages/${m1.id}/read`, { method: 'POST', headers: LY })).status, 200, 'Ly taps Got it');
    assertEqualOrThrow((await api(baseUrl, '/api/staff-messages/mine', { headers: LY })).data.messages.length, 0, 'it does not show again');
    page = (await api(baseUrl, P, { headers: O })).data;
    const lyRow = page.messages[0].people.find((p: any) => p.id === 'ly');
    const alexRow = page.messages[0].people.find((p: any) => p.id === 'alex');
    assertOrThrow(!!lyRow.readAt && !alexRow.readAt, 'the owner sees: Ly read, Alex not yet');

    console.log('\n─── daily reminder ───');
    const today = msgs.cambodiaDay();
    const later = msgs.cambodiaDay(Date.now() + 3 * 86400_000);
    page = (await api(baseUrl, P, { method: 'POST', headers: O, body: { text: 'Count the drawer with a second person.', userIds: ['bobo'], dailyUntil: later } })).data;
    const m2 = page.messages[0];
    assertEqualOrThrow(msgs.myMessages('bobo', today).length, 1, 'shows today');
    msgs.markRead('bobo', m2.id, today);
    assertEqualOrThrow(msgs.myMessages('bobo', today).length, 0, 'once a day: not again today');
    const tomorrow = msgs.cambodiaDay(Date.now() + 86400_000);
    assertEqualOrThrow(msgs.myMessages('bobo', tomorrow).length, 1, 'again tomorrow');
    const after = msgs.cambodiaDay(Date.now() + 4 * 86400_000);
    assertEqualOrThrow(msgs.myMessages('bobo', after).length, 0, 'not after the last day');
    const firstRead = (await api(baseUrl, P, { headers: O })).data.messages[0].people[0].readAt;
    msgs.markRead('bobo', m2.id, tomorrow);
    assertEqualOrThrow((await api(baseUrl, P, { headers: O })).data.messages[0].people[0].readAt, firstRead, 'the first read time is kept');

    console.log('\n─── shared logins hidden in Staff access ───');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('staff_access_hidden', '[\"bobo\"]')").run();
    assertOrThrow(!(await api(baseUrl, P, { headers: O })).data.people.some((p: any) => p.id === 'bobo'), 'a hidden (shared) login is not on the list');
    db.prepare("DELETE FROM settings WHERE key = 'staff_access_hidden'").run();

    console.log('\n─── stop a message ───');
    await api(baseUrl, `${P}/${m1.id}/cancel`, { method: 'POST', headers: O });
    assertEqualOrThrow((await api(baseUrl, '/api/staff-messages/mine', { headers: ALEX })).data.messages.length, 0, 'stopped: Alex (unread) no longer sees it');
    assertEqualOrThrow((await api(baseUrl, `${P}/${m1.id}/cancel`, { method: 'POST', headers: O })).status, 404, 'stopping twice: not found');
    assertEqualOrThrow((await api(baseUrl, P, { method: 'POST', headers: LY, body: { text: 'x', userIds: ['alex'] } })).status, 403, 'only the owner can send');

    console.log('\n✅ Staff messages checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
