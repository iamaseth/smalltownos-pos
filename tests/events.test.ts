/**
 * BackStreet Riverside Office → Events (v1, owner only): event types, talent, a week with Day and
 * Night rows, drag to move (the row is kept), cancel / restore / delete, copy last week, and the
 * planned-fee numbers. Nothing here pays or books anything. Goes through the real login gate.
 * Run: node tests/run-electron-node-test.cjs tests/events.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-events-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const jwt = require('jsonwebtoken');
const { initTestDb, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { requireAuth } = require('../main/server');
const { eventsRoutes } = require('../main/routes/events');
const { getJWTSecret } = require('../main/routes/auth');
const { needsOfficePin } = require('../main/services/office-pin');
const { createRegisterSession } = require('../main/services/register-session');

async function main(): Promise<void> {
  console.log('Events');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  createRegisterSession('owner-pin-session', ownerId);
  const O = { Authorization: `Bearer ${jwt.sign({ userId: ownerId, email: 'owner@test.local', role: 'owner', registerSession: true, jti: 'owner-pin-session' }, getJWTSecret(), { expiresIn: '1h' })}` };
  db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES ('ly', 'ly', 'ly@test.local', 'x', 'manager', 1, ?, ?)`).run(now(), now());
  const M = { Authorization: `Bearer ${jwt.sign({ userId: 'ly', email: 'ly@test.local', role: 'manager' }, getJWTSecret(), { expiresIn: '1h' })}` };

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(requireAuth);
  app.use('/api/office/events', eventsRoutes);
  const { baseUrl, server } = await startServer(app);
  const P = '/api/office/events';
  const WEEK = '2026-12-14'; // a Monday
  const post = (p: string, body: Record<string, unknown>) => api(baseUrl, `${P}${p}`, { method: 'POST', headers: O, body: { week: WEEK, ...body } });
  try {
    console.log('\n─── gates ───');
    assertOrThrow(needsOfficePin('/api/office/events/week') && needsOfficePin('/api/office/events/event'), 'Events is behind the Office PIN');
    assertEqualOrThrow((await api(baseUrl, `${P}/week?start=${WEEK}`, { headers: M })).status, 403, 'a manager cannot open Events (owner only)');

    console.log('\n─── starts empty ───');
    let page = (await api(baseUrl, `${P}/week?start=2026-12-17`, { headers: O })).data;
    assertEqualOrThrow(page.start, WEEK, 'any day of the week opens that week (Monday first)');
    assertEqualOrThrow(page.days.length, 7, 'seven days');
    assertOrThrow(page.types.length === 0 && page.talent.length === 0 && page.events.length === 0, 'no invented types, talent or events');
    assertOrThrow(page.suggested.includes('Tai chi') && page.suggested.includes('AI builders night'), 'suggested types are only offered');

    console.log('\n─── types and talent ───');
    page = (await post('/types/suggested', { names: ['Tai chi', 'Open mic'] })).data.page;
    assertEqualOrThrow(page.types.length, 2, 'only the chosen suggestions are added');
    assertOrThrow(!page.suggested.includes('Tai chi'), 'added ones are no longer suggested');
    const taichi = page.types.find((t: any) => t.name === 'Tai chi');
    const openmic = page.types.find((t: any) => t.name === 'Open mic');
    assertOrThrow(taichi.row === 'day' && openmic.row === 'night', 'the usual time sets the row (night from 17:00)');
    assertEqualOrThrow((await post('/type', { name: 'tai chi', colour: 'green', start: '07:00' })).data.code, 'duplicate', 'no two types with the same name');
    assertEqualOrThrow((await post('/type', { name: 'Odd', colour: 'black', start: '07:00' })).status, 400, 'colours come from the list only');
    page = (await post('/talent', { name: 'Mr Sok', kind: 'Tai chi teacher', colour: 'green', usualFeeCents: 1000, feeNote: 'per class' })).data.page;
    page = (await post('/talent', { name: 'Vibol', kind: 'Open mic host', colour: 'purple', usualFeeCents: 2000 })).data.page;
    const sok = page.talent.find((t: any) => t.name === 'Mr Sok');
    const vibol = page.talent.find((t: any) => t.name === 'Vibol');
    assertEqualOrThrow(sok.usualFeeCents, 1000, 'usual fee kept in cents');

    console.log('\n─── events ───');
    let r = await post('/event', { typeId: taichi.id, date: '2026-12-15', lineup: [{ talentId: sok.id, feeCents: 1000 }] });
    assertEqualOrThrow(r.status, 200, 'add an event from its type (usual time)');
    const ev1 = r.data.page.events[0];
    assertOrThrow(ev1.start === '06:30' && ev1.row === 'day' && ev1.feeCents === 1000, 'it takes the usual time, sits in the Day row and shows its fee');
    r = await post('/event', { typeId: openmic.id, date: '2026-12-19', start: '20:00', lineup: [{ talentId: vibol.id, role: 'Host', feeCents: 2000 }] });
    const ev2 = r.data.page.events.find((e: any) => e.typeId === openmic.id);
    assertEqualOrThrow(ev2.row, 'night', '20:00 is the Night row');
    assertEqualOrThrow((await post('/event', { typeId: taichi.id, date: '2026-12-16', lineup: [{ talentId: 'nobody' }] })).status, 400, 'line-up only from the talent list');
    assertEqualOrThrow((await post('/event', { typeId: taichi.id, date: '2026-13-40' })).status, 400, 'a real date only');
    page = r.data.page;
    assertOrThrow(page.metrics.eventsThisWeek === 2 && page.metrics.feesThisWeekCents === 3000 && page.metrics.feesThisMonthCents === 3000, 'numbers: 2 events, $30 planned fees');

    console.log('\n─── move (row kept) ───');
    r = await post('/move', { id: ev1.id, date: '2026-12-17', row: 'day' });
    assertEqualOrThrow(r.data.page.events.find((e: any) => e.id === ev1.id).date, '2026-12-17', 'dragged to Wednesday, same time');
    r = await post('/move', { id: ev1.id, date: '2026-12-18', row: 'night' });
    assertEqualOrThrow(r.data.code, 'wrong_row', 'a day event cannot be dropped in the Night row');
    page = (await api(baseUrl, `${P}/week?start=${WEEK}`, { headers: O })).data;
    assertEqualOrThrow(page.events.find((e: any) => e.id === ev1.id).date, '2026-12-17', 'a refused move changes nothing');

    console.log('\n─── cancel, restore, delete ───');
    page = (await post('/cancel', { id: ev2.id, reason: 'Rain' })).data.page;
    const c = page.events.find((e: any) => e.id === ev2.id);
    assertOrThrow(c.status === 'cancelled' && c.cancelReason === 'Rain', 'cancel keeps it on the week, with the reason');
    assertOrThrow(page.metrics.eventsThisWeek === 1 && page.metrics.cancelledThisWeek === 1 && page.metrics.feesThisWeekCents === 1000, 'cancelled fees are not counted');
    page = (await post('/restore', { id: ev2.id })).data.page;
    assertEqualOrThrow(page.events.find((e: any) => e.id === ev2.id).status, 'planned', 'restore brings it back');

    console.log('\n─── turn off a type (archive) ───');
    page = (await post('/type', { id: taichi.id, name: 'Tai chi', colour: 'green', start: '06:30', active: false })).data.page;
    assertOrThrow(page.types[page.types.length - 1].id === taichi.id && page.types[page.types.length - 1].active === false, 'a turned-off type goes to the bottom');
    assertEqualOrThrow((await post('/event', { typeId: taichi.id, date: '2026-12-18' })).data.code, 'type_off', 'no new events from a turned-off type');
    assertOrThrow(page.events.some((e: any) => e.id === ev1.id), 'its events are kept');
    await post('/type', { id: taichi.id, name: 'Tai chi', colour: 'green', start: '06:30', active: true });

    console.log('\n─── copy last week ───');
    r = await api(baseUrl, `${P}/copy-last-week`, { method: 'POST', headers: O, body: { week: '2026-12-21' } });
    assertEqualOrThrow(r.data.result.copied, 2, 'both planned events copied to next week');
    const next = r.data.page.events;
    assertOrThrow(next.some((e: any) => e.date === '2026-12-24' && e.start === '06:30' && e.feeCents === 1000), 'same day of week, time and fee');
    r = await api(baseUrl, `${P}/copy-last-week`, { method: 'POST', headers: O, body: { week: '2026-12-21' } });
    assertOrThrow(r.data.result.copied === 0 && r.data.result.skipped === 2, 'copying twice adds nothing');

    console.log('\n─── delete and history ───');
    page = (await post('/delete', { id: ev2.id })).data.page;
    assertOrThrow(!page.events.some((e: any) => e.id === ev2.id), 'delete removes a mistake');
    assertEqualOrThrow(db.prepare('SELECT COUNT(*) n FROM event_lineup WHERE event_id = ?').get(ev2.id).n, 0, 'and its line-up');
    const hist = (await api(baseUrl, `${P}/talent/${sok.id}/history`, { headers: O })).data.events;
    assertEqualOrThrow(hist.length, 2, 'talent history lists their events');

    console.log('\n─── add a person from the event box, results by performer ───');
    const added = (await post('/talent', { name: 'Dara Band', colour: 'blue', active: true, kind: 'Live music' })).data;
    const dara = added.page.talent.find((x: any) => x.name === 'Dara Band');
    assertOrThrow(!!dara && added.result?.id === dara.id, 'a new person comes back with their id, so the event box can pick them straight away');
    const { promotionsReport } = require('../main/services/promotions-report');
    const rep = promotionsReport({ from: '2026-12-14', to: '2026-12-20' });
    const sokRow = rep.events.rows.find((e: any) => (e.talent || []).includes('Mr Sok'));
    assertOrThrow(!!sokRow, 'report rows name the performer or teacher');
    assertOrThrow(rep.events.byTalent.some((g: any) => g.name === 'Mr Sok' && g.count >= 1), 'report groups results by performer or teacher');

    console.log('\n✅ Events checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
