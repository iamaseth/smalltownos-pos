/**
 * BackStreet Office — Deposits.
 *
 * Cash is not banked every day: envelopes wait in the safe and go to ABA or ACLEDA every two or
 * three days. A deposit ticks the shifts whose envelopes went, the bank, the amount on the bank
 * receipt and a photo of the receipt. Office then shows those shifts as "Banked <date>".
 * Nothing in the shifts or envelopes changes. A wrong deposit is undone (kept, stamped).
 */
import { getDatabase, localDateInTimezone, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';

type Db = ReturnType<typeof getDatabase>;

export class DepositError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

/** About 450 KB after base64. The browser shrinks the photo before sending it. */
export const MAX_RECEIPT_CHARS = 600_000;
const PREFIXES = ['data:image/jpeg;base64,', 'data:image/png;base64,', 'data:image/webp;base64,'];
const BANKS = ['ABA', 'ACLEDA'] as const;
export type Bank = (typeof BANKS)[number];

function isBase64Char(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '+' || ch === '/' || ch === '=';
}

function cleanReceipt(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) throw new DepositError(400, 'photo_needed', 'Add a photo of the bank receipt.');
  if (v.length > MAX_RECEIPT_CHARS) throw new DepositError(400, 'photo_too_large', 'The photo is too large. Take it again a little further away.');
  const prefix = PREFIXES.find((p) => v.startsWith(p));
  if (!prefix || v.length === prefix.length) throw new DepositError(400, 'photo_bad', 'The photo must be a JPEG, PNG or WebP image.');
  for (const ch of v.slice(prefix.length)) if (!isBase64Char(ch)) throw new DepositError(400, 'photo_bad', 'The photo must be a JPEG, PNG or WebP image.');
  return v;
}

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function wholeNumber(v: unknown, max: number): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > max || Math.round(n) !== n) return null;
  return n;
}

export interface Envelope {
  sessionId: number;
  cashier: string;
  /** Business date of the shift (the day it opened). */
  date: string;
  /** Morning envelope (shift opened 05:00–16:00, as on the shift report) or night envelope. */
  part: 'morning' | 'night';
  closedAt: string | null;
  usdCents: number;
  khrRiel: number;
  /** Set when the envelope has gone to the bank. */
  deposit?: { id: number; bank: Bank; on: string };
}

function localHour(at: string, tz: string): number {
  const d = parseDbTimestamp(at);
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(d));
}

/** Envelope amount of each closed shift: what the cashier put in the envelope at the close. */
function envelopeRows(db: Db, sessionIds?: number[]): Envelope[] {
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const where = sessionIds ? `AND s.id IN (${sessionIds.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`
    SELECT s.id, s.opened_by_name, s.opened_at, s.closed_at,
      (SELECT SUM(e.usd_cents) FROM cash_envelopes e WHERE e.session_id = s.id) AS env_usd,
      (SELECT SUM(e.khr_riel) FROM cash_envelopes e WHERE e.session_id = s.id) AS env_khr,
      r.envelope_usd_cents AS rec_usd, r.envelope_khr_riel AS rec_khr
    FROM cash_sessions s
    LEFT JOIN cash_reconciliations r ON r.session_id = s.id
    WHERE s.status = 'closed' ${where}
    ORDER BY s.id
  `).all(...(sessionIds || [])) as { id: number; opened_by_name: string | null; opened_at: string; closed_at: string | null; env_usd: number | null; env_khr: number | null; rec_usd: number | null; rec_khr: number | null }[];
  const banked = db.prepare(`
    SELECT ds.session_id, d.id, d.bank, d.deposited_on FROM office_deposit_shifts ds
    JOIN office_deposits d ON d.id = ds.deposit_id WHERE d.undone_at IS NULL
  `).all() as { session_id: number; id: number; bank: Bank; deposited_on: string }[];
  const bySession = new Map(banked.map((b) => [Number(b.session_id), b]));
  return rows.map((r) => {
    const b = bySession.get(Number(r.id));
    const env: Envelope = {
      sessionId: Number(r.id),
      cashier: r.opened_by_name || `Shift #${r.id}`,
      date: localDateInTimezone(parseDbTimestamp(r.opened_at), tz, dayStart),
      part: localHour(r.opened_at, tz) >= 5 && localHour(r.opened_at, tz) < 16 ? 'morning' : 'night',
      closedAt: r.closed_at,
      usdCents: Number(r.env_usd ?? r.rec_usd ?? 0),
      khrRiel: Number(r.env_khr ?? r.rec_khr ?? 0),
    };
    if (b) env.deposit = { id: Number(b.id), bank: b.bank, on: b.deposited_on };
    return env;
  });
}

