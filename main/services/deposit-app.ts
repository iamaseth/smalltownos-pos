/**
 * BackStreet bank deposit app on a person's own phone, usable anywhere (at the bank too).
 *
 * - The owner, in Office, makes a one-time code for one person (someone with a staff PIN and the
 *   cash.bank-deposits permission). The code works once, for 10 minutes; only its hash is kept.
 * - The phone enters the code (from the QR link or typed) and gets a long random device token,
 *   bound to that one person. Only its SHA-256 is kept (setting `deposit_app_devices`).
 * - Each use: that person's own PIN (only theirs: another staff PIN is refused). 5 wrong PINs remove
 *   the phone; it must be added again. A PIN opens a session that ends after 10 minutes idle.
 * - Every request checks again: the phone is still added, the person is active and still has
 *   cash.bank-deposits. Removing the phone or unticking the person stops it at once.
 * - The phone can only see the envelopes in the safe and record a deposit. Undo stays in Office.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { hasPermission } from './authorization';

const DEVICES = 'deposit_app_devices';
const CODES = 'deposit_app_codes';
export const DEPOSIT_PERMISSION = 'cash.bank-deposits' as const;
export const CODE_MINUTES = 10;
const MAX_DEVICES = 80;
const MAX_CODES = 10;
export const MAX_WRONG_PINS = 5;
const IDLE_MS = 10 * 60 * 1000;
/** No 0/O, 1/I/L: easy to read out and type. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export class DepositAppError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

interface StoredDevice {
  id: string; user_id: string; label: string; token_hash: string;
  created_at: string; created_by_name: string; last_used_at: string | null; wrong_pins: number;
}
interface StoredCode { hash: string; user_id: string; expires_ms: number; created_by_name: string }
export interface DeviceRow { id: string; userId: string; userName: string; label: string; createdAt: string; createdBy: string; lastUsedAt: string | null }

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
const readDevices = () => readJson<StoredDevice>(DEVICES, (d) => !!d && typeof (d as StoredDevice).token_hash === 'string' && typeof (d as StoredDevice).user_id === 'string');
const readCodes = () => readJson<StoredCode>(CODES, (c) => !!c && typeof (c as StoredCode).hash === 'string');
const writeDevices = (list: StoredDevice[]) => upsertSettings({ [DEVICES]: JSON.stringify(list) });
const writeCodes = (list: StoredCode[]) => upsertSettings({ [CODES]: JSON.stringify(list) });

interface Person { id: string; name: string; is_active: number; pin_hash: string | null }
function person(userId: string): Person | undefined {
  return getDatabase().prepare('SELECT id, name, is_active, pin_hash FROM users WHERE id = ?').get(userId) as Person | undefined;
}

/** Whether this person may use the deposit app right now. */
function allowed(p: Person | undefined): p is Person {
  return !!p && p.is_active === 1 && !!p.pin_hash && hasPermission(p.id, DEPOSIT_PERMISSION);
}

export function normaliseCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}

/** People the owner has allowed (cash.bank-deposits) who have a staff PIN. */
export function allowedPeople(): { id: string; name: string }[] {
  const rows = getDatabase().prepare('SELECT id, name, is_active, pin_hash FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL ORDER BY name').all() as Person[];
  return rows.filter(allowed).map((p) => ({ id: p.id, name: p.name }));
}

export function listPhones(): DeviceRow[] {
  return readDevices().map((d) => ({
    id: d.id, userId: d.user_id, userName: person(d.user_id)?.name ?? '—', label: d.label,
    createdAt: d.created_at, createdBy: d.created_by_name, lastUsedAt: d.last_used_at,
  }));
}

