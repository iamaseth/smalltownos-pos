/**
 * Sign-in log: every email sign-in (right or wrong) is saved with the time, address and browser, never the
 * password. The owner sees it in the Office with wrong register PINs and anything from an unusual address.
 * Managers cannot open it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-sign-in-log-'));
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
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { getJWTSecret, authRoutes } = require('../main/routes/auth');
const { officeRoutes } = require('../main/routes/office');
const { deviceText } = require('../main/services/sign-in-log');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const app = express(); // nosemgrep
app.set('trust proxy', 1);
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/office', (req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).json({ error: 'auth' }); }
}, officeRoutes);
const token = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

async function main() {
  initDatabase();
  const db = getDatabase();
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh' });
  const hash = bcrypt.hashSync('Right-pass-123', 4);
  const add = (id: string, name: string, role: string, email: string, active = 1) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`).run(id, name, email, hash, role, active);
  add('u-owner', 'thida/main', 'owner', 'owner@shop.test'); add('u-open', 'thida/open', 'manager', 'open@shop.test');
  add('u-gone', 'old manager', 'manager', 'gone@shop.test', 0);

  console.log('\nEmail sign-ins are saved');
  const login = (email: string, password: string, ip: string) => request(app).post('/api/auth/login').set('X-Forwarded-For', ip).set('User-Agent', MAC).send({ email, password });
  assert((await login('open@shop.test', 'Right-pass-123', '152.233.15.120')).status === 200, 'the register login signs in');
  assert((await login('open@shop.test', 'wrong-one', '84.17.44.227')).status === 401, 'a wrong password is refused');
  assert((await login('nobody@shop.test', 'x', '84.17.44.227')).status === 401, 'an unknown email is refused');
  assert((await login('gone@shop.test', 'Right-pass-123', '152.233.15.120')).status === 401, 'a turned-off account is refused');
  const saved = db.prepare('SELECT * FROM sign_in_events ORDER BY id').all() as any[];
  assert(saved.length === 4, `4 tries saved (${saved.length})`);
  assert(saved[0].ok === 1 && saved[0].user_id === 'u-open' && saved[0].source_ip === '152.233.15.120' && /Macintosh/.test(saved[0].user_agent), 'the sign-in has the person, the address and the browser');
  assert(saved[1].ok === 0 && saved[1].reason === 'wrong_password' && saved[1].user_id === 'u-open', 'wrong password: who it was for');
  assert(saved[2].reason === 'unknown_email' && saved[2].email_tried === 'nobody@shop.test', 'unknown email: the email tried');
  assert(saved[3].reason === 'inactive' && saved[3].user_id === 'u-gone', 'turned-off account: recognised');
  assert(!JSON.stringify(saved).includes('Right-pass-123') && !JSON.stringify(saved).includes('wrong-one'), 'no password is ever saved');

  console.log('\nThe register record joins in');
  const ev = db.prepare(`INSERT INTO register_access_events (event_type, actor_user_id, operator_user_id, session_id, source_ip, created_at) VALUES (?, 'u-open', ?, 's', ?, datetime('now', ?))`);
  for (const d of ['-1 days', '-2 days', '-3 days']) ev.run('unlock', 'u-owner', '152.233.68.98', d);
  ev.run('unlock', 'u-owner', '169.150.224.130', '-1 hours');
  ev.run('pin_failed', null, '152.233.33.163', '-2 hours');
  db.prepare(`INSERT INTO register_access_events (event_type, actor_user_id, operator_user_id, session_id, source_ip, created_at, user_agent) VALUES ('unlock', 'u-open', 'u-owner', 's2', '89.222.103.194', datetime('now', '-30 minutes'), ?)`).run(MAC);

  const mgr = await request(app).get('/api/office/signins').set('Authorization', token('u-open', 'manager'));
  assert(mgr.status === 403, `a manager cannot open the sign-ins (${mgr.status})`);
  const r = await request(app).get('/api/office/signins?days=30').set('Authorization', token('u-owner', 'owner'));
  assert(r.status === 200, 'the owner opens the sign-ins');
  const rows = r.body.rows as any[];
  const vpn = rows.find((x) => x.address === '169.150.224.130');
  assert(vpn && vpn.usual === false && vpn.kind === 'register', 'a register unlock from a VPN address shows, marked not usual');
  assert(!rows.some((x) => x.kind === 'register' && x.address === '152.233.68.98'), 'normal register unlocks from the restaurant are not listed');
  assert(rows.some((x) => x.kind === 'register' && !x.ok && x.result === 'Wrong PIN'), 'a wrong register PIN shows');
  const ok = rows.find((x) => x.kind === 'email' && x.ok);
  assert(ok && ok.usual === true && ok.who === 'thida/open' && ok.device === 'Chrome on Mac', 'the sign-in from the restaurant: usual, who, "Chrome on Mac"');
  assert(rows.filter((x) => x.kind === 'email' && x.address === '84.17.44.227').every((x) => !x.usual), 'the failed tries from the VPN are marked not usual');
  assert(rows.find((x) => x.address === '89.222.103.194')?.device === 'Chrome on Mac', 'a register unlock shows its device (from now on)');
  assert(r.body.totals.signIns === 1 && r.body.totals.failed === 4 && r.body.totals.unusual === 4, `totals: 1 sign-in, 4 refused, 4 unusual (${JSON.stringify(r.body.totals)})`);

  console.log('\nDevice names');
  assert(deviceText('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1') === 'Safari on iPhone', 'Safari on iPhone');
  assert(deviceText('Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/158.0 Mobile Safari/537.36') === 'Chrome on Android', 'Chrome on Android');
  assert(deviceText('curl/8.0') === 'a script on unknown', 'a script');

  console.log(`\n${failed ? '❌' : '✅'} Sign-in log: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
