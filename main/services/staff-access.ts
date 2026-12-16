/**
 * BackStreet Riverside: Office → Staff access (owner only).
 *
 * - One card per staff member with a till login. The owner switches on which phone apps each person
 *   may use. The switches ARE the till permissions (Purchasing = purchasing.*, Payables =
 *   payables.manage), so a switch and the server's own checks can never disagree.
 * - "Make setup code": one code per person, works ONCE, for that person only, and expires after a
 *   few days (the owner chooses 1–7). Making a new one cancels the old one. Only its hash is kept.
 *   phone apps (Purchasing, Payables, Events, Staff pay, Deposit) for them. 5 wrong PINs cancel the code.
 *   phone apps (Purchasing and Payables) for them. 5 wrong PINs cancel the code.
 * - After that the existing phone checks apply on every request (services/purchasing-phone.ts,
 *   payables-phone.ts, server.ts): switching an app off takes effect at once; "Remove phone" removes
 *   it from every app.
 * - Not here: the Office (owner only), the POS phone (shop card + open shift + shop Wi-Fi, on purpose),
 *   Events (the event coordinator's app) and Staff pay use the Payables phone approval, each with its own switch.
 * - Shared logins that are not a person (e.g. a shared void-approval PIN) can be hidden here. Hidden
 *   ones get no setup codes and no phones; they stay on the Staff page so their PIN can still change.
 */
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import bcrypt from 'bcryptjs';
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { hasPermission } from './authorization';
import * as buy from './purchasing-phone';
import * as pay from './payables-phone';
import * as dep from './deposit-app';
import { cardMatches, getCard } from './phone-access';
import * as mini from './mini-register';

type Db = ReturnType<typeof getDatabase>;

export class StaffAccessError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

export type AppKey = 'purchasing' | 'payables' | 'phone' | 'events' | 'talentpay' | 'staffpay' | 'deposit' | 'register';
interface AppDef { key: AppKey; name: string; available: boolean; note?: string; path?: string; tokenKey?: string; on?: string[]; any?: string[] }

/** In card order. Only "available" ones can be switched and joined with a setup code. */
export const APPS: AppDef[] = [
  { key: 'purchasing', name: 'Purchasing', available: true, path: '/purchasing', tokenKey: 'backstreet.buyPhone', on: ['purchasing.order'], any: ['purchasing.order', 'purchasing.receive', 'purchasing.vendors.manage'] },
  { key: 'payables', name: 'Payables', available: true, path: '/payables-app', tokenKey: 'backstreet.payPhone', on: ['payables.manage'], any: ['payables.manage'] },
  { key: 'events', name: 'Events', available: true, path: '/events-app', tokenKey: 'backstreet.payPhone', on: ['events.manage'], any: ['events.manage'] },
  { key: 'talentpay', name: 'Payroll: talent and events', available: true, path: '/payables-app?tab=talent', tokenKey: 'backstreet.payPhone', on: ['events.pay'], any: ['events.pay'] },
  { key: 'staffpay', name: 'Payroll: staff', available: true, path: '/payables-app?tab=staff', tokenKey: 'backstreet.payPhone', on: ['staff.pay'], any: ['staff.pay'] },
  // Bank deposits: the Deposit app (deposit-app.ts) with its own phone token, joined with the same code.
  { key: 'deposit', name: 'Deposit', available: true, path: '/deposit', tokenKey: 'backstreet.depositPhone', on: ['cash.bank-deposits'], any: ['cash.bank-deposits'] },
  // POS on phone: the setup code also gives the phone the shop card, so no card to scan. Each shift the
  // cashier or a manager still lets the phone in, it only works on the shop Wi-Fi, and only for people
  // with this switch on (pos.phone, checked when the waiter types their PIN on the phone).
  { key: 'phone', name: 'POS on phone', available: true, path: '/phone', tokenKey: 'flo.phoneCard', on: ['pos.phone'], any: ['pos.phone'], note: 'Each shift: the cashier lets the phone in, on the shop Wi-Fi' },
];
const AVAILABLE = APPS.filter((a) => a.available);

/* ── The Register iPad: a shop device on the same list, with its own card ──
 * It is the till's "Register iPad" staff account (no PIN of its own). Its card has one switch, the
 * Register iPad app (all its devices on or off). Same setup code; on the iPad a manager (or the
 * owner) types their PIN once to approve it. Remove device cuts every Register iPad off at once. */
