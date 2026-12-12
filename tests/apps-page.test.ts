/**
 * BackStreet Settings → Apps and devices: install QR codes by role, and the Register iPad QR.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-apps-page-'));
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
const { requireAuth } = require('../main/server');
const { appsRoutes } = require('../main/routes/apps');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.use(express.json());
app.use(requireAuth);
app.use('/api/apps', appsRoutes);
const token = (role: string) => `Bearer ${jwt.sign({ userId: `u-${role}`, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;

async function main() {
  initDatabase();
  const db = getDatabase();
  for (const role of ['owner', 'manager', 'cashier']) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`)
      .run(`u-${role}`, role, `${role}@apps.test`, role);
  }
  console.log('\nInstall QR codes');
  const o = await request(app).get('/api/apps/install').set('Authorization', token('owner')).set('Host', 'pos.test');
  const keys = (o.body.apps || []).map((a: any) => a.key).join(',');
  assert(o.status === 200 && keys === 'riverside,pos,phone,kitchen,purchasing,payables,deposit,office', `the owner sees the BackStreet Riverside folder first, then all six apps (got ${keys})`);
  assert(o.body.apps.every((a: any) => a.qr.startsWith('data:image/png;base64,') && a.url.startsWith('http://pos.test/')), 'each has a QR of its address on this server');
  const m = await request(app).get('/api/apps/install').set('Authorization', token('manager'));
  assert(m.status === 200 && !m.body.apps.some((a: any) => a.key === 'deposit' || a.key === 'office') && m.body.apps.length === 6, 'a manager sees the folder and the staff apps (Payables included), not Deposit or Office');
  const c = await request(app).get('/api/apps/install').set('Authorization', token('cashier'));
  assert(c.status === 403, `a cashier is refused (got ${c.status})`);

  console.log('\nRegister iPad QR');
  const good = await request(app).post('/api/apps/ipad-qr').set('Authorization', token('manager')).set('Host', 'pos.test').send({ link: 'http://pos.test/mini.html#t=abc123' });
  assert(good.status === 200 && good.body.qr.startsWith('data:image/png'), 'the iPad link becomes a QR');
  const other = await request(app).post('/api/apps/ipad-qr').set('Authorization', token('manager')).set('Host', 'pos.test').send({ link: 'https://evil.example/mini.html#t=abc' });
  assert(other.status === 400, 'any other link is refused');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
