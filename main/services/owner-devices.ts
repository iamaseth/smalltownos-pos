/**
 * BackStreet: computer approval for the owner login.
 *
 * Email and password alone let anyone who knows them sign in as the owner from any computer. With
 * approval turned on, an owner session signed in with email and password works only from a
 * computer the owner has approved from an already approved computer. Staff PIN (register)
 * sessions, staff phones, Purchasing phones, the deposit app and the kitchen screens are not
 * affected: they have their own checks.
 *
 * Each computer holds a random token (localStorage), sent as the X-Owner-Device header. Only its
 * SHA-256 hash is stored. Approval starts OFF; the owner turns it on from Office, which approves
 * that computer in the same step. If the owner ever loses every approved computer, the Railway
 * variable OWNER_DEVICE_APPROVAL=off switches the check off again.
 */
import * as crypto from 'crypto';
import { getDatabase } from '../db';

type Db = ReturnType<typeof getDatabase>;

export class OwnerDeviceError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const SETTING = 'owner_device_approval';
const PENDING_LIMIT = 10;
const PENDING_HOURS = 24;

const ready = new WeakSet<object>();
function ensureTable(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      approved_at TEXT,
      refused_at TEXT,
      removed_at TEXT,
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      used_at TEXT,
      used_by_device INTEGER,
      cancelled_at TEXT
    );
  `);
  ready.add(db);
}

const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const validToken = (t: unknown): t is string => typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);

/** Approval is on when the owner turned it on, unless the Railway variable says off. */
export function approvalOn(db: Db = getDatabase()): boolean {
  if (String(process.env.OWNER_DEVICE_APPROVAL || '').toLowerCase() === 'off') return false;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING) as { value?: string } | undefined;
  return row?.value === 'on';
}

function setApproval(on: boolean, db: Db): void {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(SETTING, on ? 'on' : 'off');
}

interface Row { id: number; label: string; user_agent: string; created_at: string; approved_at: string | null; refused_at: string | null; removed_at: string | null; last_used_at: string | null }

function find(token: unknown, db: Db): Row | undefined {
  if (!validToken(token)) return undefined;
  ensureTable(db);
  return db.prepare('SELECT * FROM owner_devices WHERE token_hash = ?').get(hashOf(token)) as Row | undefined;
}

export type DeviceState = 'approved' | 'pending' | 'refused' | 'unknown';

export function deviceState(token: unknown, db: Db = getDatabase()): DeviceState {
  const r = find(token, db);
  if (!r || r.removed_at) return 'unknown';
  if (r.refused_at) return 'refused';
  if (r.approved_at) return 'approved';
  const age = Date.now() - new Date(`${r.created_at.replace(' ', 'T')}Z`).getTime();
  return age > PENDING_HOURS * 3600_000 ? 'unknown' : 'pending';
}

/** Paths an owner session may use while its computer waits (log out, ask for approval). */
export function allowedWhileWaiting(path: string): boolean {
  return path === '/api/owner-device/hello' || path === '/api/owner-device/status' || path === '/api/owner-device/recover'
    || path === '/api/auth/logout' || path === '/api/auth/me' || path === '/api/auth/session';
}

/**
 * For the auth middleware: null when the request may go on, else why not. Only owner sessions
 * signed in with email and password are checked.
 */
export function ownerDeviceProblem(
  user: { role?: string; registerSession?: boolean; phoneLink?: unknown; purchasingPhone?: unknown },
  token: unknown, path: string, db: Db = getDatabase(),
): { statusCode: number; code: string; message: string } | null {
  if (user.role !== 'owner' || user.registerSession === true || user.phoneLink || user.purchasingPhone) return null;
  if (!approvalOn(db)) return null;
  if (allowedWhileWaiting(path)) return null;
  const state = deviceState(token, db);
  if (state === 'approved') {
    ensureTable(db);
    db.prepare(`UPDATE owner_devices SET last_used_at = datetime('now') WHERE token_hash = ? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-5 minutes'))`).run(hashOf(token as string));
    return null;
  }
  return state === 'refused'
    ? { statusCode: 403, code: 'device_refused', message: 'This computer was refused. Ask the owner.' }
    : { statusCode: 403, code: 'device_pending', message: 'This computer is waiting for approval.' };
}