const DEVICE_ID = mini.MINI_DEVICE_USER_ID;
const REGISTER_APP: AppDef = { key: 'register', name: 'Register iPad', available: true, path: '/mini.html', tokenKey: 'bs_register_device_token', note: 'Tables, print bill, add best-sellers' };
const isDevice = (id: unknown) => id === DEVICE_ID;
const deviceApps = () => (mini.registerEnabled() ? [REGISTER_APP.name] : []);

export const MIN_DAYS = 1;
export const MAX_DAYS = 7;
export const MAX_WRONG_PINS = 5;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const ready = new WeakSet<object>();
function table(db: Db): Db {
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff_setup_codes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        expires_ms INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        used_at TEXT,
        cancelled_at TEXT,
        wrong_pins INTEGER NOT NULL DEFAULT 0,
        phone_label TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_staff_setup_codes_user ON staff_setup_codes(user_id);
    `);
    ready.add(db);
  }
  return db;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
export function normaliseCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}
const pretty = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

interface Person { id: string; name: string; role: string; is_active: number; pin_hash: string | null; email: string | null }
function person(userId: string): Person | undefined {
  return getDatabase().prepare('SELECT id, name, role, is_active, pin_hash, email FROM users WHERE id = ?').get(userId) as Person | undefined;
}
/** Real people with a till login, the owner too (her phone gets the apps, never the Office); not device accounts. */
function isStaff(p: Person | undefined): p is Person {
  return !!p && p.is_active === 1 && !String(p.email || '').endsWith('@device.local') && p.id !== 'staff-phone';
}
const HIDDEN = 'staff_access_hidden';
export function hiddenIds(): Set<string> {
  try { const v = JSON.parse(getSettingValue(HIDDEN) || '[]'); return new Set(Array.isArray(v) ? v.map(String) : []); } catch { return new Set(); }
}
function appOn(userId: string, app: AppDef): boolean {
  return !!app.any?.some((perm) => hasPermission(userId, perm as never));
}

interface CodeRow { id: string; user_id: string; code_hash: string; expires_ms: number; created_by_name: string; created_at: string; used_at: string | null; cancelled_at: string | null; wrong_pins: number }
function liveCodeOf(db: Db, userId: string): CodeRow | undefined {
  return db.prepare('SELECT * FROM staff_setup_codes WHERE user_id = ? AND used_at IS NULL AND cancelled_at IS NULL AND expires_ms > ? ORDER BY created_at DESC LIMIT 1').get(userId, Date.now()) as CodeRow | undefined;
}
function lastUsedCodeOf(db: Db, userId: string): CodeRow | undefined {
  return db.prepare('SELECT * FROM staff_setup_codes WHERE user_id = ? AND used_at IS NOT NULL ORDER BY used_at DESC LIMIT 1').get(userId) as CodeRow | undefined;
}

export interface PhoneGroup { label: string; joinedAt: string; lastUsedAt: string | null; apps: string[] }
/** This person's own phones, one line per phone (a phone joined with a setup code is in several apps). */
function phonesOf(userId: string): PhoneGroup[] {
  const groups = new Map<string, PhoneGroup>();
  const add = (app: string, rows: { label: string; createdAt: string; lastUsedAt: string | null }[]) => {
    for (const r of rows) {
      const key = `${r.label}|${String(r.createdAt).slice(0, 16)}`;
      const g = groups.get(key) ?? { label: r.label, joinedAt: r.createdAt, lastUsedAt: null, apps: [] };
      g.apps.push(app);
      if (r.lastUsedAt && (!g.lastUsedAt || r.lastUsedAt > g.lastUsedAt)) g.lastUsedAt = r.lastUsedAt;
      groups.set(key, g);
    }
  };
  add('Purchasing', buy.phonesOf(userId));
  add('Payables', pay.phonesOf(userId));
  add('Deposit', dep.phonesOf(userId));
  return [...groups.values()].sort((a, b) => String(b.joinedAt).localeCompare(String(a.joinedAt)));
}

export interface StaffCard {
  id: string; name: string; role: string; hasPin: boolean;
  apps: { key: AppKey; name: string; available: boolean; on: boolean; note: string | null }[];
  code: { createdAt: string; expiresMs: number; createdBy: string } | null;
  lastJoinedAt: string | null;
  phones: PhoneGroup[];
  /** The Register iPad card (a shop device, approved with a manager PIN on the device). */
  device?: boolean;
}

export function staffAccessPage(): { staff: StaffCard[]; hidden: { id: string; name: string; role: string }[]; days: { min: number; max: number } } {
  const db = table(getDatabase());
  const rows = db.prepare('SELECT id, name, role, is_active, pin_hash, email FROM users WHERE is_active = 1 ORDER BY name COLLATE NOCASE').all() as Person[];
  const hidden = hiddenIds();
  const staff = rows.filter(isStaff).filter((p) => !hidden.has(p.id)).map((p) => {
    const code = liveCodeOf(db, p.id);
    return {
      id: p.id, name: p.name, role: p.role, hasPin: !!p.pin_hash,
      apps: APPS.map((a) => ({ key: a.key, name: a.name, available: a.available, on: a.available ? appOn(p.id, a) : false, note: a.note ?? null })),
      code: code ? { createdAt: code.created_at, expiresMs: code.expires_ms, createdBy: code.created_by_name } : null,
      lastJoinedAt: lastUsedCodeOf(db, p.id)?.used_at ?? null,
      phones: phonesOf(p.id),
    };
  });
  const hiddenList = rows.filter(isStaff).filter((p) => hidden.has(p.id)).map((p) => ({ id: p.id, name: p.name, role: p.role }));
  mini.ensureDeviceUser(db);
  const code = liveCodeOf(db, DEVICE_ID);
  const device: StaffCard = {
    id: DEVICE_ID, name: 'Register iPad', role: 'device', hasPin: true, device: true,
    apps: [{ key: 'register', name: REGISTER_APP.name, available: true, on: mini.registerEnabled(), note: REGISTER_APP.note ?? null }],
    code: code ? { createdAt: code.created_at, expiresMs: code.expires_ms, createdBy: code.created_by_name } : null,
    lastJoinedAt: lastUsedCodeOf(db, DEVICE_ID)?.used_at ?? null,
    phones: mini.listDevices().map((d) => ({ label: d.name, joinedAt: d.created_at, lastUsedAt: d.last_seen_at, apps: [REGISTER_APP.name] }))
      .sort((a, b) => String(b.joinedAt).localeCompare(String(a.joinedAt))),
  };
  return { staff: [device, ...staff], hidden: hiddenList, days: { min: MIN_DAYS, max: MAX_DAYS } };
}

function staffOrFail(userId: unknown): Person {
  const p = typeof userId === 'string' ? person(userId) : undefined;
  if (!isStaff(p)) throw new StaffAccessError(404, 'not_staff', 'That person is not on the staff list.');
  return p;
}

/** Turn one app on or off for one person (writes their till permissions). */
export function setApp(userId: unknown, appKey: unknown, on: unknown, actorId: string): void {
  if (isDevice(userId)) {
    if (appKey !== 'register') throw new StaffAccessError(400, 'bad_app', 'The Register iPad only has the Register iPad switch.');
    if (typeof on !== 'boolean') throw new StaffAccessError(400, 'bad_switch', 'On or off?');
    mini.setRegisterEnabled(on);
    return;
  }
  const p = staffOrFail(userId);
  const app = AVAILABLE.find((a) => a.key === appKey);
  if (!app) throw new StaffAccessError(400, 'bad_app', 'That app cannot be switched here yet.');
  if (typeof on !== 'boolean') throw new StaffAccessError(400, 'bad_switch', 'On or off?');
  const db = getDatabase();
  const t = now();
  withTxn(() => {
    if (on) {
      // Clear any "off" left from before, then allow what the app needs.
      const del = db.prepare('DELETE FROM user_permission_overrides WHERE user_id = ? AND permission_id = ?');
      for (const perm of app.any ?? []) del.run(p.id, perm);
      for (const perm of app.on ?? []) {
        db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at)
          VALUES (?, ?, 'allow', ?, ?, ?) ON CONFLICT(user_id, permission_id) DO UPDATE SET effect = 'allow', updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
          .run(p.id, perm, actorId, t, t);
      }
    } else {
      for (const perm of app.any ?? []) {
        db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at)
          VALUES (?, ?, 'deny', ?, ?, ?) ON CONFLICT(user_id, permission_id) DO UPDATE SET effect = 'deny', updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
          .run(p.id, perm, actorId, t, t);
      }
    }
  });
}

/** Hide a shared login (not a person) from this page: cancels its setup code and removes its phones.
 *  Nothing else changes: it stays on the Staff page with its PIN and till permissions. */
export function setHidden(userId: unknown, hide: unknown): void {
  const p = staffOrFail(userId);
  if (typeof hide !== 'boolean') throw new StaffAccessError(400, 'bad_switch', 'Hide or show?');
  const ids = hiddenIds();
  if (hide) { ids.add(p.id); removePhones(p.id); } else ids.delete(p.id);
  upsertSettings({ [HIDDEN]: JSON.stringify([...ids]) });
}

export interface MadeCode { userId: string; name: string; apps: string[]; code: string; link: string; expiresMs: number; device?: boolean }

/** One code per chosen person (cancels their older unused code). Skips people who can't join yet. */
export function makeCodes(userIds: unknown, rawDays: unknown, actor: { id: string; name: string }, origin: string): { made: MadeCode[]; skipped: { userId: string; name: string; reason: string }[] } {
  if (!Array.isArray(userIds) || userIds.length === 0 || userIds.length > 60) throw new StaffAccessError(400, 'bad_people', 'Choose who needs a code.');
  const days = Number(rawDays);
  if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) throw new StaffAccessError(400, 'bad_days', `Codes last ${MIN_DAYS} to ${MAX_DAYS} days.`);
  const db = table(getDatabase());
  const made: MadeCode[] = [];
  const skipped: { userId: string; name: string; reason: string }[] = [];
  const expiresMs = Date.now() + days * 24 * 60 * 60 * 1000;
  withTxn(() => {
    for (const id of [...new Set(userIds)]) {
      if (isDevice(id)) {
        if (!mini.registerEnabled()) { skipped.push({ userId: DEVICE_ID, name: 'Register iPad', reason: 'Switch on Register iPad first' }); continue; }
        mini.ensureDeviceUser(db);
        let dcode = '';
        for (let i = 0; i < 8; i += 1) dcode += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
        db.prepare('UPDATE staff_setup_codes SET cancelled_at = ? WHERE user_id = ? AND used_at IS NULL AND cancelled_at IS NULL').run(now(), DEVICE_ID);
        db.prepare(`INSERT INTO staff_setup_codes (id, user_id, code_hash, expires_ms, created_by, created_by_name, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), DEVICE_ID, sha(dcode), expiresMs, actor.id, actor.name, now());
        made.push({ userId: DEVICE_ID, name: 'Register iPad', apps: deviceApps(), code: pretty(dcode), link: `${origin}/join#join=${dcode}`, expiresMs, device: true });
        continue;
      }
      const p = typeof id === 'string' ? person(id) : undefined;
      if (!isStaff(p)) { skipped.push({ userId: String(id), name: '—', reason: 'Not on the staff list' }); continue; }
      if (hiddenIds().has(p.id)) { skipped.push({ userId: p.id, name: p.name, reason: 'Hidden (shared login)' }); continue; }
      if (!p.pin_hash) { skipped.push({ userId: p.id, name: p.name, reason: 'Needs a till PIN first' }); continue; }
      const apps = AVAILABLE.filter((a) => appOn(p.id, a)).map((a) => a.name);
      if (apps.length === 0) { skipped.push({ userId: p.id, name: p.name, reason: 'Switch on an app first' }); continue; }
      let code = '';
      for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      db.prepare('UPDATE staff_setup_codes SET cancelled_at = ? WHERE user_id = ? AND used_at IS NULL AND cancelled_at IS NULL').run(now(), p.id);
      db.prepare(`INSERT INTO staff_setup_codes (id, user_id, code_hash, expires_ms, created_by, created_by_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), p.id, sha(code), expiresMs, actor.id, actor.name, now());
      made.push({ userId: p.id, name: p.name, apps, code: pretty(code), link: `${origin}/join#join=${code}`, expiresMs });
    }
  });
  return { made, skipped };
}

