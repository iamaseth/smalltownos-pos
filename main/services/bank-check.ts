/**
 * BackStreet: check the bank's QR payment messages against what the POS says was paid by QR.
 *
 * The owner pastes the bank's Telegram messages (or uploads the chat export). We keep only the
 * date, time, amount, currency and the bank's reference: never the payer's name or phone, which
 * are dropped while reading the message. The one exception is the owner's Known payers list
 * (office-payers): a message from someone on it is linked to the list entry by id, still without
 * the name. Then each deposit is matched to a POS payment line, and
 * what is left over on either side is listed for the owner to look at.
 *
 * Only ACLEDA is read today; the table has a `bank` column so ABA can be added the same way.
 */
import { dayBoundsInTimezone, getDatabase, localDateInTimezone, now, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { payerKey, payerKeys } from './office-payers';

type Db = ReturnType<typeof getDatabase>;

export class BankCheckError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

// ── Table ─────────────────────────────────────────────────────────────────

const ready = new WeakSet<object>();

function ensureTables(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bank_deposits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bank TEXT NOT NULL,
      ref TEXT NOT NULL,
      paid_at TEXT NOT NULL,
      amount REAL NOT NULL,
      currency TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT '',
      added_at TEXT NOT NULL,
      added_by TEXT,
      UNIQUE (bank, ref)
    );
    CREATE INDEX IF NOT EXISTS idx_bank_deposits_paid ON bank_deposits(paid_at);
  `);
  // Added later (both empty on older rows until the chat is uploaded again):
  // stand: the ACLEDA QR stand the money was paid at; known_id: a known payer (owner's list), never a name.
  const cols = (db.prepare('PRAGMA table_info(bank_deposits)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('stand')) db.exec('ALTER TABLE bank_deposits ADD COLUMN stand TEXT');
  if (!cols.includes('known_id')) db.exec('ALTER TABLE bank_deposits ADD COLUMN known_id INTEGER');
  ready.add(db);
}

// ── Reading the messages ──────────────────────────────────────────────────

export interface ParsedDeposit {
  bank: 'acleda';
  ref: string;
  /** Local wall-clock time from the message, 'YYYY-MM-DD HH:MM'. */
  localTime: string;
  amount: number;
  currency: 'USD' | 'KHR';
  kind: 'khqr' | 'acleda' | 'card_payout';
  /** The QR stand number in the message, if any. */
  stand: string | null;
  /** A known payer from the owner's list (only those; other names are dropped). */
  knownId: number | null;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const AMOUNT = /Received\s+([\d,]+(?:\.\d+)?)\s*(USD|KHR)\b/i;
const WHEN = /(\d{1,2})-([A-Za-z]{3})-(\d{4}),?\s*(\d{1,2}):(\d{2})\s*([AP]M)/i;
const HASH = /\(Hash\.?\s*([0-9a-f]{6,64})\)/i;
const REF_ID = /Ref\.?\s*ID:?\s*(\d{6,20})/i;
const STAND = /STAND:?\s*(\d{4,12})/i;

/**
 * Turn HTML (a Telegram chat export) into plain text so the same reader works on both. The result is
 * only searched for amounts and dates, never shown or stored, so a simple scan is enough: every tag
 * becomes a line break and a few entities are decoded (`&amp;` last, so nothing is decoded twice).
 */
function plainText(input: string): string {
  if (!input.includes('<')) return input;
  let out = '';
  let inTag = false;
  let tag = '';
  for (const ch of input) {
    if (inTag) {
      if (ch !== '>') { tag += ch; continue; }
      inTag = false;
      // Telegram wraps "Ref.ID" and all-digit hashes ("Hash. 16720153") in <a> links. A link is
      // part of the sentence, so it adds nothing; every other tag ends a line.
      const name = tag.trim().toLowerCase();
      if (!(name === 'a' || name === '/a' || name.startsWith('a '))) out += '\n';
      tag = '';
      continue;
    }
    if (ch === '<') { inTag = true; continue; }
    out += ch;
  }
  return out.split('&nbsp;').join(' ').split('&quot;').join('"').split('&#39;').join("'").split('&amp;').join('&');
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Read ACLEDA "Received …" messages. Returns the deposits found and how many "Received" messages
 * could not be read (missing date, amount or reference). Names never leave this function.
 */
/** The text after "from " up to the comma: the sender. Compared, never kept. */
function senderOf(chunk: string): string {
  const i = chunk.toLowerCase().indexOf(' from ');
  if (i < 0) return '';
  const rest = chunk.slice(i + 6);
  const end = rest.indexOf(',');
  return (end < 0 ? rest.slice(0, 60) : rest.slice(0, end)).trim().toUpperCase();
}

/**
 * cardSenders: senders the owner marked as the card agent. Their payments are labelled
 * 'card_payout' (card sales paid out, less the fee), never matched to QR tickets. The name itself is
 * only compared, not stored with the payment.
 */
export function parseBankMessages(
  input: string,
  cardSenders: string[] = [],
  known: Map<string, { id: number; kind: string }> = new Map(),
): { deposits: ParsedDeposit[]; unreadable: number } {
  const card = new Set(cardSenders.map((n) => n.trim().toUpperCase()).filter(Boolean));
  const text = plainText(String(input || ''));
  const chunks = text.split(/(?=Received\s+[\d,])/i).filter((c) => /^Received\s+[\d,]/i.test(c));
  const deposits: ParsedDeposit[] = [];
  let unreadable = 0;
  for (const raw of chunks) {
    const chunk = raw.slice(0, 500);
    const a = AMOUNT.exec(chunk);
    const w = WHEN.exec(chunk);
    const hash = HASH.exec(chunk);
    const refId = hash ? null : REF_ID.exec(chunk);
    const month = w ? MONTHS[w[2].toLowerCase()] : undefined;
    const amount = a ? Number(a[1].replace(/,/g, '')) : NaN;
    if (!a || !w || !month || !(hash || refId) || !Number.isFinite(amount) || amount <= 0) { unreadable += 1; continue; }
    let hour = Number(w[4]) % 12;
    if (w[6].toUpperCase() === 'PM') hour += 12;
    const minute = Number(w[5]);
    const day = Number(w[1]);
    if (day < 1 || day > 31 || minute > 59) { unreadable += 1; continue; }
    const sender = senderOf(chunk);
    const payer = known.get(payerKey(sender)) ?? null;
    const stand = STAND.exec(chunk);
    deposits.push({
      bank: 'acleda',
      ref: hash ? `h:${hash[1].toLowerCase()}` : `r:${refId![1]}`,
      localTime: `${w[3]}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}`,
      amount: Math.round(amount * 100) / 100,
      currency: a[2].toUpperCase() as 'USD' | 'KHR',
      kind: card.has(sender) || payer?.kind === 'card_payout' ? 'card_payout' : hash || /by\s+KHQR/i.test(chunk) ? 'khqr' : 'acleda',
      stand: stand ? stand[1] : null,
      knownId: payer ? payer.id : null,
    });
  }
  return { deposits, unreadable };
}

/** Local 'YYYY-MM-DD HH:MM' in the restaurant's timezone → UTC 'YYYY-MM-DD HH:MM:SS'. */
export function localToUtc(localTime: string, timezone: string): string {
  const [date, hm] = localTime.split(' ');
  const [midnight] = dayBoundsInTimezone(date, timezone, '00:00');
  const [h, m] = hm.split(':').map(Number);
  const t = new Date(parseDbTimestamp(midnight).getTime() + (h * 60 + m) * 60000);
  return t.toISOString().replace('T', ' ').replace(/\..*$/, '');
}

export function addDeposits(input: string, addedBy: string | null, db: Db = getDatabase()): { added: number; already: number; unreadable: number } {
  ensureTables(db);
  if (typeof input !== 'string' || !input.trim()) throw new BankCheckError(400, 'empty', 'Paste the bank messages first.');
  const { deposits, unreadable } = parseBankMessages(input, cardPayoutSenders(db), payerKeys(db));
  if (!deposits.length) {
    throw new BankCheckError(400, 'nothing_found', 'No bank payment messages found. Copy the ACLEDA messages that start with "Received".');
  }
  const tz = tenantTimezone();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO bank_deposits (bank, ref, paid_at, amount, currency, kind, added_at, added_by, stand, known_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Uploading a chat again fills in what older rows lack: the stand, and a payer added to the list since.
  const fill = db.prepare(`UPDATE bank_deposits SET stand = COALESCE(stand, ?), known_id = COALESCE(?, known_id) WHERE bank = ? AND ref = ?`);
  // A message already saved before its sender was marked as the card agent gets the label now.
  const relabel = db.prepare(`UPDATE bank_deposits SET kind = 'card_payout' WHERE bank = ? AND ref = ? AND kind <> 'card_payout'`);
  let added = 0;
  const at = now();
  db.transaction(() => {
    for (const d of deposits) {
      const n = insert.run(d.bank, d.ref, localToUtc(d.localTime, tz), d.amount, d.currency, d.kind, at, addedBy, d.stand, d.knownId).changes;
      added += n;
      if (!n && (d.stand || d.knownId)) fill.run(d.stand, d.knownId, d.bank, d.ref);
      if (!n && d.kind === 'card_payout') relabel.run(d.bank, d.ref);
    }
  })();
  return { added, already: deposits.length - added, unreadable };
}

const CARD_SENDERS_KEY = 'office_card_payout_senders';

/** Bank senders the owner marked as the card agent (upper case). */
export function cardPayoutSenders(db: Db = getDatabase()): string[] {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(CARD_SENDERS_KEY) as { value?: string } | undefined;
  try {
    const list = JSON.parse(row?.value || '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').map((x) => x.trim().toUpperCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function setCardPayoutSenders(names: unknown, db: Db = getDatabase()): string[] {
  if (!Array.isArray(names) || names.length > 10) throw new BankCheckError(400, 'bad_names', 'Give up to 10 names.');
  const clean = Array.from(new Set(names.map((n) => (typeof n === 'string' ? n.trim().toUpperCase().slice(0, 60) : '')).filter(Boolean)));
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(CARD_SENDERS_KEY, JSON.stringify(clean));
  return clean;
}

export function clearDeposits(db: Db = getDatabase()): number {
  ensureTables(db);
  return db.prepare('DELETE FROM bank_deposits').run().changes;
}

// ── Matching ──────────────────────────────────────────────────────────────

const PAID = "('paid','partial','refunded')";
/** Deposits this big that match no ticket are probably not table sales (owner transfers, events…). */
const LARGE_USD = 100;
/** How far past the last bank message to look for the ticket it belongs to. */
const MATCH_SLACK_MS = 45 * 60000;

interface Deposit { id: number; t: number; time: string; amount: number; currency: string; usd: number; kind: string; match: number | null; wrong?: PosLine }
interface PosLine { t: number; time: string; amount: number; order: string; table: string; takenBy: string; method: string; match: number | null; billId: number; lineIndex: number }

export interface BankCheckLine { time: string; amount: number; currency?: string; order?: string; table?: string; takenBy?: string; method?: string; bankAmount?: number; bankCurrency?: string }
/**
 * One line of the by-day list: a POS QR payment, a bank payment, or both when they match.
 * - matched: the bank got the ticket's amount; tip: the bank got a little more (up to $3, or up to
 *   $6 / 25% within 10 minutes); together: one payment for two or three tickets;
 * - no_money: rung as ACLEDA but no bank payment found;
 * - wrong_method: the bank got it but the ticket says cash, card or ABA;
 * - bank_only: bank money with no ticket (tips, part payments, a sale not rung up);
 * - large: bank money of $100+ with no ticket (transfers, events, deposits).
 */
export type BankCheckStatus = 'matched' | 'tip' | 'together' | 'no_money' | 'wrong_method' | 'bank_only' | 'large';
export interface BankCheckRow {
  time: string; status: BankCheckStatus;
  posAmount?: number; method?: string; order?: string; table?: string; takenBy?: string;
  bankAmount?: number; bankCurrency?: string;
  /** How the bank says it came in: 'khqr' (KHQR from any bank) or 'acleda' (ACLEDA to ACLEDA). */
  bankKind?: string;
  /** Which payment line this is (bill id + position in its payments), and which bank message. */
  billId?: number; lineIndex?: number; depositId?: number;
}
export interface BankCheckDay {
  date: string; bankUsd: number; bankCount: number; posUsd: number; posCount: number; differenceUsd: number;
  /** Every line of the day, oldest first, each with its status. */
  lines: BankCheckRow[];
  /** Lines that need a look (anything not matched or matched with a tip). */
  toCheck: number;
}
export interface BankCheckResult {
  from: string; to: string; timezone: string; rate: number;
  coverage: { first: string | null; last: string | null; deposits: number };
  totals: { bankUsd: number; posUsd: number; matched: number; withTip: number };
  days: BankCheckDay[];
  posNoDeposit: BankCheckLine[];
  wrongMethod: BankCheckLine[];
  depositNoTicket: BankCheckLine[];
  largeDeposits: BankCheckLine[];
  tips: BankCheckLine[];
}

const ms = (s: string) => parseDbTimestamp(s).getTime();
const round2 = (n: number) => Math.round(n * 100) / 100;

export function exchangeRate(db: Db): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'usd_khr_exchange_rate'").get() as { value?: string } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 100 ? n : 4100;
}

function acledaMethodIds(db: Db): Set<number> {
  const rows = db.prepare("SELECT id FROM payment_methods WHERE lower(name) LIKE 'acleda%'").all() as { id: number }[];
  return new Set(rows.map((r) => Number(r.id)));
}

function methodNames(db: Db): Map<number, string> {
  const rows = db.prepare('SELECT id, name FROM payment_methods').all() as { id: number; name: string }[];
  return new Map(rows.map((r) => [Number(r.id), String(r.name).replace(/\s*\(manual\)\s*$/i, '').trim()]));
}

export function posLines(db: Db, startUtc: string, endUtc: string): { acleda: PosLine[]; other: PosLine[] } {
  const ids = acledaMethodIds(db);
  const names = methodNames(db);
  const rows = db.prepare(`
    SELECT je.value AS line, je.key AS line_index, b.id AS bill_id, o.order_number, t.number AS table_number, o.tab_name,
      COALESCE(datetime(NULLIF(json_extract(je.value, '$.timestamp'), '')), datetime(NULLIF(b.paid_at, '')), datetime(b.created_at)) AS at
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    LEFT JOIN tables t ON t.id = o.table_id
    JOIN json_each(CASE WHEN json_valid(b.payment_details) AND json_type(b.payment_details) = 'array' THEN b.payment_details ELSE '[]' END) je
    WHERE json_type(je.value) = 'object' AND b.payment_status IN ${PAID}
  `).all() as { line: string; line_index: number; bill_id: number; order_number: string | null; table_number: string | null; tab_name: string | null; at: string | null }[];
  const startMs = ms(startUtc);
  const endMs = ms(endUtc);
  const acleda: PosLine[] = [];
  const other: PosLine[] = [];
  for (const r of rows) {
    if (!r.at) continue;
    const t = ms(r.at);
    if (!(t >= startMs && t < endMs)) continue;
    let line: Record<string, unknown>;
    try { line = JSON.parse(r.line) as Record<string, unknown>; } catch { continue; }
    const amount = Number(line.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const methodId = Number(line.payment_method_id);
    const rawMethod = String(line.method || '').toLowerCase();
    const isAcleda = ids.has(methodId) || rawMethod === 'acleda';
    const method = rawMethod === 'cash' ? 'Cash' : rawMethod === 'card' ? 'Card' : names.get(methodId) || (rawMethod ? rawMethod.charAt(0).toUpperCase() + rawMethod.slice(1) : 'Other');
    const entry: PosLine = {
      t, time: r.at, amount: round2(amount),
      order: r.order_number ? `#${String(r.order_number).slice(-4)}` : '',
      table: r.table_number || r.tab_name || '',
      takenBy: typeof line.taken_by_name === 'string' ? line.taken_by_name : '',
      method, match: null, billId: Number(r.bill_id), lineIndex: Number(r.line_index),
    };
    (isAcleda ? acleda : other).push(entry);
  }
  return { acleda, other };
}