/** A computer asks to be approved (or says it already has a token). Returns its token and state. */
export function hello(token: unknown, userAgent: string, db: Db = getDatabase()): { token: string; state: DeviceState; approvalOn: boolean } {
  ensureTable(db);
  const state = deviceState(token, db);
  if (state !== 'unknown') return { token: token as string, state, approvalOn: approvalOn(db) };
  const waiting = (db.prepare(`SELECT COUNT(*) AS n FROM owner_devices WHERE approved_at IS NULL AND refused_at IS NULL AND removed_at IS NULL AND created_at > datetime('now', ?)`)
    .get(`-${PENDING_HOURS} hours`) as { n: number }).n;
  if (waiting >= PENDING_LIMIT) throw new OwnerDeviceError(429, 'too_many_waiting', 'Too many computers are waiting. Ask the owner to clear the list.');
  const fresh = crypto.randomBytes(32).toString('hex');
  const id = Number(db.prepare('INSERT INTO owner_devices (token_hash, user_agent) VALUES (?, ?)').run(hashOf(fresh), String(userAgent || '').slice(0, 200)).lastInsertRowid);
  // Tell the owner on Telegram (Approve / Refuse buttons). Never blocks or fails the request.
  if (approvalOn(db)) {
    try {
      const telegram = require('./telegram') as typeof import('./telegram');
      void telegram.sendOwnerDeviceRequest(id, describeAgent(String(userAgent || '')), db).catch(() => undefined);
    } catch { /* Telegram not available: approve in Office */ }
  }
  return { token: fresh, state: 'pending', approvalOn: approvalOn(db) };
}

/** Turn approval on from this computer: it becomes the first approved one. */
export function turnOn(token: unknown, label: unknown, db: Db = getDatabase()): string[] {
  if (approvalOn(db)) throw new OwnerDeviceError(409, 'already_on', 'Computer approval is already on.');
  const r = find(token, db);
  if (!r || r.removed_at || r.refused_at) throw new OwnerDeviceError(400, 'no_device', 'Refresh the page and try again.');
  db.transaction(() => {
    // Nothing approved while approval was off counts: only this computer starts approved.
    db.prepare(`UPDATE owner_devices SET removed_at = datetime('now') WHERE id <> ? AND removed_at IS NULL`).run(r.id);
    db.prepare(`UPDATE owner_devices SET approved_at = datetime('now'), label = ? WHERE id = ?`).run(cleanLabel(label) || 'First computer', r.id);
    setApproval(true, db);
  })();
  return newRecoveryCodes(db);
}

export function turnOff(db: Db = getDatabase()): void {
  setApproval(false, db);
}

const cleanLabel = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 40) : '');

export interface OwnerDevice { id: number; label: string; userAgent: string; createdAt: string; approvedAt: string | null; lastUsedAt: string | null; state: DeviceState; thisOne: boolean }

export function listDevices(token: unknown, db: Db = getDatabase()): { approvalOn: boolean; envOff: boolean; codesLeft: number; devices: OwnerDevice[] } {
  ensureTable(db);
  const mine = validToken(token) ? hashOf(token) : '';
  const rows = db.prepare(`SELECT *, token_hash FROM owner_devices WHERE removed_at IS NULL AND refused_at IS NULL
    AND (approved_at IS NOT NULL OR created_at > datetime('now', ?)) ORDER BY approved_at IS NULL DESC, id DESC`)
    .all(`-${PENDING_HOURS} hours`) as (Row & { token_hash: string })[];
  return {
    approvalOn: approvalOn(db),
    envOff: String(process.env.OWNER_DEVICE_APPROVAL || '').toLowerCase() === 'off',
    codesLeft: recoveryCodesLeft(db),
    devices: rows.map((r) => ({
      id: Number(r.id), label: r.label, userAgent: r.user_agent, createdAt: r.created_at, approvedAt: r.approved_at,
      lastUsedAt: r.last_used_at, state: r.approved_at ? 'approved' as const : 'pending' as const, thisOne: r.token_hash === mine,
    })),
  };
}

function byId(id: number, db: Db): Row {
  if (!approvalOn(db)) throw new OwnerDeviceError(409, 'off', 'Turn on computer approval first.');
  ensureTable(db);
  const r = db.prepare('SELECT * FROM owner_devices WHERE id = ? AND removed_at IS NULL').get(id) as Row | undefined;
  if (!r) throw new OwnerDeviceError(404, 'not_found', 'That computer is not on the list.');
  return r;
}

export function approve(id: number, label: unknown, db: Db = getDatabase()): void {
  const r = byId(id, db);
  if (r.refused_at) throw new OwnerDeviceError(409, 'refused', 'That computer was refused.');
  db.prepare(`UPDATE owner_devices SET approved_at = COALESCE(approved_at, datetime('now')), label = ? WHERE id = ?`).run(cleanLabel(label) || r.label || 'Computer', id);
}

export function refuse(id: number, db: Db = getDatabase()): void {
  const r = byId(id, db);
  if (r.approved_at) throw new OwnerDeviceError(409, 'approved', 'Use Remove for an approved computer.');
  db.prepare(`UPDATE owner_devices SET refused_at = datetime('now') WHERE id = ?`).run(id);
}

export function remove(id: number, token: unknown, db: Db = getDatabase()): void {
  const r = byId(id, db);
  const mine = find(token, db);
  if (mine && mine.id === r.id) throw new OwnerDeviceError(409, 'this_one', 'You cannot remove the computer you are using.');
  db.prepare(`UPDATE owner_devices SET removed_at = datetime('now') WHERE id = ?`).run(id);
}

