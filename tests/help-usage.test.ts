/**
 * BackStreet Riverside — Help use (where staff get stuck).
 * Anyone logged in records their own help use; unknown kinds, missing topics and empty searches are
 * refused; search words lose long numbers (a phone, a card) and are cut to 80 characters; the screen
 * is kept as a short path only. Office → Help use (owner only): searches with no answer grouped and
 * counted, mark as handled, topics read most and "ask a manager", screens and people.
 * Run: node tests/run-electron-node-test.cjs tests/help-usage.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-help-usage-'));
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
const { initDatabase, getDatabase } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { helpRoutes } = require('../main/routes/help');
const { cleanQuery, cleanScreen } = require('../main/services/help-usage');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

async function main() {
  initDatabase();
  const db = getDatabase();
  const addUser = (id: string, name: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, `${id}@hu.test`, role);
  addUser('u-owner', 'thida/main', 'owner'); addUser('u-ly', 'ly', 'manager'); addUser('u-mose', 'mose', 'cashier');

  const app = express(); app.use(express.json());
  app.use((req: any, _res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); } catch { /* not logged in */ } next(); });
  app.use('/api/help', helpRoutes);
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role }, getJWTSecret())}`;
  const owner = tok('u-owner', 'owner'); const ly = tok('u-ly', 'manager'); const mose = tok('u-mose', 'cashier');
  const ev = (auth: string | null, body: object) => { const r = request(app).post('/api/help/events').send(body); return auth ? r.set('Authorization', auth) : r; };

  console.log('Cleaning what is kept');
  assert(cleanQuery('call 012 345 678 please') === 'call # please', 'a phone number in the search becomes #');
  assert(cleanQuery('x'.repeat(200)).length === 80, 'search words cut to 80 characters');
  assert(cleanQuery('two\nlines') === 'two lines', 'one line only');
  assert(cleanScreen('/office?view=cashiers') === '/office' && cleanScreen('/pos/') === '/pos', 'screen kept as a short path');
  assert(cleanScreen('javascript:alert(1)') === '' && cleanScreen('/<b>') === '', 'anything odd as screen is dropped');

  console.log('Recording help use');
  assert((await ev(null, { kind: 'open', screen: '/pos' })).status === 401, 'not logged in: nothing saved (401)');
  assert((await ev(mose, { kind: 'delete_everything', screen: '/pos' })).status === 400, 'unknown kind refused');
  assert((await ev(mose, { kind: 'topic', screen: '/pos' })).status === 400, 'a topic read without the topic is refused');
  assert((await ev(mose, { kind: 'no_result', screen: '/pos', query: ' ' })).status === 400, 'an empty search is refused');
  for (const b of [
    { kind: 'open', screen: '/pos' }, { kind: 'open', screen: '/pos' }, { kind: 'open', screen: '/cash' },
    { kind: 'topic', screen: '/pos', topic: 22 }, { kind: 'topic', screen: '/pos', topic: 22 },
    { kind: 'ask_manager', screen: '/pos', topic: 29 },
    { kind: 'take_me', screen: '/pos', topic: 22 },
    { kind: 'no_result', screen: '/pos', query: 'Add menu item' },
    { kind: 'search', screen: '/pos', query: 'close shift' },
  ]) assert((await ev(mose, b)).status === 200, `cashier saves ${b.kind}`);
  assert((await ev(ly, { kind: 'no_result', screen: '/products', query: 'add MENU item' })).status === 200, 'manager saves a search with no answer');
  assert((await ev(ly, { kind: 'no_result', screen: '/tables', query: 'move table layout' })).status === 200, 'another search with no answer');
  const row = db.prepare(`SELECT user_name, screen FROM help_events WHERE kind = 'take_me'`).get() as { user_name: string; screen: string };
  assert(row.user_name === 'mose' && row.screen === '/pos', 'who and which screen are saved from the login, not from what the phone says');

  console.log('Office → Help use');
  assert((await request(app).get('/api/help/report').set('Authorization', mose)).status === 403, 'a cashier cannot see the report');
  assert((await request(app).get('/api/help/report').set('Authorization', ly)).status === 403, 'a manager without Office cannot see it');
  const r = (await request(app).get('/api/help/report?days=30').set('Authorization', owner)).body;
  assert(r.totals.opens === 3 && r.totals.topics === 2 && r.totals.askManager === 1 && r.totals.noAnswer === 3, `totals counted (got ${JSON.stringify(r.totals)})`);
  const menu = r.noAnswer.find((q: any) => q.query === 'add menu item');
  assert(menu && menu.count === 2 && menu.people.includes('mose') && menu.people.includes('ly'), 'the same search in other capitals counts as one, with both people');
  assert(r.noAnswer[0].query === 'add menu item', 'most-asked search first');
  const t22 = r.stuck.find((s: any) => s.topic === 22); const t29 = r.stuck.find((s: any) => s.topic === 29);
  assert(t22?.reads === 2 && t29?.askManager === 1, 'topics read and "ask a manager" counted');
  assert(r.screens[0].screen === '/pos' && r.screens[0].opens === 2, 'screens where Help was opened most');
  assert(r.people.find((p: any) => p.name === 'mose')?.opens === 3, 'people: how often each opened Help');

  console.log('Mark as handled');
  assert((await request(app).post('/api/help/handled').set('Authorization', ly).send({ query: 'add menu item' })).status === 403, 'only the owner marks a search handled');
  const h = await request(app).post('/api/help/handled').set('Authorization', owner).send({ query: 'Add Menu Item' });
  assert(h.status === 200 && h.body.handled === 2, 'handled: both times it was asked');
  assert((await request(app).post('/api/help/handled').set('Authorization', owner).send({ query: 'add menu item' })).status === 404, 'handled twice: 404');
  const r2 = (await request(app).get('/api/help/report').set('Authorization', owner)).body;
  assert(!r2.noAnswer.some((q: any) => q.query === 'add menu item') && r2.handled[0].query === 'add menu item' && r2.handled[0].handledBy === 'thida/main', 'it moves to Handled, with who');
  assert(r2.noAnswer.some((q: any) => q.query === 'move table layout'), 'other searches stay on the list');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
