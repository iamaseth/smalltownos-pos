/**
 * BackStreet Riverside: computer approval for the staff logins (the register login thida/open and any
 * other non-owner email login), like the owner login has (services/owner-devices.ts).
 *
 * Anyone who knows the register login's email and password could open the counter screen from any
 * computer. With this approval on, a staff email session, and every staff PIN session opened on it,
 * works only from a computer the owner approved in Office → Computers.
 *
 * Always, even while approval is off, each such computer quietly gets a random token (localStorage
 * 'register_device', sent as X-Register-Device) and is listed with its browser, address and last use,
 * so the owner sees which computers use the register login before turning approval on, and ticks the
 * ones to keep (the counter PC, the iPad). Only the token's SHA-256 hash is stored.
 *
 * Not affected: the owner login (it has its own approval), staff phones (QR card, Purchasing, Payables,
 * Deposit) and the Register iPad's own pairing; they have their own checks.
 * Railway variable REGISTER_DEVICE_APPROVAL=off switches the check off again in an emergency.
 */
import * as crypto from 'crypto';
import { getDatabase } from '../db';
import { deviceText, usualPrefixes } from './sign-in-log';

type Db = ReturnType<typeof getDatabase>;

export class RegisterDeviceError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const SETTING = 'register_device_approval';
const NEW_PER_DAY = 30;
const MINI_DEVICE_USER_ID = 'register-ipad';

const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const validToken = (t: unknown): t is string => typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);
const cleanLabel = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 40) : '');

export function envOff(): boolean {
  return String(process.env.REGISTER_DEVICE_APPROVAL || '').toLowerCase() === 'off';
}

export function approvalOn(db: Db = getDatabase()): boolean {
  if (envOff()) return false;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING) as { value?: string } | undefined;
  return row?.value === 'on';
}

function setApproval(on: boolean, db: Db): void {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(SETTING, on ? 'on' : 'off');
}

interface Row { id: number; token_hash: string; label: string; user_agent: string; last_ip: string | null; last_user: string | null; created_at: string; last_used_at: string | null; approved_at: string | null; refused_at: string | null; removed_at: string | null }

function find(token: unknown, db: Db): Row | undefined {
  if (!validToken(token)) return undefined;
  return db.prepare('SELECT * FROM register_devices WHERE token_hash = ? AND removed_at IS NULL').get(hashOf(token)) as Row | undefined;
}

export type RegisterDeviceState = 'approved' | 'pending' | 'refused' | 'unknown';

export function deviceState(token: unknown, db: Db = getDatabase()): RegisterDeviceState {
  const r = find(token, db);
  if (!r) return 'unknown';
  if (r.refused_at) return 'refused';
  if (r.approved_at) return 'approved';
  return 'pending';
}

/** Which sessions this approval covers: staff email logins and the PIN sessions opened on them. */
export function covers(user: { userId?: string; role?: string; registerSession?: boolean; phoneLink?: unknown; purchasingPhone?: unknown; payablesPhone?: unknown }): boolean {
  if (user.phoneLink || user.purchasingPhone || user.payablesPhone) return false;
  if (user.userId === MINI_DEVICE_USER_ID) return false;
  if (user.role === 'owner' && user.registerSession !== true) return false; // the owner login has its own approval
  return true;
}

/** Paths a waiting computer may still use: its own approval screen, logging out. */
export function allowedWhileWaiting(path: string): boolean {
  return path === '/api/register-device/hello' || path === '/api/register-device/status'
    || path === '/api/auth/logout' || path === '/api/auth/me' || path === '/api/auth/session';
}

function touch(r: Row, ip: string | null, userName: string | null, db: Db): void {
  db.prepare(`UPDATE register_devices SET last_used_at = datetime('now'), last_ip = COALESCE(?, last_ip), last_user = COALESCE(?, last_user)
    WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-5 minutes') OR COALESCE(last_ip, '') <> COALESCE(?, ''))`).run(ip, userName, r.id, ip);
}

/** For the auth middleware: null when the request may go on, else why not. */
export function registerDeviceProblem(
  user: { userId?: string; role?: string; registerSession?: boolean; phoneLink?: unknown; purchasingPhone?: unknown; payablesPhone?: unknown },
  token: unknown, path: string, ip: string | null, db: Db = getDatabase(),
): { statusCode: number; code: string; message: string } | null {
  if (!covers(user)) return null;
  // The kitchen screens sign in on their own page (no approval screen there): not covered.
  if (path.startsWith('/api/kds') || path.startsWith('/api/kitchen')) return null;
  const r = find(token, db);
  if (r) { try { touch(r, ip, null, db); } catch { /* listing only */ } }
  if (!approvalOn(db)) return null;
  if (allowedWhileWaiting(path)) return null;
  if (r?.approved_at && !r.refused_at) return null;
  return r?.refused_at
    ? { statusCode: 403, code: 'register_device_refused', message: 'This computer was refused for the staff login. Ask the owner.' }
    : { statusCode: 403, code: 'register_device_pending', message: 'This computer is waiting for the owner to approve it.' };
}