/**
 * Match deposits to POS QR lines, in passes from the surest to the loosest:
 * same USD amount within 45 min; KHR within 4% at the till's rate within 45 min;
 * up to $3 more (tip or rounding up) within 20 min; same USD amount within a day.
 * Deposits still unmatched are then tried against cash/card/ABA lines (wrong method chosen).
 */
export function matchDeposits(deposits: Deposit[], pos: PosLine[], other: PosLine[]): { tips: [PosLine, Deposit][]; together: Map<PosLine, Deposit> } {
  const tips: [PosLine, Deposit][] = [];
  const together = new Map<PosLine, Deposit>();
  const pass = (ok: (p: PosLine, d: Deposit) => boolean, minutes: number, tip = false) => {
    const cands: [number, number, number][] = [];
    pos.forEach((p, pi) => {
      if (p.match !== null) return;
      deposits.forEach((d, di) => {
        if (d.match !== null) return;
        const gap = Math.abs(d.t - p.t) / 60000;
        if (gap <= minutes && ok(p, d)) cands.push([gap, pi, di]);
      });
    });
    cands.sort((a, b) => a[0] - b[0]);
    for (const [, pi, di] of cands) {
      if (pos[pi].match !== null || deposits[di].match !== null) continue;
      pos[pi].match = di; deposits[di].match = pi;
      if (tip) tips.push([pos[pi], deposits[di]]);
    }
  };
  const sameUsd = (p: PosLine, d: Deposit) => d.currency === 'USD' && Math.abs(d.amount - p.amount) < 0.005;
  const closeKhr = (p: PosLine, d: Deposit) => d.currency === 'KHR' && Math.abs(d.usd - p.amount) / Math.max(p.amount, 0.01) < 0.04;
  pass(sameUsd, 45);
  pass(closeKhr, 45);
  pass((p, d) => d.currency === 'USD' && d.amount - p.amount > 0.005 && d.amount - p.amount <= 3, 20, true);
  pass(sameUsd, 24 * 60);
  // A guest sent a bit more than one ticket (a tip or an extra rung as cash): up to $6 or 25% more,
  // within 10 minutes. Never less: a shortfall stays "no money arrived".
  pass((p, d) => d.currency === 'USD' && d.amount - p.amount > 3 && d.amount - p.amount <= Math.max(6, p.amount * 0.25), 10, true);
  // One transfer for two or three tickets (friends paying together): tickets within 45 minutes of
  // the payment whose total is the payment or up to $1 / 5% under it. The closest fit wins.
  for (let di = 0; di < deposits.length; di += 1) {
    const d = deposits[di];
    if (d.match !== null || d.currency !== 'USD') continue;
    const near = pos.map((p, pi) => ({ p, pi })).filter(({ p }) => p.match === null && Math.abs(d.t - p.t) <= 45 * 60000);
    let best: { pis: number[]; extra: number; spread: number } | null = null;
    const consider = (pis: number[]) => {
      const sum = pis.reduce((a, pi) => a + pos[pi].amount, 0);
      const extra = d.amount - sum;
      if (extra < -0.005 || extra > Math.max(1, sum * 0.05)) return;
      const times = pis.map((pi) => pos[pi].t);
      const spread = Math.max(...times) - Math.min(...times);
      if (!best || extra < best.extra - 0.005 || (Math.abs(extra - best.extra) < 0.005 && spread < best.spread)) best = { pis, extra, spread };
    };
    for (let a = 0; a < near.length; a += 1) {
      for (let b = a + 1; b < near.length; b += 1) {
        consider([near[a].pi, near[b].pi]);
        for (let c = b + 1; c < near.length; c += 1) consider([near[a].pi, near[b].pi, near[c].pi]);
      }
    }
    const chosen = best as { pis: number[] } | null;
    if (chosen) {
      for (const pi of chosen.pis) { pos[pi].match = di; together.set(pos[pi], d); }
      d.match = chosen.pis[0];
    }
  }
  for (const d of deposits) {
    if (d.match !== null || d.usd >= LARGE_USD) continue;
    let best: { gap: number; o: PosLine } | null = null;
    for (const o of other) {
      if (o.match !== null) continue;
      const gap = Math.abs(d.t - o.t) / 60000;
      if (gap <= 45 && (sameUsd(o, d) || closeKhr(o, d)) && (!best || gap < best.gap)) best = { gap, o };
    }
    if (best) { best.o.match = d.id; d.wrong = best.o; }
  }
  return { tips, together };
}

