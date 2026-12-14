/**
 * BackStreet Riverside Payables on a phone (Ly's, later maybe the accountant's).
 *
 * Same approval as Purchasing phones (services/purchasing-phone.ts), kept separately:
 * - The owner approves a phone once, for ONE person, with a one-time code (10 minutes; only its hash
 *   kept). No shared phones: payables are not for a shared kitchen phone.
 * - Then just that person's PIN. 5 wrong PINs in a row remove the phone.
 * - A right PIN gives a staff PIN session marked as a Payables phone: the server lets it reach
 *   /api/payees only, and checks on every request that the phone is still approved and the person
 *   still has "payables · manage" (server.ts). Untick the permission and the next request is refused.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { hasPermission } from './authorization';
import { createRegisterSession, revokeRegisterSession } from './register-session';

const DEVICES = 'payables_app_devices';
const CODES = 'payables_app_codes';
const PERMISSIONS = ['payables.manage', 'staff.pay', 'events.manage', 'events.pay'] as const;
export const CODE_MINUTES = 10;
const MAX_DEVICES = 30;
const MAX_CODES = 10;
export const MAX_WRONG_PINS = 5;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class PayablesPhoneError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

interface StoredDevice {
  id: string; user_id: string | null; label: string; token_hash: string;
  created_at: string; created_by_name: string; last_used_at: string | null; wrong_pins: number;
}
interface StoredCode { hash: string; user_id: string | null; expires_ms: number; created_by_name: string }
export interface PhoneRow { id: string; shared: boolean; userId: string | null; userName: string | null; label: string; createdAt: string; createdBy: string; lastUsedAt: string | null }

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
function readJson<T>(key: string, ok: (v: unknown) => boolean): T[] {
  try {
    const parsed = JSON.parse(getSettingValue(key) || '[]');
    return Array.isArray(parsed) ? parsed.filter(ok) as T[] : [];
  } catch {
    return [];
  }
}
const readDevices = () => readJson<StoredDevice>(DEVICES, (d) => !!d && typeof (d as StoredDevice).token_hash === 'string' && typeof (d as StoredDevice).id === 'string');
const readCodes = () => readJson<StoredCode>(CODES, (c) => !!c && typeof (c as StoredCode).hash === 'string');
const writeDevices = (list: StoredDevice[]) => upsertSettings({ [DEVICES]: JSON.stringify(list) });
const writeCodes = (list: StoredCode[]) => upsertSettings({ [CODES]: JSON.stringify(list) });

interface Person { id: string; name: string; role: string; is_active: number; pin_hash: string | null }
function person(userId: string): Person | undefined {
  return getDatabase().prepare('SELECT id, name, role, is_active, pin_hash FROM users WHERE id = ?').get(userId) as Person | undefined;
}
function allowed(p: Person | undefined): p is Person {
  return !!p && p.is_active === 1 && !!p.pin_hash && PERMISSIONS.some((perm) => hasPermission(p.id, perm));
}

export function normaliseCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}

/** People with a staff PIN and Payables turned on. */
export function allowedPeople(): { id: string; name: string }[] {
  const rows = getDatabase().prepare('SELECT id, name, role, is_active, pin_hash FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL ORDER BY name COLLATE NOCASE').all() as Person[];
  return rows.filter(allowed).map((p) => ({ id: p.id, name: p.name }));
}

export function listPhones(): PhoneRow[] {
  return readDevices().map((d) => ({
    id: d.id, shared: d.user_id === null, userId: d.user_id, userName: d.user_id ? person(d.user_id)?.name ?? '—' : null,
    label: d.label, createdAt: d.created_at, createdBy: d.created_by_name, lastUsedAt: d.last_used_at,
  }));
}

