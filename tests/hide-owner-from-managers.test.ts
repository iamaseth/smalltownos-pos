/**
 * Managers never see the owners: not in the staff list, not one by one, not on the staff board,
 * and the support form never fills in an owner's email for a manager. Owners still see everyone.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-hide-owner-'));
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
const { staffRoutes } = require('../main/routes/staff');
const { staffBoardRoutes } = require('../main/routes/staff-board');
const { supportTicketRoutes } = require('../main/routes/support-ticket');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/staff', staffRoutes);
app.use('/api/staff-board', staffBoardRoutes);
app.use('/api/support-ticket', supportTicketRoutes);
const token = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;

async function main() {
  initDatabase();
  const db = getDatabase();
  const add = (id: string, name: string, role: string, email: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, name, email, role);
  add('u-thida', 'thida/main', 'owner', 'thida-private@owner.test'); add('u-seth', 'Seth', 'owner', 'seth-private@owner.test');
  add('u-bobo', 'bobo', 'manager', 'bobo@staff.test'); add('u-ly', 'ly', 'cashier', 'ly@staff.test');
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  const owner = token('u-thida', 'owner'); const mgr = token('u-bobo', 'manager');

  console.log('\nStaff list');
  const o = await request(app).get('/api/staff').set('Authorization', owner);
  assert(o.status === 200 && o.body.staff.some((s: any) => s.id === 'u-seth') && o.body.staff.some((s: any) => s.email === 'thida-private@owner.test'), 'an owner sees the owners and their emails');
  const m = await request(app).get('/api/staff').set('Authorization', mgr);
  assert(m.status === 200 && m.body.staff.length > 0, 'a manager still sees the staff');
  assert(!m.body.staff.some((s: any) => s.role === 'owner'), 'a manager sees no owner');
  assert(!JSON.stringify(m.body).includes('private@owner.test'), 'no owner email anywhere for a manager');
  assert(m.body.staff.some((s: any) => s.id === 'u-ly'), 'a manager still sees the cashier');
  const mr = await request(app).get('/api/staff?role=owner').set('Authorization', mgr);
  assert(mr.status === 200 && mr.body.staff.length === 0, 'asking for owners by role gives a manager nothing');

  console.log('\nOne by one');
  assert((await request(app).get('/api/staff/u-seth').set('Authorization', mgr)).status === 404, 'a manager cannot open an owner');
  assert((await request(app).get('/api/staff/u-seth').set('Authorization', owner)).status === 200, 'an owner can');
  assert((await request(app).get('/api/staff/u-ly').set('Authorization', mgr)).status === 200, 'a manager can open the cashier');

  console.log('\nStaff board');
  const bo = await request(app).get('/api/staff-board').set('Authorization', owner);
  const bm = await request(app).get('/api/staff-board').set('Authorization', mgr);
  assert(bo.status === 200 && bo.body.rows.some((r: any) => r.role === 'owner'), 'an owner sees owners on the board');
  assert(bm.status === 200 && !bm.body.rows.some((r: any) => r.role === 'owner') && bm.body.rows.some((r: any) => r.id === 'u-ly'), 'a manager sees the staff but no owner on the board');

  console.log('\nSupport form');
  const sp = await request(app).get('/api/support-ticket/profile').set('Authorization', mgr);
  assert(sp.status === 403 || !JSON.stringify(sp.body).includes('private@owner.test'), `a manager never gets an owner email in the support form (${sp.status})`);

  console.log(`\n${passed} passed, ${failed} failed`);
  fs.rmSync(testDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
