/**
 * BackStreet Riverside — Who we pay.
 *
 * One list of everyone the business pays apart from staff (Staff → Pay): landlord, EDC electricity,
 * water, internet, the accountant, services… and every vendor from Purchasing.
 *
 * A profile keeps: name, type, contact person, phone, Telegram, business address, notes, the payment
 * QR picture and the bank + name on it, their bank account, OUR customer number with them (EDC
 * customer/meter number), the names the bank writes for them on statements (for matching statement
 * lines later), and how they are paid (fixed monthly / changing monthly / per bill, due day, terms).
 *
 * Vendors stay in Purchasing (name, phone, contact…). Here they only get the payment extras (QR,
 * our customer number, statement names, their bank account), kept in the same table with vendor_id.
 *
 * Who: the `payables.manage` permission (owners by default; the owner allows Ly).
 */
import { getDatabase, now } from '../db';

type Db = ReturnType<typeof getDatabase>;

export class PayeeError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

export const PAYEE_KINDS: { code: string; label: string }[] = [
  { code: 'landlord', label: 'Landlord / rent' },
  { code: 'electricity', label: 'Electricity' },
  { code: 'water', label: 'Water' },
  { code: 'internet', label: 'Internet' },
  { code: 'phone', label: 'Phone' },
  { code: 'garbage', label: 'Garbage' },
  { code: 'service', label: 'Service / repairs' },
  { code: 'accountant', label: 'Accountant' },
  { code: 'software', label: 'Software' },
  { code: 'other', label: 'Other' },
  // Shown under "Owners and partners" on the Who we pay page.
  { code: 'owner', label: 'Owner / management fee' },
  { code: 'partners', label: 'Partner payouts' },
];
export const PAY_KINDS = ['fixed', 'monthly', 'per_bill'] as const;
export type PayKind = typeof PAY_KINDS[number];

const MAX_PHOTO_CHARS = 2_000_000;
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