/** A one-time code for one person's phone (never shared). */
export function createCode(userId: unknown, ownerName: string): { code: string; expiresMs: number; name: string | null } {
  let forUser: Person | null = null;
  if (userId === null || userId === undefined || userId === '' || userId === 'shared') throw new PayablesPhoneError(400, 'bad_person', 'Choose a person. Payables phones are never shared.');
  {
    if (typeof userId !== 'string') throw new PayablesPhoneError(400, 'bad_person', 'Choose a person.');
    const p = person(userId);
    if (!p || p.is_active !== 1) throw new PayablesPhoneError(400, 'bad_person', 'Choose a person.');
    if (!p.pin_hash) throw new PayablesPhoneError(400, 'no_pin', `${p.name} has no staff PIN yet. Give them a PIN first.`);
    const who = p.name;
    if (!allowed(p)) throw new PayablesPhoneError(400, 'not_allowed', `Turn on Payables for ${who} first (Staff → permissions).`);
    forUser = p;
  }
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  const expiresMs = Date.now() + CODE_MINUTES * 60 * 1000;
  withTxn(() => {
    const live = readCodes().filter((c) => c.expires_ms > Date.now());
    if (live.length >= MAX_CODES) throw new PayablesPhoneError(429, 'too_many_codes', 'Too many open codes. Wait 10 minutes.');
    writeCodes([...live, { hash: sha(code), user_id: forUser?.id ?? null, expires_ms: expiresMs, created_by_name: ownerName }]);
  });
  return { code, expiresMs, name: forUser?.name ?? null };
}

/** Uses a code once: it is removed and the phone is approved in the same step. */
export function enrollPhone(rawCode: unknown, rawLabel: unknown): { token: string; name: string | null; shared: boolean } {
  const code = normaliseCode(rawCode);
  if (code.length !== 8) throw new PayablesPhoneError(400, 'bad_code', 'That code is not right. Ask for a new one.');
  const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Phone';
  const hash = sha(code);
  return withTxn(() => {
    const codes = readCodes();
    const hit = codes.find((c) => sameHash(c.hash, hash));
    writeCodes(codes.filter((c) => c !== hit && c.expires_ms > Date.now()));
    if (!hit || hit.expires_ms <= Date.now()) throw new PayablesPhoneError(400, 'bad_code', 'That code is not right or has expired. Ask for a new one.');
    let name: string | null = null;
    if (!hit.user_id) throw new PayablesPhoneError(400, 'bad_code', 'That code is not right. Ask for a new one.');
    {
      const p = person(hit.user_id);
      if (!allowed(p)) throw new PayablesPhoneError(403, 'pay_not_allowed', 'Payables is not turned on for this person.');
      name = p.name;
    }
    const devices = readDevices();
    if (devices.length >= MAX_DEVICES) throw new PayablesPhoneError(400, 'too_many_phones', 'Too many phones. Remove one first.');
    const token = randomBytes(32).toString('base64url');
    writeDevices([...devices, { id: randomUUID(), user_id: hit.user_id, label, token_hash: sha(token), created_at: now(), created_by_name: hit.created_by_name, last_used_at: null, wrong_pins: 0 }]);
    return { token, name, shared: hit.user_id === null };
  });
}

export function removePhone(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return withTxn(() => {
    const devices = readDevices();
    const next = devices.filter((d) => d.id !== id);
    if (next.length === devices.length) return false;
    writeDevices(next);
    return true;
  });
}

function findDevice(token: unknown): StoredDevice | null {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const hash = sha(token);
  return readDevices().find((d) => sameHash(d.token_hash, hash)) ?? null;
}

const unknownPhone = () => new PayablesPhoneError(401, 'pay_phone_unknown', 'This phone is not approved. Ask the owner for a new code.');

/** Whose phone this is: always its one person. */
export function phonePeople(token: unknown): { shared: boolean; people: { id: string; name: string }[] } {
  const d = findDevice(token);
  if (!d) throw unknownPhone();
  if (d.user_id) {
    const p = person(d.user_id);
    if (!allowed(p)) throw new PayablesPhoneError(403, 'pay_not_allowed', 'Payables is not turned on for you. Ask the owner.');
    return { shared: false, people: [{ id: p.id, name: p.name }] };
  }
  throw unknownPhone();
}