export function cancelCode(userId: unknown): void {
  const id = isDevice(userId) ? DEVICE_ID : staffOrFail(userId).id;
  table(getDatabase()).prepare('UPDATE staff_setup_codes SET cancelled_at = ? WHERE user_id = ? AND used_at IS NULL AND cancelled_at IS NULL').run(now(), id);
}

/** Removes all of this person's own phones from every app, and cancels their unused code. */
export function removePhones(userId: unknown): number {
  if (isDevice(userId)) { cancelCode(DEVICE_ID); return mini.removeAllDevices(); }
  const p = staffOrFail(userId);
  cancelCode(p.id);
  return buy.removePhonesOf(p.id) + pay.removePhonesOf(p.id) + dep.removePhonesOf(p.id);
}

/* ── The phone side (no login: the code and the person's PIN are the check) ── */

function findLive(rawCode: unknown): CodeRow {
  const code = normaliseCode(rawCode);
  const bad = new StaffAccessError(400, 'bad_code', 'That code is not right, was already used or has expired. Ask the owner for a new one.');
  if (code.length !== 8) throw bad;
  const hash = sha(code);
  const db = table(getDatabase());
  const row = db.prepare('SELECT * FROM staff_setup_codes WHERE code_hash = ?').get(hash) as CodeRow | undefined;
  if (!row || !sameHash(row.code_hash, hash) || row.used_at || row.cancelled_at || row.expires_ms <= Date.now()) throw bad;
  return row;
}