const ready = new WeakSet<object>();
function ensureTable(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS payees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vendor_id TEXT UNIQUE,
      name TEXT,
      kind TEXT NOT NULL DEFAULT 'other',
      contact_name TEXT,
      phone TEXT,
      telegram TEXT,
      address TEXT,
      notes TEXT,
      qr_photo TEXT,
      qr_label TEXT,
      their_account TEXT,
      our_account_no TEXT,
      statement_names TEXT NOT NULL DEFAULT '[]',
      pay_kind TEXT NOT NULL DEFAULT 'per_bill',
      fixed_cents INTEGER,
      due_day INTEGER,
      terms_days INTEGER,
      removed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_name TEXT
    );
  `);
  ready.add(db);
}

export interface Actor { name: string }

export interface Payee {
  /** "p:12" for a payee, "v:<vendor id>" for a vendor from Purchasing. */
  key: string;
  source: 'payee' | 'vendor';
  name: string;
  kind: string;
  kindLabel: string;
  contactName: string | null;
  phone: string | null;
  telegram: string | null;
  address: string | null;
  notes: string | null;
  hasQr: boolean;
  qrLabel: string | null;
  theirAccount: string | null;
  ourAccountNo: string | null;
  statementNames: string[];
  payKind: PayKind;
  fixedCents: number | null;
  dueDay: number | null;
  termsDays: number | null;
}

function text(value: unknown, max: number): string | null {
  const v = String(value ?? '').replace(/\s+/g, ' ').trim();
  return v ? v.slice(0, max) : null;
}

/** How statement names are compared: upper case, no punctuation or masked digits, words sorted. */
export function statementKey(name: string): string {
  return String(name || '').toUpperCase().replace(/[.,;:()"'/-]/g, ' ').split(/\s+/)
    .filter((w) => w && !/[*]/.test(w)).sort().join(' ').slice(0, 120);
}

function cleanNames(value: unknown): string[] {
  const list = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]/);
  const out: string[] = [];
  for (const raw of list) {
    const n = text(raw, 80);
    if (n && !out.some((o) => statementKey(o) === statementKey(n))) out.push(n);
  }
  if (out.length > 8) throw new PayeeError(400, 'too_many_names', 'Up to 8 bank statement names.');
  return out;
}

function kindLabel(code: string): string {
  return PAYEE_KINDS.find((k) => k.code === code)?.label ?? 'Other';
}

interface Row {
  id: number; vendor_id: string | null; name: string | null; kind: string; contact_name: string | null; phone: string | null;
  telegram: string | null; address: string | null; notes: string | null; qr_photo: string | null; qr_label: string | null;
  their_account: string | null; our_account_no: string | null; statement_names: string; pay_kind: string;
  fixed_cents: number | null; due_day: number | null; terms_days: number | null;
}
interface VendorRow { id: string; name: string; phone: string | null; contact_name: string | null; telegram: string | null; address: string | null; notes: string | null; payment_terms_days: number | null }

function names(json: string | null | undefined): string[] {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

function fromPayee(r: Row): Payee {
  return {
    key: `p:${r.id}`, source: 'payee', name: r.name ?? '', kind: r.kind, kindLabel: kindLabel(r.kind),
    contactName: r.contact_name, phone: r.phone, telegram: r.telegram, address: r.address, notes: r.notes,
    hasQr: Boolean(r.qr_photo), qrLabel: r.qr_label, theirAccount: r.their_account, ourAccountNo: r.our_account_no,
    statementNames: names(r.statement_names), payKind: (PAY_KINDS as readonly string[]).includes(r.pay_kind) ? r.pay_kind as PayKind : 'per_bill',
    fixedCents: r.fixed_cents, dueDay: r.due_day, termsDays: r.terms_days,
  };
}

function fromVendor(v: VendorRow, extra: Row | undefined): Payee {
  return {
    key: `v:${v.id}`, source: 'vendor', name: v.name, kind: 'vendor', kindLabel: 'Vendor',
    contactName: v.contact_name, phone: v.phone, telegram: v.telegram, address: v.address, notes: extra?.notes ?? null,
    hasQr: Boolean(extra?.qr_photo), qrLabel: extra?.qr_label ?? null, theirAccount: extra?.their_account ?? null,
    ourAccountNo: extra?.our_account_no ?? null, statementNames: names(extra?.statement_names),
    payKind: 'per_bill', fixedCents: null, dueDay: null, termsDays: v.payment_terms_days ?? null,
  };
}

function vendorRows(db: Db): VendorRow[] {
  const cols = new Set((db.prepare('PRAGMA table_info(vendors)').all() as { name: string }[]).map((c) => c.name));
  const pick = (c: string) => (cols.has(c) ? c : `NULL AS ${c}`);
  return db.prepare(`
    SELECT id, name, phone, ${pick('contact_name')}, ${pick('telegram')}, ${pick('address')}, notes, ${pick('payment_terms_days')}
    FROM vendors WHERE is_active = 1 AND deleted_at IS NULL ORDER BY LOWER(name)
  `).all() as VendorRow[];
}

export function listPayees(db: Db = getDatabase()): { payees: Payee[]; kinds: typeof PAYEE_KINDS } {
  ensureTable(db);
  const rows = db.prepare('SELECT * FROM payees WHERE removed_at IS NULL').all() as Row[];
  const extras = new Map(rows.filter((r) => r.vendor_id).map((r) => [String(r.vendor_id), r]));
  const own = rows.filter((r) => !r.vendor_id).map(fromPayee).sort((a, b) => a.name.localeCompare(b.name));
  const vendors = vendorRows(db).map((v) => fromVendor(v, extras.get(String(v.id))));
  return { payees: [...own, ...vendors], kinds: PAYEE_KINDS };
}

function parseKey(key: string): { kind: 'p'; id: number } | { kind: 'v'; id: string } {
  const m = /^(p|v):(.+)$/.exec(String(key || ''));
  if (!m) throw new PayeeError(400, 'bad_key', 'Unknown payee.');
  if (m[1] === 'p') {
    const id = Number(m[2]);
    if (!Number.isInteger(id) || id <= 0) throw new PayeeError(400, 'bad_key', 'Unknown payee.');
    return { kind: 'p', id };
  }
  return { kind: 'v', id: m[2] };
}

export function getPayee(key: string, db: Db = getDatabase()): Payee {
  ensureTable(db);
  const k = parseKey(key);
  if (k.kind === 'p') {
    const r = db.prepare('SELECT * FROM payees WHERE id = ? AND vendor_id IS NULL AND removed_at IS NULL').get(k.id) as Row | undefined;
    if (!r) throw new PayeeError(404, 'no_payee', 'That payee is not there.');
    return fromPayee(r);
  }
  const v = vendorRows(db).find((x) => String(x.id) === k.id);
  if (!v) throw new PayeeError(404, 'no_vendor', 'That vendor is not there.');
  return fromVendor(v, db.prepare('SELECT * FROM payees WHERE vendor_id = ?').get(k.id) as Row | undefined);
}

/** A bank statement name can belong to only one payee, or the statement match would be a guess. */
function checkNamesFree(db: Db, list: string[], selfId: number | null, selfVendor: string | null): void {
  const rows = db.prepare('SELECT id, vendor_id, name, statement_names FROM payees WHERE removed_at IS NULL').all() as { id: number; vendor_id: string | null; name: string | null; statement_names: string }[];
  for (const n of list) {
    const key = statementKey(n);
    for (const r of rows) {
      if ((selfId != null && r.id === selfId) || (selfVendor != null && r.vendor_id === selfVendor)) continue;
      if (names(r.statement_names).some((x) => statementKey(x) === key)) {
        const who = r.vendor_id ? (db.prepare('SELECT name FROM vendors WHERE id = ?').get(r.vendor_id) as { name: string } | undefined)?.name : r.name;
        throw new PayeeError(409, 'name_taken', `"${n}" is already the bank name of ${who ?? 'another payee'}.`);
      }
    }
  }
}

function payFields(input: Record<string, unknown>) {
  const payKind = String(input.payKind ?? 'per_bill') as PayKind;
  if (!PAY_KINDS.includes(payKind)) throw new PayeeError(400, 'bad_pay_kind', 'Choose how they are paid.');
  let fixed: number | null = null;
  if (payKind === 'fixed') {
    const n = Number(input.fixedAmount);
    if (!Number.isFinite(n) || n <= 0) throw new PayeeError(400, 'bad_amount', 'Enter the monthly amount.');
    fixed = Math.round(n * 100);
  }
  let dueDay: number | null = null;
  if (payKind !== 'per_bill') {
    dueDay = Number(input.dueDay);
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) throw new PayeeError(400, 'bad_due_day', 'Due day must be between 1 and 28.');
  }
  let terms: number | null = null;
  if (input.termsDays !== undefined && input.termsDays !== null && input.termsDays !== '') {
    terms = Number(input.termsDays);
    if (!Number.isInteger(terms) || terms < 0 || terms > 120) throw new PayeeError(400, 'bad_terms', 'Payment terms must be 0 to 120 days.');
  }
  return { payKind, fixed, dueDay, terms };
}

function common(input: Record<string, unknown>) {
  const phone = text(input.phone, 30);
  if (phone && !/^[+\d][\d\s-]{5,}$/.test(phone)) throw new PayeeError(400, 'bad_phone', 'Phone should be digits only.');
  return {
    contact: text(input.contactName, 60), phone, telegram: text(input.telegram, 40), address: text(input.address, 160),
    notes: text(input.notes, 300), qrLabel: text(input.qrLabel, 60), theirAccount: text(input.theirAccount, 40),
    ourAccountNo: text(input.ourAccountNo, 40), names: cleanNames(input.statementNames),
  };
}

export function savePayee(key: string | null, input: Record<string, unknown>, actor: Actor, db: Db = getDatabase()): Payee {
  ensureTable(db);
  const at = now();
  if (key && parseKey(key).kind === 'v') {
    const vendorId = (parseKey(key) as { id: string }).id;
    getPayee(key, db);
    const c = common(input);
    checkNamesFree(db, c.names, null, vendorId);
    db.prepare(`
      INSERT INTO payees (vendor_id, kind, notes, qr_label, their_account, our_account_no, statement_names, created_at, updated_at, updated_by_name)
      VALUES (?, 'vendor', ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(vendor_id) DO UPDATE SET notes = excluded.notes, qr_label = excluded.qr_label, their_account = excluded.their_account,
        our_account_no = excluded.our_account_no, statement_names = excluded.statement_names, updated_at = excluded.updated_at,
        updated_by_name = excluded.updated_by_name, removed_at = NULL
    `).run(vendorId, c.notes, c.qrLabel, c.theirAccount, c.ourAccountNo, JSON.stringify(c.names), at, at, actor.name);
    return getPayee(key, db);
  }
  const name = text(input.name, 80);
  if (!name) throw new PayeeError(400, 'no_name', 'Enter a name.');
  const kind = String(input.kind ?? 'other');
  if (!PAYEE_KINDS.some((k) => k.code === kind)) throw new PayeeError(400, 'bad_kind', 'Choose a type.');
  const c = common(input);
  const p = payFields(input);
  const selfId = key ? (parseKey(key) as { id: number }).id : null;
  if (selfId != null) getPayee(key as string, db);
  const clash = db.prepare('SELECT id FROM payees WHERE vendor_id IS NULL AND removed_at IS NULL AND LOWER(name) = LOWER(?) AND id != ?').get(name, selfId ?? -1);
  if (clash) throw new PayeeError(409, 'duplicate', `${name} is already on the list.`);
  checkNamesFree(db, c.names, selfId, null);
  const values = [name, kind, c.contact, c.phone, c.telegram, c.address, c.notes, c.qrLabel, c.theirAccount, c.ourAccountNo, JSON.stringify(c.names), p.payKind, p.fixed, p.dueDay, p.terms];
  if (selfId == null) {
    const id = Number(db.prepare(`
      INSERT INTO payees (name, kind, contact_name, phone, telegram, address, notes, qr_label, their_account, our_account_no, statement_names, pay_kind, fixed_cents, due_day, terms_days, created_at, updated_at, updated_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...values, at, at, actor.name).lastInsertRowid);
    return getPayee(`p:${id}`, db);
  }
  db.prepare(`
    UPDATE payees SET name = ?, kind = ?, contact_name = ?, phone = ?, telegram = ?, address = ?, notes = ?, qr_label = ?, their_account = ?,
      our_account_no = ?, statement_names = ?, pay_kind = ?, fixed_cents = ?, due_day = ?, terms_days = ?, updated_at = ?, updated_by_name = ?
    WHERE id = ?
  `).run(...values, at, actor.name, selfId);
  return getPayee(`p:${selfId}`, db);
}