/** A one-time code for one person, valid CODE_MINUTES. Returned once; only its hash is kept. */
export function createCode(userId: unknown, ownerName: string): { code: string; expiresMs: number; name: string } {
  if (typeof userId !== 'string' || !userId) throw new DepositAppError(400, 'bad_person', 'Choose a person.');
  const p = person(userId);
  if (!p || p.is_active !== 1) throw new DepositAppError(400, 'bad_person', 'Choose a person.');
  if (!p.pin_hash) throw new DepositAppError(400, 'no_pin', `${p.name} has no staff PIN yet. Give them a PIN first.`);
  if (!hasPermission(p.id, DEPOSIT_PERMISSION)) throw new DepositAppError(400, 'not_allowed', `Turn on bank deposits for ${p.name} first (Staff → permissions).`);
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  const expiresMs = Date.now() + CODE_MINUTES * 60 * 1000;
  withTxn(() => {
    const live = readCodes().filter((c) => c.expires_ms > Date.now());
    if (live.length >= MAX_CODES) throw new DepositAppError(429, 'too_many_codes', 'Too many open codes. Wait 10 minutes.');
    writeCodes([...live, { hash: sha(code), user_id: p.id, expires_ms: expiresMs, created_by_name: ownerName }]);
  });
  return { code, expiresMs, name: p.name };
}

/** Use a code once: it is removed and the phone is added in the same step. */
export function enrollPhone(rawCode: unknown, rawLabel: unknown): { token: string; name: string } {
  const code = normaliseCode(rawCode);
  if (code.length !== 8) throw new DepositAppError(400, 'bad_code', 'That code is not right. Ask for a new one.');
  const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Phone';
  const hash = sha(code);
  return withTxn(() => {
    const codes = readCodes();
    const hit = codes.find((c) => sameHash(c.hash, hash));
    const rest = codes.filter((c) => c !== hit && c.expires_ms > Date.now());
    writeCodes(rest);
    if (!hit || hit.expires_ms <= Date.now()) throw new DepositAppError(400, 'bad_code', 'That code is not right or has expired. Ask for a new one.');
    const p = person(hit.user_id);
    if (!allowed(p)) throw new DepositAppError(403, 'not_allowed', 'Bank deposits are not turned on for this person.');
    const devices = readDevices();
    if (devices.length >= MAX_DEVICES) throw new DepositAppError(400, 'too_many_phones', 'Too many phones. Remove one in Office first.');
    const token = randomBytes(32).toString('base64url');
    writeDevices([...devices, { id: randomUUID(), user_id: p.id, label, token_hash: sha(token), created_at: now(), created_by_name: hit.created_by_name, last_used_at: null, wrong_pins: 0 }]);
    return { token, name: p.name };
  });
}

/**
 * Office → Staff access joins a person's phone to all their apps with one setup code (staff-access.ts):
 * the Deposit app gets its own device token for that person here, whether or not deposits are on yet,
 * so switching Deposit on later needs no new code. Every use still checks the switch and the PIN.
 */
export function enrollForPerson(userId: string, rawLabel: unknown, by: string): { token: string } {
  const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Phone';
  return withTxn(() => {
    const devices = readDevices();
    if (devices.length >= MAX_DEVICES) throw new DepositAppError(400, 'too_many_phones', 'Too many phones. Remove one in Office first.');
    const token = randomBytes(32).toString('base64url');
    writeDevices([...devices, { id: randomUUID(), user_id: userId, label, token_hash: sha(token), created_at: now(), created_by_name: by, last_used_at: null, wrong_pins: 0 }]);
    return { token };
  });
}

/** This person's phones in the Deposit app (for Office → Staff access). */
export function phonesOf(userId: string): { id: string; label: string; createdAt: string; lastUsedAt: string | null }[] {
  return readDevices().filter((d) => d.user_id === userId).map((d) => ({ id: d.id, label: d.label, createdAt: d.created_at, lastUsedAt: d.last_used_at }));
}

/** Remove phone (Office → Staff access): every Deposit phone of this person, sessions too. */
export function removePhonesOf(userId: string): number {
  return withTxn(() => {
    const devices = readDevices();
    const gone = devices.filter((d) => d.user_id === userId);
    if (gone.length === 0) return 0;
    writeDevices(devices.filter((d) => d.user_id !== userId));
    const ids = new Set(gone.map((d) => d.id));
    for (const [k, s] of sessions) if (ids.has(s.deviceId)) sessions.delete(k);
    return gone.length;
  });
}

/** Whether this phone may open the Deposit app now (added, person active, deposits on). */
export function deviceCanOpen(token: unknown): boolean {
  try { checkPhone(token); return true; } catch { return false; }
}