/** 'YYYY-MM-DD' (checked without a regex on purpose: these come straight from the query string). */
function isIsoDate(s: string): boolean {
  if (s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  for (const i of [0, 1, 2, 3, 5, 6, 8, 9]) if (s[i] < '0' || s[i] > '9') return false;
  return true;
}

export function bankCheck(from: string, to: string, db: Db = getDatabase()): BankCheckResult {
  ensureTables(db);
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw new BankCheckError(400, 'bad_dates', 'Choose a start and end date.');
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const [rangeStart] = dayBoundsInTimezone(from, tz, dayStart);
  const [, rangeEnd] = dayBoundsInTimezone(to, tz, dayStart);
  const rate = exchangeRate(db);

  const rows = db.prepare(`
    SELECT id, paid_at, amount, currency, kind FROM bank_deposits
    WHERE bank = 'acleda' AND kind <> 'card_payout' AND paid_at >= ? AND paid_at < ? ORDER BY paid_at
  `).all(rangeStart, rangeEnd) as { id: number; paid_at: string; amount: number; currency: string; kind: string }[];
  const deposits: Deposit[] = rows.map((r) => ({
    id: r.id, t: ms(r.paid_at), time: r.paid_at, amount: Number(r.amount), currency: r.currency,
    usd: r.currency === 'KHR' ? Number(r.amount) / rate : Number(r.amount), kind: r.kind, match: null,
  }));

  const first = deposits.length ? deposits[0].time : null;
  const last = deposits.length ? deposits[deposits.length - 1].time : null;
  // Only compare the stretch the pasted messages cover; otherwise every sale outside it looks unpaid.
  const coverStart = first ?? rangeStart;
  const coverEndMs = last ? ms(last) + 60000 : ms(rangeStart);
  // Guests pay a minute or two before the cashier rings it up, so the export's last message can
  // belong to a ticket just after it: look a little further for matches, but never call a ticket
  // past the last message "no money".
  const lookEnd = new Date(coverEndMs + MATCH_SLACK_MS).toISOString().replace('T', ' ').replace(/\..*$/, '');
  const found = deposits.length ? posLines(db, coverStart, lookEnd) : { acleda: [], other: [] };
  const { other } = found;
  const { tips, together } = matchDeposits(deposits, found.acleda, other);
  const acleda = found.acleda.filter((p) => p.match !== null || p.t <= coverEndMs);

  const dayOf = (t: number) => localDateInTimezone(new Date(t), tz, dayStart);
  const days = new Map<string, BankCheckDay>();
  const day = (k: string) => {
    let d = days.get(k);
    if (!d) { d = { date: k, bankUsd: 0, bankCount: 0, posUsd: 0, posCount: 0, differenceUsd: 0, lines: [], toCheck: 0 }; days.set(k, d); }
    return d;
  };
  for (const d of deposits) { const r = day(dayOf(d.t)); r.bankUsd += d.usd; r.bankCount += 1; }
  for (const p of acleda) { const r = day(dayOf(p.t)); r.posUsd += p.amount; r.posCount += 1; }

  // Every line with its status, on the day it happened (the ticket's time when there is one).
  const tipped = new Set(tips.map(([p]) => p));
  const posPart = (p: PosLine) => ({ posAmount: p.amount, method: p.method, order: p.order, table: p.table, takenBy: p.takenBy, billId: p.billId, lineIndex: p.lineIndex });
  const bankPart = (d: Deposit) => ({ bankAmount: d.amount, bankCurrency: d.currency, bankKind: d.kind, depositId: d.id });
  const addLine = (t: number, row: BankCheckRow) => day(dayOf(t)).lines.push(row);
  for (const p of acleda) {
    if (p.match === null) { addLine(p.t, { time: p.time, status: 'no_money', ...posPart(p) }); continue; }
    const d = deposits[p.match];
    addLine(p.t, { time: p.time, status: together.has(p) ? 'together' : tipped.has(p) ? 'tip' : 'matched', ...posPart(p), ...bankPart(d) });
  }
  for (const d of deposits) {
    if (d.wrong) addLine(d.wrong.t, { time: d.wrong.time, status: 'wrong_method', ...posPart(d.wrong), ...bankPart(d) });
    else if (d.match === null) addLine(d.t, { time: d.time, status: d.usd >= LARGE_USD ? 'large' : 'bank_only', ...bankPart(d) });
  }
  const dayList = Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date)).map((d) => {
    const lines = d.lines.sort((a, b) => ms(a.time) - ms(b.time));
    return {
      ...d, bankUsd: round2(d.bankUsd), posUsd: round2(d.posUsd), differenceUsd: round2(d.bankUsd - d.posUsd),
      lines, toCheck: lines.filter((l) => l.status !== 'matched' && l.status !== 'tip' && l.status !== 'together').length,
    };
  });

  const posLine = (p: PosLine): BankCheckLine => ({ time: p.time, amount: p.amount, order: p.order, table: p.table, takenBy: p.takenBy, method: p.method });
  const depLine = (d: Deposit): BankCheckLine => ({ time: d.time, amount: d.amount, currency: d.currency });
  const unmatched = deposits.filter((d) => d.match === null && !d.wrong);
  return {
    from, to, timezone: tz, rate,
    coverage: { first, last, deposits: deposits.length },
    totals: {
      bankUsd: round2(deposits.reduce((s, d) => s + d.usd, 0)),
      posUsd: round2(acleda.reduce((s, p) => s + p.amount, 0)),
      matched: deposits.filter((d) => d.match !== null).length,
      withTip: tips.length,
    },
    days: dayList,
    posNoDeposit: acleda.filter((p) => p.match === null).map(posLine),
    wrongMethod: deposits.filter((d) => d.wrong).map((d) => ({ ...posLine(d.wrong!), bankAmount: d.amount, bankCurrency: d.currency })),
    depositNoTicket: unmatched.filter((d) => d.usd < LARGE_USD).map(depLine),
    largeDeposits: unmatched.filter((d) => d.usd >= LARGE_USD).map(depLine),
    tips: tips.map(([p, d]) => ({ ...posLine(p), bankAmount: d.amount, bankCurrency: d.currency })),
  };
}