export function setPayeeQr(key: string, photo: unknown, actor: Actor, db: Db = getDatabase()): Payee {
  ensureTable(db);
  let clean: string | null = null;
  if (photo !== undefined && photo !== null && photo !== '') {
    if (typeof photo !== 'string' || !PHOTO.test(photo)) throw new PayeeError(400, 'photo_bad', 'The picture must be a JPEG, PNG or WebP image.');
    if (photo.length > MAX_PHOTO_CHARS) throw new PayeeError(400, 'photo_too_large', 'The picture is too large.');
    clean = photo;
  }
  getPayee(key, db);
  const k = parseKey(key);
  const at = now();
  if (k.kind === 'v') {
    db.prepare(`
      INSERT INTO payees (vendor_id, kind, qr_photo, created_at, updated_at, updated_by_name) VALUES (?, 'vendor', ?, ?, ?, ?)
      ON CONFLICT(vendor_id) DO UPDATE SET qr_photo = excluded.qr_photo, updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name, removed_at = NULL
    `).run(k.id, clean, at, at, actor.name);
  } else {
    db.prepare('UPDATE payees SET qr_photo = ?, updated_at = ?, updated_by_name = ? WHERE id = ?').run(clean, at, actor.name, k.id);
  }
  return getPayee(key, db);
}