/** Before the PIN: whose code this is, so the phone can say "Hi Bobo". */
export function peek(rawCode: unknown): { name: string; apps: string[]; expiresMs: number; device?: boolean } {
  const row = findLive(rawCode);
  if (isDevice(row.user_id)) {
    if (!mini.registerEnabled()) throw new StaffAccessError(400, 'bad_code', 'The Register iPad is switched off. Ask the owner.');
    return { name: 'Register iPad', apps: deviceApps(), expiresMs: row.expires_ms, device: true };
  }
  const p = person(row.user_id);
  if (!isStaff(p) || !p.pin_hash || hiddenIds().has(p.id)) throw new StaffAccessError(400, 'bad_code', 'This code cannot be used. Ask the owner for a new one.');
  return { name: p.name, apps: AVAILABLE.filter((a) => appOn(p.id, a)).map((a) => a.name), expiresMs: row.expires_ms };
}

/** The code + that person's own PIN → the phone joins the phone apps for them. The code is then used up. */
/** A manager's or the owner's PIN (to approve a shop device). Returns who, or null. */
async function managerByPin(pin: string): Promise<Person | null> {
  const rows = getDatabase().prepare(`SELECT id, name, role, is_active, pin_hash, email FROM users
    WHERE is_active = 1 AND role IN ('owner', 'manager') AND pin_hash IS NOT NULL AND pin_hash != ''`).all() as Person[];
  for (const r of rows) {
    if (!isStaff(r) || !r.pin_hash) continue;
    if (await bcrypt.compare(pin, r.pin_hash)) return r;
  }
  return null;
}