/** Deposit status for shifts shown in the Day view. */
export function depositsBySession(db: Db = getDatabase()): Map<number, { id: number; bank: Bank; on: string }> {
  const rows = db.prepare(`
    SELECT ds.session_id, d.id, d.bank, d.deposited_on FROM office_deposit_shifts ds
    JOIN office_deposits d ON d.id = ds.deposit_id WHERE d.undone_at IS NULL
  `).all() as { session_id: number; id: number; bank: Bank; deposited_on: string }[];
  return new Map(rows.map((r) => [Number(r.session_id), { id: Number(r.id), bank: r.bank, on: r.deposited_on }]));
}

export interface DepositSummary {
  id: number; bank: Bank; on: string;
  usdCents: number; khrRiel: number; expectedUsdCents: number; expectedKhrRiel: number;
  note: string | null; by: string; at: string;
  shifts: { sessionId: number; cashier: string; date: string; usdCents: number; khrRiel: number }[];
  /** The receipts it was made with (one, or several when the machine took it in parts). */
  receipts: { index: number; usdCents: number; khrRiel: number }[];
}

const START_KEY = 'office_deposits_start';

/**
 * Office tracks envelopes from this business date. Envelopes of earlier shifts were banked before
 * Office existed: they are not listed as in the safe. Null: no start date, every envelope counts.
 */
export function depositsStart(db: Db = getDatabase()): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(START_KEY) as { value?: string } | undefined;
  return row?.value && isIsoDate(row.value) ? row.value : null;
}

export function setDepositsStart(date: unknown, db: Db = getDatabase()): void {
  if (date === null || date === '') {
    db.prepare('DELETE FROM settings WHERE key = ?').run(START_KEY);
    return;
  }
  if (!isIsoDate(date)) throw new DepositError(400, 'bad_date', 'Choose a date.');
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(START_KEY, date);
}

export interface DepositsPage {
  /** Envelopes still in the safe, oldest first (from the start date on). */
  inSafe: Envelope[];
  /** Office tracks envelopes from this date; earlier ones count as banked before Office. */
  start: string | null;
  /** Latest deposits, newest first. */
  deposits: DepositSummary[];
  today: string;
  /** Riel per dollar (the POS rate), to add dollars and riel together. */
  rate: number;
}

export function depositsPage(db: Db = getDatabase()): DepositsPage {
  const all = envelopeRows(db);
  const names = new Map(all.map((e) => [e.sessionId, e]));
  const deps = db.prepare(`
    SELECT id, bank, deposited_on, usd_cents, khr_riel, expected_usd_cents, expected_khr_riel, note, created_by_name, created_at
    FROM office_deposits WHERE undone_at IS NULL ORDER BY deposited_on DESC, id DESC LIMIT 30
  `).all() as { id: number; bank: Bank; deposited_on: string; usd_cents: number; khr_riel: number; expected_usd_cents: number; expected_khr_riel: number; note: string | null; created_by_name: string | null; created_at: string }[];
  const shiftRows = db.prepare('SELECT session_id, usd_cents, khr_riel FROM office_deposit_shifts WHERE deposit_id = ? ORDER BY session_id');
  const receiptRows = db.prepare('SELECT position, usd_cents, khr_riel FROM office_deposit_receipts WHERE deposit_id = ? ORDER BY position');
  const start = depositsStart(db);
  return {
    start,
    inSafe: all.filter((e) => !e.deposit && (e.usdCents > 0 || e.khrRiel > 0) && (!start || e.date >= start)),
    deposits: deps.map((d) => ({
      id: Number(d.id), bank: d.bank, on: d.deposited_on,
      usdCents: Number(d.usd_cents), khrRiel: Number(d.khr_riel),
      expectedUsdCents: Number(d.expected_usd_cents), expectedKhrRiel: Number(d.expected_khr_riel),
      note: d.note, by: d.created_by_name || '', at: d.created_at,
      shifts: (shiftRows.all(d.id) as { session_id: number; usd_cents: number; khr_riel: number }[]).map((s) => ({
        sessionId: Number(s.session_id), cashier: names.get(Number(s.session_id))?.cashier || `Shift #${s.session_id}`,
        date: names.get(Number(s.session_id))?.date || '', usdCents: Number(s.usd_cents), khrRiel: Number(s.khr_riel),
      })),
      receipts: (() => {
        const rows = receiptRows.all(d.id) as { position: number; usd_cents: number; khr_riel: number }[];
        return rows.length ? rows.map((r) => ({ index: Number(r.position), usdCents: Number(r.usd_cents), khrRiel: Number(r.khr_riel) }))
          : [{ index: 0, usdCents: Number(d.usd_cents), khrRiel: Number(d.khr_riel) }];
      })(),
    })),
    today: localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db)),
    rate: rateOf(db),
  };
}

function rateOf(db: Db): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'usd_khr_exchange_rate'").get() as { value?: string } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 100 ? n : 4000;
}

export const MAX_RECEIPTS = 6;

