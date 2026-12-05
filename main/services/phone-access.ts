/**
 * BackStreet: staff phones get into the phone POS with the printed QR card, never an email.
 *
 * - The card holds a long random key (one per restaurant). A manager can change it at any time;
 *   the old card then stops working and every phone using it is logged out.
 * - Scanning the card is not enough: the cashier (whoever opened the shift) or a manager types
 *   their PIN on the phone to let it in. Then the waiter unlocks with their own PIN as on the till.
 * - A phone only works while that shift is open, and only from the same network as the till
 *   (the restaurant Wi-Fi, or the hotspot the till switched to).
 * - A phone can only use the POS screens (see PHONE_ALLOWED in this file).
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDatabase, now } from '../db';
import { getJWTSecret } from '../security/jwt-secret';
import { hasPermission } from './authorization';

type Db = ReturnType<typeof getDatabase>;

export const PHONE_ACCOUNT_ID = 'staff-phone';
export const PHONE_TOKEN_HOURS = 16;
/** How long after the till's last request a phone on the same network still counts as "with the till". */
export const TILL_SEEN_WINDOW_MS = 30 * 60 * 1000;

export class PhoneAccessError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

// ── Tables ────────────────────────────────────────────────────────────────

const ready = new WeakSet<object>();

function ensureTables(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS phone_access_card (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      secret TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      changed_at TEXT NOT NULL,
      changed_by TEXT
    );
    CREATE TABLE IF NOT EXISTS phone_links (
      id TEXT PRIMARY KEY,
      cash_session_id INTEGER NOT NULL,
      card_version INTEGER NOT NULL,
      approved_by TEXT NOT NULL,
      approved_by_name TEXT NOT NULL DEFAULT '',
      source_ip TEXT,
      created_at TEXT NOT NULL,
      ended_at TEXT,
      end_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_phone_links_session ON phone_links(cash_session_id);
  `);
  ready.add(db);
}

// ── The card ──────────────────────────────────────────────────────────────

type Card = { secret: string; version: number; changed_at: string; changed_by: string | null };

export function getCard(db: Db = getDatabase()): Card {
  ensureTables(db);
  let card = db.prepare('SELECT secret, version, changed_at, changed_by FROM phone_access_card WHERE id = 1').get() as Card | undefined;
  if (!card) {
    db.prepare('INSERT INTO phone_access_card (id, secret, version, changed_at, changed_by) VALUES (1, ?, 1, ?, NULL)')
      .run(newSecret(), now());
    card = db.prepare('SELECT secret, version, changed_at, changed_by FROM phone_access_card WHERE id = 1').get() as Card;
  }
  return card;
}

function newSecret(): string {
  return randomBytes(24).toString('base64url');
}

/** A new card: the old one stops working and every phone is logged out. */
export function changeCard(userId: string, db: Db = getDatabase()): Card {
  const card = getCard(db);
  const timestamp = now();
  db.transaction(() => {
    db.prepare('UPDATE phone_access_card SET secret = ?, version = ?, changed_at = ?, changed_by = ? WHERE id = 1')
      .run(newSecret(), card.version + 1, timestamp, userId);
    db.prepare(`UPDATE phone_links SET ended_at = ?, end_reason = 'new_card' WHERE ended_at IS NULL`).run(timestamp);
  })();
  return getCard(db);
}

export function cardMatches(key: unknown, db: Db = getDatabase()): Card | null {
  if (typeof key !== 'string' || key.length < 20 || key.length > 100) return null;
  const card = getCard(db);
  const a = Buffer.from(key);
  const b = Buffer.from(card.secret);
  return a.length === b.length && timingSafeEqual(a, b) ? card : null;
}

// ── Same network as the till ──────────────────────────────────────────────

const tillAddresses = new Map<string, number>();

export function normalizeIp(ip: unknown): string {
  const value = String(ip || '').trim().toLowerCase();
  return value.startsWith('::ffff:') && value.includes('.') ? value.slice(7) : value;
}

function isIPv4(ip: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
}

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function ipv6Prefix64(ip: string): string | null {
  if (!ip.includes(':')) return null;
  const [head, tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  if (!ip.includes('::') && left.length !== 8) return null;
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * Two addresses are "the same network" when they are the same public IPv4 address (everyone on one
 * Wi-Fi or hotspot shares it), the same local /24 (a POS run inside the restaurant), or the same
 * IPv6 /64 (one home or shop network).
 */
export function sameNetwork(a: string, b: string): boolean {
  const x = normalizeIp(a);
  const y = normalizeIp(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (isIPv4(x) && isIPv4(y)) {
    return isPrivateIPv4(x) && isPrivateIPv4(y) && x.split('.').slice(0, 3).join('.') === y.split('.').slice(0, 3).join('.');
  }
  const px = ipv6Prefix64(x);
  return px !== null && px === ipv6Prefix64(y);
}

/** Called for requests from the till (a staff PIN session that is not a phone) and the Register iPad. */
export function noteTillAddress(ip: unknown, at = Date.now()): void {
  const value = normalizeIp(ip);
  if (!value) return;
  tillAddresses.set(value, at);
  if (tillAddresses.size > 50) {
    for (const [address, seen] of tillAddresses) if (at - seen > TILL_SEEN_WINDOW_MS) tillAddresses.delete(address);
  }
}

export function onTillNetwork(ip: unknown, at = Date.now()): boolean {
  const value = normalizeIp(ip);
  for (const [address, seen] of tillAddresses) {
    if (at - seen <= TILL_SEEN_WINDOW_MS && sameNetwork(value, address)) return true;
  }
  return false;
}

export function resetTillAddressesForTests(): void {
  tillAddresses.clear();
}

// ── Shift ─────────────────────────────────────────────────────────────────

type OpenShift = { id: number; opened_by: string };

function openShift(db: Db): OpenShift | null {
  return (db.prepare(`SELECT id, opened_by FROM cash_sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1`).get() as OpenShift | undefined) ?? null;
}

// ── Letting a phone in ────────────────────────────────────────────────────

/** Before the cashier's PIN: is the card good, is a shift open, is the phone with the till? */
export function checkCard(key: unknown, ip: unknown, db: Db = getDatabase()): { shift_open: true } {
  if (!cardMatches(key, db)) {
    throw new PhoneAccessError(403, 'card_invalid', 'This card no longer works. Ask the manager for the new card.');
  }
  if (!openShift(db)) {
    throw new PhoneAccessError(409, 'no_shift', 'No shift is open. The cashier must open the shift on the till first.');
  }
  if (!onTillNetwork(ip)) {
    throw new PhoneAccessError(403, 'wrong_network', 'Connect this phone to the same Wi-Fi as the till, then try again.');
  }
  return { shift_open: true };
}

/**
 * The phone itself (before a waiter's PIN) is a 'cashier' account so the POS screen opens; it can only
 * read until a waiter unlocks it, and phoneRequestProblem keeps every phone off the cash screens.
 */
export function ensurePhoneUser(db: Db = getDatabase()): string {
  const timestamp = now();
  const existing = db.prepare('SELECT id, is_active FROM users WHERE id = ?').get(PHONE_ACCOUNT_ID) as { id: string; is_active: number } | undefined;
  if (!existing) {
    db.prepare(`
      INSERT INTO users (id, name, email, password, role, pin, pin_hash, is_active, created_at, updated_at)
      VALUES (?, 'Staff phone', 'staff-phone@device.local', ?, 'cashier', NULL, NULL, 1, ?, ?)
    `).run(PHONE_ACCOUNT_ID, `!device-only:${randomBytes(24).toString('hex')}`, timestamp, timestamp);
  } else if (!existing.is_active) {
    db.prepare('UPDATE users SET is_active = 1, updated_at = ? WHERE id = ?').run(timestamp, PHONE_ACCOUNT_ID);
  }
  return PHONE_ACCOUNT_ID;
}

function isFourDigits(value: unknown): value is string {
  return typeof value === 'string' && value.length === 4 && [...value].every((c) => c >= '0' && c <= '9');
}

/** The cashier (or a manager) types their PIN on the phone. Returns the phone's login. */
export async function approvePhone(input: { key: unknown; pin: unknown; ip: unknown }, db: Db = getDatabase()) {
  checkCard(input.key, input.ip, db);
  if (!isFourDigits(input.pin)) {
    throw new PhoneAccessError(400, 'pin_required', 'Four-digit PIN required');
  }
  const users = db.prepare(
    'SELECT id, name, pin_hash FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL'
  ).all() as Array<{ id: string; name: string; pin_hash: string }>;
  let matched: (typeof users)[number] | null = null;
  for (const user of users) {
    if (await bcrypt.compare(input.pin, user.pin_hash)) {
      if (matched) throw new PhoneAccessError(409, 'pin_not_unique', 'PIN is not unique. Contact the manager.');
      matched = user;
    }
  }
  if (!matched) throw new PhoneAccessError(401, 'pin_wrong', 'Wrong PIN');
  const shift = openShift(db);
  if (!shift) throw new PhoneAccessError(409, 'no_shift', 'No shift is open. The cashier must open the shift on the till first.');
  if (shift.opened_by !== matched.id && !hasPermission(matched.id, 'settings.manage')) {
    throw new PhoneAccessError(403, 'not_cashier', 'Only the cashier on shift or a manager can let a phone in.');
  }
  const card = getCard(db);
  const linkId = randomUUID();
  db.prepare(`
    INSERT INTO phone_links (id, cash_session_id, card_version, approved_by, approved_by_name, source_ip, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(linkId, shift.id, card.version, matched.id, matched.name, normalizeIp(input.ip) || null, now());
  ensurePhoneUser(db);
  const accessToken = jwt.sign(
    { userId: PHONE_ACCOUNT_ID, email: null, role: 'cashier', tenantId: 1, phoneLink: linkId, jti: randomUUID() },
    getJWTSecret(),
    { expiresIn: `${PHONE_TOKEN_HOURS}h` },
  );
  return { access_token: accessToken, approved_by: matched.name };
}

/**
 * Checked on every request from a phone. Null when the phone may go on; otherwise why not.
 * A finished shift or a new card ends the link for good; being off the till's network does not
 * (the phone works again once it is back on the Wi-Fi).
 */
export function phoneLinkProblem(linkId: unknown, ip: unknown, db: Db = getDatabase()): PhoneAccessError | null {
  ensureTables(db);
  if (typeof linkId !== 'string' || !linkId) return ended();
  const link = db.prepare('SELECT cash_session_id, card_version, ended_at FROM phone_links WHERE id = ?')
    .get(linkId) as { cash_session_id: number; card_version: number; ended_at: string | null } | undefined;
  if (!link || link.ended_at) return ended();
  const shift = openShift(db);
  if (!shift || shift.id !== link.cash_session_id) {
    db.prepare(`UPDATE phone_links SET ended_at = ?, end_reason = 'shift_closed' WHERE id = ?`).run(now(), linkId);
    return ended('The shift has closed. Ask the cashier to let this phone in again.');
  }
  if (getCard(db).version !== link.card_version) {
    db.prepare(`UPDATE phone_links SET ended_at = ?, end_reason = 'new_card' WHERE id = ?`).run(now(), linkId);
    return ended('The manager made a new card. Scan the new card.');
  }
  if (!onTillNetwork(ip)) {
    return new PhoneAccessError(401, 'phone_wrong_network', 'This phone is not on the same Wi-Fi as the till.');
  }
  return null;
}

function ended(message = 'This phone has been logged out. Ask the cashier to let it in again.'): PhoneAccessError {
  return new PhoneAccessError(401, 'phone_link_ended', message);
}

/** Phones let in during the current shift, for the manager's screen. */
export function currentShiftPhones(db: Db = getDatabase()) {
  ensureTables(db);
  const shift = openShift(db);
  if (!shift) return [];
  return db.prepare(`
    SELECT id, approved_by_name, created_at, ended_at, end_reason FROM phone_links
    WHERE cash_session_id = ? ORDER BY created_at
  `).all(shift.id);
}

// ── What a phone may do ───────────────────────────────────────────────────
//
// An exact list of the requests the phone POS makes (taking orders, tables, bills and payments).
// Everything else is refused for phones, whatever PIN is on them: no settings changes, staff,
// permissions, customers (their phone numbers stay on the till), cash, shifts, reports or refunds.

type Rule = { methods: string[]; path: RegExp; needsStaffPin: boolean };

const READ = ['GET', 'HEAD'];
const ID = '[A-Za-z0-9_-]+';
/** Settings the POS screen reads (shop name, discounts, printing switches, theme, exchange rate). */
const POS_SETTINGS = ['business', 'discount', 'loyalty', 'kds_enabled', 'kot_printing_enabled', 'split_checks_enabled', 'theme_mode', 'usd_khr_exchange_rate'];

const PHONE_RULES: Rule[] = [
  // The menu and the shop.
  { methods: READ, path: /^\/api\/(products|categories|special-items|special-prices|payment-methods)$/, needsStaffPin: false },
  { methods: READ, path: /^\/api\/products\/popularity$/, needsStaffPin: false },
  { methods: READ, path: new RegExp(`^/api/settings/(${POS_SETTINGS.join('|')})$`), needsStaffPin: false },
  { methods: READ, path: /^\/api\/cash-sessions\/(gate|current)$/, needsStaffPin: false },
  { methods: READ, path: /^\/api\/printers\/runtime$/, needsStaffPin: false },
  { methods: READ, path: /^\/api\/phone-access\/status$/, needsStaffPin: false },
  { methods: READ, path: /^\/api\/item-approvals\/config$/, needsStaffPin: false },
  // Tables and orders.
  { methods: READ, path: new RegExp(`^/api/tables(/${ID})?$`), needsStaffPin: false },
  { methods: READ, path: new RegExp(`^/api/orders(/${ID})?$`), needsStaffPin: false },
  { methods: ['POST'], path: /^\/api\/orders$/, needsStaffPin: true },
  { methods: ['POST'], path: new RegExp(`^/api/orders/${ID}/(items|move-items)$`), needsStaffPin: true },
  { methods: ['PATCH'], path: new RegExp(`^/api/orders/${ID}/(status|discount|convert-to-takeaway)$`), needsStaffPin: true },
  { methods: ['PATCH'], path: new RegExp(`^/api/orders/${ID}/items/${ID}/(cancel|comp|discount|note|restore)$`), needsStaffPin: true },
  { methods: ['POST'], path: new RegExp(`^/api/tables/${ID}/move-order$`), needsStaffPin: true },
  { methods: ['POST'], path: /^\/api\/tax\/preview$/, needsStaffPin: true },
  // Voids that need a manager's approval.
  { methods: ['POST'], path: /^\/api\/item-approvals$/, needsStaffPin: true },
  { methods: [...READ, 'DELETE'], path: new RegExp(`^/api/item-approvals/${ID}$`), needsStaffPin: true },
  // Bills and payments.
  { methods: READ, path: new RegExp(`^/api/bills/(${ID}|order/${ID}|${ID}/print-history)$`), needsStaffPin: true },
  { methods: ['POST'], path: /^\/api\/bills\/generate$/, needsStaffPin: true },
  { methods: ['POST'], path: new RegExp(`^/api/bills/${ID}/(payment|payments|print|split-check|unsplit)$`), needsStaffPin: true },
  { methods: READ, path: new RegExp(`^/api/coupons/for-bill/${ID}$`), needsStaffPin: true },
  { methods: ['POST'], path: new RegExp(`^/api/coupons/for-bill/${ID}/(apply|remove)$`), needsStaffPin: true },
  { methods: ['POST'], path: /^\/api\/printers\/(print-bill|print-kot)$/, needsStaffPin: true },
  // The staff PIN screen itself.
  { methods: READ, path: /^\/api\/register-access\/status$/, needsStaffPin: false },
  { methods: ['POST'], path: /^\/api\/register-access\/(unlock|lock|activity)$/, needsStaffPin: false },
];

/** Null when a phone may make this request; otherwise the reason. */
export function phoneRequestProblem(method: string, path: string, withStaffPin: boolean): PhoneAccessError | null {
  const verb = method.toUpperCase();
  const rule = PHONE_RULES.find((r) => r.methods.includes(verb) && r.path.test(path));
  if (!rule) return new PhoneAccessError(403, 'phone_not_allowed', 'Not available on a phone. Use the till.');
  if (rule.needsStaffPin && !withStaffPin) return new PhoneAccessError(401, 'pin_first', 'Enter your staff PIN first.');
  return null;
}