async function wrongPin(db: Db, row: CodeRow, forDevice: boolean): Promise<never> {
  const tries = withTxn(() => {
    db.prepare('UPDATE staff_setup_codes SET wrong_pins = wrong_pins + 1 WHERE id = ?').run(row.id);
    const n = (db.prepare('SELECT wrong_pins FROM staff_setup_codes WHERE id = ?').get(row.id) as { wrong_pins: number }).wrong_pins;
    if (n >= MAX_WRONG_PINS) db.prepare('UPDATE staff_setup_codes SET cancelled_at = ? WHERE id = ?').run(now(), row.id);
    return n;
  });
  if (tries >= MAX_WRONG_PINS) throw new StaffAccessError(401, 'code_cancelled', 'Too many wrong PINs. This code no longer works; ask the owner for a new one.');
  throw new StaffAccessError(401, 'wrong_pin', `${forDevice ? 'Not a manager PIN' : 'Wrong PIN'}. ${MAX_WRONG_PINS - tries} tries left.`);
}

export async function redeem(rawCode: unknown, pin: unknown, rawLabel: unknown): Promise<{ name: string; tokens: Partial<Record<AppKey, string>>; apps: AppKey[]; approvedBy?: string }> {
  const row = findLive(rawCode);
  if (isDevice(row.user_id)) {
    if (!mini.registerEnabled()) throw new StaffAccessError(400, 'bad_code', 'The Register iPad is switched off. Ask the owner.');
    if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) throw new StaffAccessError(400, 'bad_pin', 'A manager types their PIN.');
    const db = table(getDatabase());
    const approver = await managerByPin(pin);
    if (!approver) return wrongPin(db, row, true);
    const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Register iPad';
    const won = db.prepare('UPDATE staff_setup_codes SET used_at = ?, phone_label = ? WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL')
      .run(now(), `${label} · approved by ${approver.name}`.slice(0, 80), row.id).changes === 1;
    if (!won) throw new StaffAccessError(400, 'bad_code', 'That code was just used. Ask the owner for a new one.');
    const { token } = mini.createDevice(label);
    return { name: 'Register iPad', tokens: { register: token }, apps: ['register'], approvedBy: approver.name };
  }
  const p = person(row.user_id);
  if (!isStaff(p) || !p.pin_hash || hiddenIds().has(p.id)) throw new StaffAccessError(400, 'bad_code', 'This code cannot be used. Ask the owner for a new one.');
  if (typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) throw new StaffAccessError(400, 'bad_pin', 'Type your PIN.');
  const db = table(getDatabase());
  if (!(await bcrypt.compare(pin, p.pin_hash))) return wrongPin(db, row, false);
  const label = String(rawLabel ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || `${p.name}'s phone`;
  // Use the code up first (only one phone can win it), then join the apps.
  const won = db.prepare('UPDATE staff_setup_codes SET used_at = ?, phone_label = ? WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL')
    .run(now(), label, row.id).changes === 1;
  if (!won) throw new StaffAccessError(400, 'bad_code', 'That code was just used. Ask the owner for a new one.');
  const by = `Setup code (${row.created_by_name || 'owner'})`;
  // Joined to every phone app; what opens is decided by the switches on every request, so switching
  // an app on later needs no new code.
  const tokens: Partial<Record<AppKey, string>> = {
    purchasing: buy.enrollForPerson(p.id, label, by).token,
    payables: pay.enrollForPerson(p.id, label, by).token,
    deposit: dep.enrollForPerson(p.id, label, by).token,
  };
  // The shop card for POS on phone, only for people allowed to use it.
  if (hasPermission(p.id, 'pos.phone' as never)) tokens.phone = getCard().secret;
  return { name: p.name, tokens, apps: AVAILABLE.filter((a) => appOn(p.id, a)).map((a) => a.key) };
}