// ── Recovery codes (on paper, for when no approved computer is at hand) ───

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L
const CODE_COUNT = 8;
const normalizeCode = (code: unknown) => (typeof code === 'string' ? code.toUpperCase().replace(/[^0-9A-Z]/g, '') : '');
const codeHash = (code: string) => crypto.createHash('sha256').update(`owner-recovery:${code}`).digest('hex');

/** Make a new set of 8 codes; earlier unused codes stop working. The codes are returned once, never stored. */
export function newRecoveryCodes(db: Db = getDatabase()): string[] {
  ensureTable(db);
  const codes: string[] = [];
  while (codes.length < CODE_COUNT) {
    let c = '';
    for (let i = 0; i < 8; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!codes.includes(c)) codes.push(c);
  }
  db.transaction(() => {
    db.prepare(`UPDATE owner_recovery_codes SET cancelled_at = datetime('now') WHERE used_at IS NULL AND cancelled_at IS NULL`).run();
    const ins = db.prepare('INSERT INTO owner_recovery_codes (code_hash) VALUES (?)');
    for (const c of codes) ins.run(codeHash(c));
  })();
  return codes.map((c) => `${c.slice(0, 4)}-${c.slice(4)}`);
}

export function recoveryCodesLeft(db: Db = getDatabase()): number {
  ensureTable(db);
  return (db.prepare('SELECT COUNT(*) AS n FROM owner_recovery_codes WHERE used_at IS NULL AND cancelled_at IS NULL').get() as { n: number }).n;
}

// Wrong codes: at most 5 an hour for the whole owner login (there is one owner), so guessing is useless.
const failures: number[] = [];
const MAX_FAILURES = 5;
export function resetRecoveryLimitForTests(): void { failures.length = 0; }

/** A waiting computer types a recovery code: it is approved, and the code is used up. */
export function recover(token: unknown, code: unknown, db: Db = getDatabase()): void {
  const hourAgo = Date.now() - 3600_000;
  while (failures.length && failures[0] < hourAgo) failures.shift();
  if (failures.length >= MAX_FAILURES) throw new OwnerDeviceError(429, 'too_many_codes', 'Too many wrong codes. Wait an hour, or use another way in.');
  const device = find(token, db);
  if (!device || device.removed_at) throw new OwnerDeviceError(400, 'no_device', 'Refresh the page and try again.');
  if (device.refused_at) throw new OwnerDeviceError(403, 'device_refused', 'This computer was refused. Ask the owner.');
  const clean = normalizeCode(code);
  const row = clean.length === 8
    ? db.prepare('SELECT id FROM owner_recovery_codes WHERE code_hash = ? AND used_at IS NULL AND cancelled_at IS NULL').get(codeHash(clean)) as { id: number } | undefined
    : undefined;
  if (!row) {
    failures.push(Date.now());
    throw new OwnerDeviceError(400, 'bad_code', 'That code does not work. Check it, or use another one.');
  }
  db.transaction(() => {
    db.prepare(`UPDATE owner_recovery_codes SET used_at = datetime('now'), used_by_device = ? WHERE id = ?`).run(device.id, row.id);
    db.prepare(`UPDATE owner_devices SET approved_at = COALESCE(approved_at, datetime('now')), label = CASE WHEN label = '' THEN 'Recovered with a code' ELSE label END WHERE id = ?`).run(device.id);
  })();
}

/** "Chrome on Windows", enough to recognise a computer in a Telegram message. */
export function describeAgent(ua: string): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

/**
 * Approve or refuse from the owner's Telegram button. Only a computer still waiting can be
 * decided this way (not one already approved, refused, removed or older than a day).
 */
export function decideFromTelegram(id: number, approveIt: boolean, db: Db = getDatabase()): { ok: boolean; reason?: string } {
  if (!approvalOn(db)) return { ok: false, reason: 'approval is off' };
  ensureTable(db);
  const r = db.prepare('SELECT * FROM owner_devices WHERE id = ?').get(id) as Row | undefined;
  if (!r || r.removed_at) return { ok: false, reason: 'gone' };
  if (r.approved_at) return { ok: false, reason: 'already approved' };
  if (r.refused_at) return { ok: false, reason: 'already refused' };
  const age = Date.now() - new Date(`${r.created_at.replace(' ', 'T')}Z`).getTime();
  if (age > PENDING_HOURS * 3600_000) return { ok: false, reason: 'too old: ask again from that computer' };
  if (approveIt) db.prepare(`UPDATE owner_devices SET approved_at = datetime('now'), label = CASE WHEN label = '' THEN 'Approved on Telegram' ELSE label END WHERE id = ?`).run(id);
  else db.prepare(`UPDATE owner_devices SET refused_at = datetime('now') WHERE id = ?`).run(id);
  return { ok: true };
}