/** Right PIN → a PIN session for that person, limited to Payables. A wrong PIN counts before the check. */
export async function unlock(token: unknown, pin: unknown, chosenUser: unknown, secret: string): Promise<{ access_token: string; name: string }> {
  const d = findDevice(token);
  if (!d) throw unknownPhone();
  void chosenUser;
  if (d.user_id && !allowed(person(d.user_id))) throw new PayablesPhoneError(403, 'pay_not_allowed', 'Payables is not turned on for you. Ask the owner.');
  if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) throw new PayablesPhoneError(400, 'bad_pin', 'Enter your PIN.');
  const tries = withTxn(() => {
    const devices = readDevices();
    const row = devices.find((x) => x.id === d.id);
    if (!row) throw unknownPhone();
    row.wrong_pins = (row.wrong_pins || 0) + 1;
    if (row.wrong_pins > MAX_WRONG_PINS) {
      writeDevices(devices.filter((x) => x.id !== row.id));
      throw new PayablesPhoneError(401, 'pay_phone_removed', 'Too many wrong PINs. This phone was removed; ask the owner for a new code.');
    }
    writeDevices(devices);
    return row.wrong_pins;
  });
  // Only that person's PIN.
  if (!d.user_id) throw unknownPhone();
  const candidates = [person(d.user_id) as Person];
  const matches: Person[] = [];
  for (const c of candidates) {
    if (c?.pin_hash && await bcrypt.compare(pin, c.pin_hash)) matches.push(c);
  }
  if (matches.length > 1) {
    // A real PIN, just not unique: not a guess, so it does not count towards removing the phone.
    withTxn(() => {
      const devices = readDevices();
      const row = devices.find((x) => x.id === d.id);
      if (row) { row.wrong_pins = 0; writeDevices(devices); }
    });
    throw new PayablesPhoneError(409, 'pin_not_unique', 'Two people have this PIN. Ask the owner to change one.');
  }
  const p = matches[0];
  if (!p) {
    if (tries >= MAX_WRONG_PINS) {
      removePhone(d.id);
      throw new PayablesPhoneError(401, 'pay_phone_removed', 'Too many wrong PINs. This phone was removed; ask the owner for a new code.');
    }
    throw new PayablesPhoneError(401, 'wrong_pin', `Wrong PIN. ${MAX_WRONG_PINS - tries} tries left.`);
  }
  withTxn(() => {
    const devices = readDevices();
    const row = devices.find((x) => x.id === d.id);
    if (!row) throw unknownPhone();
    row.wrong_pins = 0;
    row.last_used_at = now();
    writeDevices(devices);
  });
  const sessionId = randomUUID();
  createRegisterSession(sessionId, p.id);
  const accessToken = jwt.sign(
    { userId: p.id, email: null, role: p.role, tenantId: 1, registerSession: true, jti: sessionId, payablesPhone: d.id },
    secret,
    { expiresIn: '8h' },
  );
  return { access_token: accessToken, name: p.name };
}

export function lock(sessionId: unknown, userId: unknown): void {
  revokeRegisterSession(sessionId, userId);
}

/**
 * Every request made with a Payables phone session: only /api/payees, the phone still approved and
 * still this person's, and the person still has "payables · manage". Returns a problem or null.
 */