/** Which phone apps this phone may open right now (for the BackStreet Riverside folder). */
export function myApps(rawTokens: unknown): AppKey[] {
  const tokens = (rawTokens && typeof rawTokens === 'object' ? rawTokens : {}) as Record<string, unknown>;
  const out: AppKey[] = [];
  if (typeof tokens.purchasing === 'string' && buy.deviceCanOpen(tokens.purchasing)) out.push('purchasing');
  if (typeof tokens.payables === 'string' && pay.deviceCanOpen(tokens.payables, 'payables.manage')) out.push('payables');
  // Staff pay rides on the Payables phone (same phone approval, its own switch).
  if (typeof tokens.payables === 'string' && pay.deviceCanOpen(tokens.payables, 'staff.pay')) out.push('staffpay');
  // Events also rides on the Payables phone approval, with its own switch (events · manage).
  if (typeof tokens.payables === 'string' && pay.deviceCanOpen(tokens.payables, 'events.manage')) out.push('events');
  // Talent pay (paying the acts) rides on it too, with its own switch (events · pay).
  if (typeof tokens.payables === 'string' && pay.deviceCanOpen(tokens.payables, 'events.pay')) out.push('talentpay');
  if (typeof tokens.deposit === 'string' && dep.deviceCanOpen(tokens.deposit)) out.push('deposit');
  // POS on phone: the phone holds the current shop card (the per-shift approval happens on the phone).
  if (typeof tokens.phone === 'string' && cardMatches(tokens.phone)) out.push('phone');
  if (typeof tokens.register === 'string' && mini.registerEnabled() && mini.authenticateDevice(tokens.register)) out.push('register');
  return out;
}