export function removePhone(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  return withTxn(() => {
    const devices = readDevices();
    const next = devices.filter((d) => d.id !== id);
    if (next.length === devices.length) return false;
    writeDevices(next);
    for (const [k, s] of sessions) if (s.deviceId === id) sessions.delete(k);
    return true;
  });
}

function findDevice(token: unknown): StoredDevice | null {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const hash = sha(token);
  return readDevices().find((d) => sameHash(d.token_hash, hash)) ?? null;
}

/** The phone and its person, if both may still be used. */
export function checkPhone(token: unknown): { deviceId: string; userId: string; name: string } {
  const d = findDevice(token);
  if (!d) throw new DepositAppError(401, 'phone_unknown', 'This phone is not set up. Ask the owner for a new code.');
  const p = person(d.user_id);
  if (!allowed(p)) throw new DepositAppError(403, 'not_allowed', 'Bank deposits are not turned on for you. Ask the owner.');
  return { deviceId: d.id, userId: p.id, name: p.name };
}

const sessions = new Map<string, { deviceId: string; userId: string; lastMs: number }>();

/** That person's own PIN only. A wrong PIN counts before the check; 5 remove the phone. */
export async function unlock(token: unknown, pin: unknown): Promise<{ session: string; name: string }> {
  const phone = checkPhone(token);
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) throw new DepositAppError(400, 'bad_pin', 'Enter your four-digit PIN.');
  // Take the attempt first (one synchronous step), so parallel guesses cannot skip the count.
  const tries = withTxn(() => {
    const devices = readDevices();
    const d = devices.find((x) => x.id === phone.deviceId);
    if (!d) throw new DepositAppError(401, 'phone_unknown', 'This phone is not set up. Ask the owner for a new code.');
    d.wrong_pins = (d.wrong_pins || 0) + 1;
    if (d.wrong_pins > MAX_WRONG_PINS) {
      writeDevices(devices.filter((x) => x.id !== d.id));
      throw new DepositAppError(401, 'phone_removed', 'Too many wrong PINs. This phone was removed; ask the owner for a new code.');
    }
    writeDevices(devices);
    return d.wrong_pins;
  });
  const p = person(phone.userId);
  const ok = !!p?.pin_hash && await bcrypt.compare(pin, p.pin_hash);
  if (!ok) {
    if (tries >= MAX_WRONG_PINS) {
      removePhone(phone.deviceId);
      throw new DepositAppError(401, 'phone_removed', 'Too many wrong PINs. This phone was removed; ask the owner for a new code.');
    }
    throw new DepositAppError(401, 'wrong_pin', `Wrong PIN. ${MAX_WRONG_PINS - tries} tries left.`);
  }
  withTxn(() => {
    const devices = readDevices();
    const d = devices.find((x) => x.id === phone.deviceId);
    if (!d) throw new DepositAppError(401, 'phone_unknown', 'This phone is not set up. Ask the owner for a new code.');
    d.wrong_pins = 0;
    d.last_used_at = now();
    writeDevices(devices);
  });
  const session = randomBytes(32).toString('base64url');
  sessions.set(sha(session), { deviceId: phone.deviceId, userId: phone.userId, lastMs: Date.now() });
  return { session, name: phone.name };
}

/** Every request: the phone, the person and an unlocked, not idle session. */
export function checkSession(token: unknown, session: unknown): { userId: string; name: string } {
  const phone = checkPhone(token);
  if (typeof session !== 'string' || session.length < 20 || session.length > 200) throw new DepositAppError(401, 'pin_first', 'Enter your PIN.');
  const key = sha(session);
  const s = sessions.get(key);
  if (!s || s.deviceId !== phone.deviceId || s.userId !== phone.userId) throw new DepositAppError(401, 'pin_first', 'Enter your PIN.');
  if (Date.now() - s.lastMs > IDLE_MS) { sessions.delete(key); throw new DepositAppError(401, 'pin_first', 'Enter your PIN again.'); }
  s.lastMs = Date.now();
  return { userId: phone.userId, name: phone.name };
}

export function lockSession(session: unknown): void {
  if (typeof session === 'string') sessions.delete(sha(session));
}

/** For tests. */
export function resetDepositAppSessions(): void { sessions.clear(); }