export function payablesPhoneProblem(deviceId: unknown, userId: unknown, method: string, path: string): { statusCode: number; code: string; message: string } | null {
  const d = typeof deviceId === 'string' ? readDevices().find((x) => x.id === deviceId) : undefined;
  if (!d || !d.user_id) return { statusCode: 401, code: 'pay_phone_unknown', message: 'This phone is not approved any more. Ask the owner for a new code.' };
  if (d.user_id !== userId) return { statusCode: 401, code: 'pay_phone_unknown', message: 'This phone is not approved for you.' };
  if (typeof userId !== 'string' || !allowed(person(userId))) return { statusCode: 403, code: 'pay_not_allowed', message: 'Payables is not turned on for you. Ask the owner.' };
  const p = path.replace(/\/+$/, '');
  if (p === '/api/payees' || p.startsWith('/api/payees/')) {
    if (!hasPermission(userId, 'payables.manage')) return { statusCode: 403, code: 'pay_not_allowed', message: 'Payables is not turned on for you. Ask the owner.' };
    return null;
  }
  // Staff pay on the phone: only what is owed, paying, and history (salaries and QR stay on the till).
  const staffPay = (method === 'GET' && (p === '/api/staff-pay/owed' || /^\/api\/staff-pay\/history\/[^/]+$/.test(p)))
    || (method === 'POST' && p === '/api/staff-pay/pay');
  if (staffPay) {
    if (!hasPermission(userId, 'staff.pay')) return { statusCode: 403, code: 'pay_not_allowed', message: 'Staff pay is not turned on for you. Ask the owner.' };
    return null;
  }
  // Talent pay: paying the acts (events · pay), with the act's invoice.
  if (p === '/api/talent-pay' || p.startsWith('/api/talent-pay/')) {
    if (!hasPermission(userId, 'events.pay')) return { statusCode: 403, code: 'pay_not_allowed', message: 'Talent pay is not turned on for you. Ask the owner.' };
    return null;
  }
  // Events (the event coordinator's app): the Office → Events screens only, nothing else in Office.
  if (p === '/api/office/events' || p.startsWith('/api/office/events/')) {
    if (!hasPermission(userId, 'events.manage')) return { statusCode: 403, code: 'pay_not_allowed', message: 'Events is not turned on for you. Ask the owner.' };
    return null;
  }
  return { statusCode: 403, code: 'pay_only', message: 'This phone can only be used for its own apps.' };
}

/* ── Staff access (Office): long one-time codes are kept in services/staff-access.ts. After the code and
 * the person's PIN are checked there, the phone is enrolled here for that person, so the per-request
 * checks below (still approved, still this person, still allowed) apply unchanged. ── */

/** Enroll a phone for one person (no code here: staff-access checked the code and the PIN). */
export function enrollForPerson(userId: string, rawLabel: unknown, byName: string): { id: string; token: string } {
  const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Phone';
  return withTxn(() => {
    const devices = readDevices();
    if (devices.length >= MAX_DEVICES) throw new PayablesPhoneError(400, 'too_many_phones', 'Too many phones. Remove one first.');
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    writeDevices([...devices, { id, user_id: userId, label, token_hash: sha(token), created_at: now(), created_by_name: byName, last_used_at: null, wrong_pins: 0 }]);
    return { id, token };
  });
}

/** This person's own phones (not shared ones). */
export function phonesOf(userId: string): { id: string; label: string; createdAt: string; lastUsedAt: string | null }[] {
  return readDevices().filter((d) => d.user_id === userId).map((d) => ({ id: d.id, label: d.label, createdAt: d.created_at, lastUsedAt: d.last_used_at }));
}

/** Removes this person's own phones; their open PIN sessions stop at the next request (server.ts). */
export function removePhonesOf(userId: string, ids?: string[]): number {
  return withTxn(() => {
    const devices = readDevices();
    const next = devices.filter((d) => !(d.user_id === userId && (!ids || ids.includes(d.id))));
    if (next.length !== devices.length) writeDevices(next);
    return devices.length - next.length;
  });
}

/** True when this device token may open the app right now (approved, and the person still allowed). */
export function deviceCanOpen(token: unknown, permission?: 'payables.manage' | 'staff.pay' | 'events.manage' | 'events.pay'): boolean {
  try {
    const people = phonePeople(token);
    return !permission || people.people.some((p) => hasPermission(p.id, permission));
  } catch { return false; }
}