/** A computer says hello: it gets a token (new or its own) and is listed. Works while approval is off too. */
export function hello(token: unknown, userAgent: string, ip: string | null, userName: string | null, db: Db = getDatabase()): { token: string; state: RegisterDeviceState; approvalOn: boolean } {
  const r = find(token, db);
  if (r) {
    touch(r, ip, userName, db);
    return { token: token as string, state: deviceState(token, db), approvalOn: approvalOn(db) };
  }
  const recent = (db.prepare(`SELECT COUNT(*) AS n FROM register_devices WHERE approved_at IS NULL AND created_at > datetime('now', '-1 day')`).get() as { n: number }).n;
  if (recent >= NEW_PER_DAY) throw new RegisterDeviceError(429, 'too_many_waiting', 'Too many new computers today. Ask the owner.');
  const fresh = crypto.randomBytes(32).toString('hex');
  db.prepare(`INSERT INTO register_devices (token_hash, user_agent, last_ip, last_user, last_used_at) VALUES (?, ?, ?, ?, datetime('now'))`)
    .run(hashOf(fresh), String(userAgent || '').slice(0, 300), ip, userName);
  return { token: fresh, state: 'pending', approvalOn: approvalOn(db) };
}

export interface RegisterDevice { id: number; label: string; device: string; lastIp: string | null; usual: boolean; lastUser: string | null; createdAt: string; lastUsedAt: string | null; state: 'approved' | 'pending' | 'refused' }

export function listDevices(db: Db = getDatabase()): { approvalOn: boolean; envOff: boolean; devices: RegisterDevice[] } {
  const usual = usualPrefixes(db);
  const pre = (ip: string | null) => String(ip || '').replace(/^::ffff:/, '').split('.').slice(0, 2).join('.');
  const rows = db.prepare(`SELECT * FROM register_devices WHERE removed_at IS NULL
    AND (approved_at IS NOT NULL OR refused_at IS NOT NULL OR COALESCE(last_used_at, created_at) > datetime('now', '-30 days'))
    ORDER BY approved_at IS NULL, refused_at IS NOT NULL, COALESCE(last_used_at, created_at) DESC LIMIT 100`).all() as Row[];
  return {
    approvalOn: approvalOn(db),
    envOff: envOff(),
    devices: rows.map((r) => ({
      id: Number(r.id), label: r.label, device: deviceText(r.user_agent), lastIp: r.last_ip, usual: !r.last_ip || usual.has(pre(r.last_ip)),
      lastUser: r.last_user, createdAt: r.created_at, lastUsedAt: r.last_used_at,
      state: r.refused_at ? 'refused' as const : r.approved_at ? 'approved' as const : 'pending' as const,
    })),
  };
}

/** Turn approval on, approving the ticked computers (at least one: the counter). */
export function turnOn(ids: unknown, labels: unknown, db: Db = getDatabase()): void {
  if (envOff()) throw new RegisterDeviceError(409, 'env_off', 'Switched off on Railway (REGISTER_DEVICE_APPROVAL = off). Remove that variable first.');
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (list.length === 0) throw new RegisterDeviceError(400, 'none_ticked', 'Tick at least the counter computer, or the till stops working until you approve it.');
  const names = (labels && typeof labels === 'object' ? labels : {}) as Record<string, unknown>;
  db.transaction(() => {
    for (const id of list) {
      const r = db.prepare('SELECT id, label FROM register_devices WHERE id = ? AND removed_at IS NULL').get(id) as { id: number; label: string } | undefined;
      if (!r) throw new RegisterDeviceError(404, 'not_found', 'That computer is not on the list any more. Refresh.');
      db.prepare(`UPDATE register_devices SET approved_at = COALESCE(approved_at, datetime('now')), refused_at = NULL, label = ? WHERE id = ?`)
        .run(cleanLabel(names[String(id)]) || r.label || 'Computer', id);
    }
    setApproval(true, db);
  })();
}

export function turnOff(db: Db = getDatabase()): void { setApproval(false, db); }

function byId(id: unknown, db: Db): Row {
  const r = db.prepare('SELECT * FROM register_devices WHERE id = ? AND removed_at IS NULL').get(Number(id)) as Row | undefined;
  if (!r) throw new RegisterDeviceError(404, 'not_found', 'That computer is not on the list.');
  return r;
}

export function approve(id: unknown, label: unknown, db: Db = getDatabase()): void {
  const r = byId(id, db);
  db.prepare(`UPDATE register_devices SET approved_at = COALESCE(approved_at, datetime('now')), refused_at = NULL, label = ? WHERE id = ?`).run(cleanLabel(label) || r.label || 'Computer', r.id);
}

export function refuse(id: unknown, db: Db = getDatabase()): void {
  const r = byId(id, db);
  db.prepare(`UPDATE register_devices SET refused_at = datetime('now'), approved_at = NULL WHERE id = ?`).run(r.id);
}

/** Take a computer off the list; if it comes back it starts again as new (waiting when approval is on). */
export function remove(id: unknown, db: Db = getDatabase()): void {
  const r = byId(id, db);
  db.prepare(`UPDATE register_devices SET removed_at = datetime('now') WHERE id = ?`).run(r.id);
}
