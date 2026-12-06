/**
 * BackStreet: restore the whole database from an uploaded backup file (Settings → Data).
 * Owner only, Master PIN and the word RESTORE; the file is checked first; a safety backup of the
 * current data is saved before anything changes; .db and .db.gz both work.
 *
 * Run: node tests/run-electron-node-test.cjs tests/restore-upload.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-restore-upload-'));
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
const Database = require('better-sqlite3');
const { initDatabase, getDatabase, createBackup, listBackups, getCurrentSchemaVersion, now } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { databaseToolsRoutes } = require('../main/routes/database-tools');
const { setMasterPin } = require('../main/services/master-pin');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

// Test-only server, bearer tokens and no cookies; rate-limited like the real one.
const app = express(); // nosemgrep
app.use(require('express-rate-limit')({ windowMs: 60_000, limit: 10_000, standardHeaders: true, legacyHeaders: false }));
app.use(express.json());
app.use((req: any, res: any, next: any) => {
  try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); }
  catch { res.status(401).json({ error: 'auth' }); }
});
app.use('/api/db-tools', databaseToolsRoutes);

function token(userId: string, role: string) { return jwt.sign({ userId, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' }); }
function orderCount(): number { return (getDatabase().prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c; }
function addOrder(n: number) {
  getDatabase().prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at)
    VALUES (?, 'takeaway', 'completed', 1, ?, ?)`).run(`ORD-TEST-${n}`, now(), now());
}
function restore(file: Buffer, opts: { as?: string; pin?: string; confirm?: string } = {}) {
  return request(app).post('/api/db-tools/restore-upload')
    .set('Authorization', `Bearer ${token(opts.as === 'manager' ? 'u-mgr' : 'u-owner', opts.as || 'owner')}`)
    .set('Content-Type', 'application/octet-stream')
    .set('x-master-pin', opts.pin ?? '1234')
    .set('x-restore-confirm', opts.confirm ?? 'RESTORE')
    .send(file);
}

async function main() {
  initDatabase();
  setMasterPin('1234');
  const db = getDatabase();
  for (const [id, role] of [['u-owner', 'owner'], ['u-mgr', 'manager']]) {
    db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`)
      .run(id, id, `${id}@t.local`, role, now(), now());
  }
  addOrder(1); addOrder(2); addOrder(3);
  const backupPath = path.join(testDir, 'flo-backup-test.db');
  await createBackup(backupPath);
  const backup = fs.readFileSync(backupPath);
  addOrder(4); addOrder(5);
  assert(orderCount() === 5, 'before: 5 orders (2 made after the backup)');

  console.log('\n─── who may restore ───');
  let r = await restore(backup, { as: 'manager' });
  assert(r.status === 403, `a manager cannot restore (${r.status})`);
  r = await restore(backup, { confirm: 'yes' });
  assert(r.status === 400 && /RESTORE/.test(r.body.error), 'the word RESTORE must be typed');
  r = await restore(backup, { pin: '9999' });
  assert(r.status === 401 || r.status === 403, `a wrong Master PIN is refused (${r.status})`);
  assert(orderCount() === 5, 'nothing changed after the refusals');

  console.log('\n─── the file is checked first ───');
  r = await request(app).post('/api/db-tools/restore-upload').set('Authorization', `Bearer ${token('u-owner', 'owner')}`)
    .set('x-master-pin', '1234').set('x-restore-confirm', 'RESTORE').send({ file: ['not', 'bytes'] });
  assert(r.status === 400 && /backup file itself/.test(r.body.error), `JSON instead of the file is refused (${r.body.error})`);
  r = await restore(Buffer.from('this is not a database'));
  assert(r.status === 400 && /not a POS backup/.test(r.body.error), `a random file is refused (${r.body.error})`);
  const empty = new Database(path.join(testDir, 'other.db')); empty.exec('CREATE TABLE notes (id INTEGER)'); empty.close();
  r = await restore(fs.readFileSync(path.join(testDir, 'other.db')));
  assert(r.status === 400 && /missing/.test(r.body.error), `another SQLite file without the POS tables is refused (${r.body.error})`);
  const newer = path.join(testDir, 'newer.db'); fs.copyFileSync(backupPath, newer);
  const nd = new Database(newer); nd.prepare(`UPDATE _flo_meta SET value = ? WHERE key = 'schema_version'`).run(String(getCurrentSchemaVersion() + 5)); nd.pragma(`user_version = ${getCurrentSchemaVersion() + 5}`); nd.close();
  r = await restore(fs.readFileSync(newer));
  assert(r.status === 409, `a backup from a newer POS version is refused (${r.status})`);
  const plain = path.join(testDir, 'plain.db'); fs.copyFileSync(backupPath, plain);
  const pd = new Database(plain); pd.exec('DROP TABLE _flo_meta'); pd.close();
  r = await restore(fs.readFileSync(plain));
  assert(r.status === 400 && /version stamp/.test(r.body.error), `a plain database copy without the POS stamp is refused (${r.body.error})`);
  assert(orderCount() === 5, 'still nothing changed');

  console.log('\n─── restoring ───');
  const before = listBackups().length;
  r = await restore(backup);
  assert(r.status === 200 && r.body.success, `the owner restores the backup (${r.status} ${r.body.error || ''})`);
  assert(orderCount() === 3, `the data is back to the backup: 3 orders (${orderCount()})`);
  assert(r.body.orders_in_backup === 3 && r.body.orders_now === 3, 'it reports how many orders the backup had and has now');
  const safety = listBackups().find((b: any) => b.fileName === r.body.safety_backup);
  assert(Boolean(safety) && listBackups().length === before + 1, `a safety backup of the data before the restore was saved (${r.body.safety_backup})`);
  const safetyDb = new Database(safety.path, { readonly: true });
  assert((safetyDb.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c === 5, 'the safety backup has the 5 orders from before, so the restore can be undone');
  safetyDb.close();

  console.log('\n─── gzipped backups and undo ───');
  r = await restore(zlib.gzipSync(fs.readFileSync(safety.path)));
  assert(r.status === 200, `a .db.gz file works too (${r.status} ${r.body.error || ''})`);
  assert(orderCount() === 5, 'restoring the safety backup brings the 5 orders back (undo)');

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