export function payeeQr(key: string, db: Db = getDatabase()): { mime: string; bytes: Buffer } {
  ensureTable(db);
  const k = parseKey(key);
  const row = (k.kind === 'v'
    ? db.prepare('SELECT qr_photo FROM payees WHERE vendor_id = ?').get(k.id)
    : db.prepare('SELECT qr_photo FROM payees WHERE id = ? AND vendor_id IS NULL').get(k.id)) as { qr_photo: string | null } | undefined;
  const m = row?.qr_photo ? /^data:(image\/(?:jpeg|png|webp));base64,(.*)$/.exec(row.qr_photo) : null;
  if (!m) throw new PayeeError(404, 'no_qr', 'No QR yet.');
  return { mime: m[1], bytes: Buffer.from(m[2], 'base64') };
}

/** Vendors are removed in Purchasing; payees here. History stays (removed_at). */
export function removePayee(key: string, db: Db = getDatabase()): void {
  ensureTable(db);
  const k = parseKey(key);
  if (k.kind === 'v') throw new PayeeError(409, 'vendor', 'Vendors are removed in Purchasing → Vendors.');
  const r = db.prepare('UPDATE payees SET removed_at = ? WHERE id = ? AND vendor_id IS NULL AND removed_at IS NULL').run(now(), k.id);
  if (!r.changes) throw new PayeeError(404, 'no_payee', 'That payee is not there.');
}

/** For the statement upload later: which payee a bank name belongs to. */
export function payeeForStatementName(name: string, db: Db = getDatabase()): string | null {
  ensureTable(db);
  const key = statementKey(name);
  if (!key) return null;
  for (const r of db.prepare('SELECT id, vendor_id, statement_names FROM payees WHERE removed_at IS NULL').all() as { id: number; vendor_id: string | null; statement_names: string }[]) {
    if (names(r.statement_names).some((n) => statementKey(n) === key)) return r.vendor_id ? `v:${r.vendor_id}` : `p:${r.id}`;
  }
  return null;
}