export function saveDeposit(
  input: { bank: unknown; on: unknown; usdCents?: unknown; khrRiel?: unknown; sessionIds: unknown; photo?: unknown; note: unknown; receipts?: unknown },
  user: { id: string | null; name: string },
  db: Db = getDatabase(),
): number {
  const bank = BANKS.find((b) => b === input.bank);
  if (!bank) throw new DepositError(400, 'bad_bank', 'Choose ABA or ACLEDA.');
  if (!isIsoDate(input.on)) throw new DepositError(400, 'bad_date', 'Choose the date on the receipt.');
  const today = localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db));
  if (input.on > today) throw new DepositError(400, 'future_date', 'The deposit date cannot be in the future.');
  // One receipt, or several when the machine took the money in parts: each with its amount and photo.
  const rawReceipts = Array.isArray(input.receipts) ? input.receipts as Record<string, unknown>[]
    : [{ usdCents: input.usdCents, khrRiel: input.khrRiel, photo: input.photo }];
  if (rawReceipts.length === 0 || rawReceipts.length > MAX_RECEIPTS) throw new DepositError(400, 'bad_receipts', `Add 1 to ${MAX_RECEIPTS} receipts.`);
  const receipts = rawReceipts.map((r) => {
    const rUsd = wholeNumber(r?.usdCents ?? 0, 100_000_000);
    const rKhr = wholeNumber(r?.khrRiel ?? 0, 100_000_000_000);
    if (rUsd === null || rKhr === null || rUsd + rKhr === 0) throw new DepositError(400, 'bad_amount', 'Type the amount on each bank receipt.');
    return { usd: rUsd, khr: rKhr, photo: cleanReceipt(r?.photo) };
  });
  const usd = receipts.reduce((a, r) => a + r.usd, 0);
  const khr = receipts.reduce((a, r) => a + r.khr, 0);
  const ids = Array.isArray(input.sessionIds) ? input.sessionIds.map((x) => Number(x)) : [];
  if (ids.length === 0 || ids.length > 60 || ids.some((x) => !Number.isInteger(x) || x <= 0) || new Set(ids).size !== ids.length) {
    throw new DepositError(400, 'no_shifts', 'Tick the envelopes that went to the bank.');
  }
  const photo = receipts[0].photo;
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) || null : null;

  return db.transaction(() => {
    const envs = envelopeRows(db, ids);
    const start = depositsStart(db);
    if (start && envs.some((e) => e.date < start)) throw new DepositError(400, 'before_start', 'One of those envelopes is from before the Office start date.');
    if (envs.length !== ids.length) throw new DepositError(400, 'shift_not_closed', 'One of those shifts is not closed. Refresh and try again.');
    if (envs.some((e) => e.deposit)) throw new DepositError(409, 'already_banked', 'One of those envelopes is already in a deposit. Refresh and try again.');
    const expUsd = envs.reduce((a, e) => a + e.usdCents, 0);
    const expKhr = envs.reduce((a, e) => a + e.khrRiel, 0);
    const id = Number(db.prepare(`
      INSERT INTO office_deposits (bank, deposited_on, usd_cents, khr_riel, expected_usd_cents, expected_khr_riel, receipt_photo, note, created_by, created_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(bank, input.on, usd, khr, expUsd, expKhr, photo, note, user.id, user.name).lastInsertRowid);
    const link = db.prepare('INSERT INTO office_deposit_shifts (deposit_id, session_id, usd_cents, khr_riel) VALUES (?, ?, ?, ?)');
    for (const e of envs) link.run(id, e.sessionId, e.usdCents, e.khrRiel);
    const addReceipt = db.prepare('INSERT INTO office_deposit_receipts (deposit_id, position, usd_cents, khr_riel, photo) VALUES (?, ?, ?, ?, ?)');
    receipts.forEach((r, i) => addReceipt.run(id, i, r.usd, r.khr, r.photo));
    return id;
  })();
}

export function undoDeposit(id: number, user: { name: string }, note: string | null, db: Db = getDatabase()): void {
  const r = db.prepare(`UPDATE office_deposits SET undone_at = datetime('now'), undone_by_name = ?, undo_note = ? WHERE id = ? AND undone_at IS NULL`).run(user.name, note, id);
  if (r.changes === 0) throw new DepositError(404, 'not_found', 'That deposit was already undone.');
}

export function receiptPhoto(id: number, index = 0, db: Db = getDatabase()): { mime: string; bytes: Buffer } {
  const part = db.prepare('SELECT photo FROM office_deposit_receipts WHERE deposit_id = ? AND position = ?').get(id, index) as { photo: string } | undefined;
  const row = part ? { receipt_photo: part.photo }
    : index === 0 ? db.prepare('SELECT receipt_photo FROM office_deposits WHERE id = ?').get(id) as { receipt_photo: string } | undefined : undefined;
  if (!row) throw new DepositError(404, 'not_found', 'No such receipt.');
  const comma = row.receipt_photo.indexOf(',');
  const mime = row.receipt_photo.slice(5, row.receipt_photo.indexOf(';'));
  return { mime, bytes: Buffer.from(row.receipt_photo.slice(comma + 1), 'base64') };
}
