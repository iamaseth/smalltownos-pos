/**
 * BackStreet Office — Day check (owner only).
 *
 * Every payment taken on one business day, grouped by shift (cashier), each with how it is proven:
 * - QR (ACLEDA): per ticket, from Bank check's matching (one matching engine: bank-check.ts).
 * - Cash: per shift, from the cashier's count (cash_reconciliations). A single cash ticket is never
 *   marked red: we can't know which ticket a shortage came from.
 * - Card: "to verify" until card payouts are checked.
 * Plus the bank money that no ticket explains, from the same Bank check run.
 */
import { dayBoundsInTimezone, getDatabase, localDateInTimezone, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { BankCheckError, bankCheck, exchangeRate, type BankCheckRow } from './bank-check';
import { depositsBySession, depositsStart } from './office-deposits';
import { paidOutDays } from './office-card';
import { payersForDeposits } from './office-payers';
import { REASONS, explanationsFor, saveExplanation, type OfficeExplanation, type ProblemKind } from './office-explain';

type Db = ReturnType<typeof getDatabase>;

export type TicketStatus =
  | 'ok'               // proven: QR matched to a bank message, or cash in a balanced shift
  | 'tip'              // QR matched, the guest sent a little more
  | 'together'         // QR matched: one bank payment for this and other tickets
  | 'no_money'         // rung as QR, no bank message for it
  | 'not_uploaded'     // QR, but the bank messages for that time are not uploaded yet
  | 'bank_got_it'      // ticket says cash/card/other, but the bank got this amount by QR
  | 'to_verify'        // card: waits for the card payout check
  | 'shift_short'      // cash, in a shift whose count was short
  | 'shift_over'       // cash, in a shift whose count was over
  | 'shift_open'       // cash, shift not closed yet
  | 'not_counted';     // cash, shift closed without a count on record

export type ShiftCash = 'balanced' | 'short' | 'over' | 'open' | 'not_counted';

/** Under 50 cents, dollars and riel together count as balanced (riel rounding). */
const MATCH_CENTS = 50;

export interface OfficeTicket {
  billId: number; lineIndex: number;
  time: string;       // local HH:MM
  order: string; table: string; takenBy: string;
  method: 'cash' | 'card' | 'qr' | 'other'; methodLabel: string;
  amount: number;
  status: TicketStatus;
  /** For ordering only (night shifts cross midnight). */
  at: number;
  bank?: { time: string; amount: number; currency: string };
  /** Card line: the date the card agent paid it out (confirmed in Office). */
  paidOut?: string;
  /** Line key, for explanations: t:<bill>:<line>. */
  key: string;
  /** Set when the line needs checking. */
  problem?: ProblemKind;
  explanation?: OfficeExplanation;
  /** Other lines one explanation closes too (a QR rung as cash and its short shift). */
  links?: string[];
  /** No money arrived: bank money with no ticket during the shift that may be this guest's (closest first). */
  maybe?: OfficeMaybe[];
}

/** A possible pair for "Yes, same guest": the other line, how far apart and how much more the bank got. */
export interface OfficeMaybe {
  key: string;
  time: string;
  amount: number;
  currency: string;
  /** Minutes from the ticket to the bank payment (negative = the money came first). */
  minutes: number;
  /** How much more the bank got than the ticket, in dollars (0 = the same). */
  extraUsd: number;
  /** On a bank line: the ticket's table and cashier. */
  table?: string;
  cashier?: string;
}

export interface OfficeShift {
  sessionId: number | null;
  cashier: string;
  /** Day or night shift, by when it opened (same rule as the envelopes on the Deposits page). */
  part: 'morning' | 'night' | null;
  opened: string | null; closed: string | null;   // local 'D MMM HH:MM'
  /** differenceUsd: dollars and riel together (what is missing or extra). dollarsOnlyUsd / differenceKhr: the split, for the note. */
  cash: { status: ShiftCash; expectedUsd: number | null; countedUsd: number | null; differenceUsd: number | null; dollarsOnlyUsd: number | null; differenceKhr: number | null; reviewed: boolean };
  totals: { cash: number; card: number; qr: number; other: number };
  counts: { tickets: number; ok: number; toVerify: number; notMatched: number; inShiftOff: number };
  tickets: OfficeTicket[];
  /** Where the shift's envelope is: still in the safe, or banked (date and bank). */
  banked?: { depositId: number; on: string; bank: string };
  key: string;
  problem?: ProblemKind;
  explanation?: OfficeExplanation;
  links?: string[];
}

export interface OfficeBankLine {
  depositId: number | null;
  time: string; amount: number; currency: string;
  status: 'bank_only' | 'large';
  key: string;
  problem: ProblemKind;
  explanation?: OfficeExplanation;
  /** From the owner's Known payers list: labelled without asking (who it is, not the bank name). */
  payer?: { who: string; kindLabel: string };
  /** Tickets with no money arrived that this may have paid (closest first). */
  maybe?: OfficeMaybe[];
}

export interface OfficeDay {
  date: string;
  bankCoverage: { first: string | null; last: string | null; messages: number };
  summary: {
    cash: { expectedUsd: number; countedUsd: number; differenceUsd: number; shifts: number; shiftsOff: number; open: number };
    card: { total: number; tickets: number };
    qr: { total: number; tickets: number; matched: number; noMoney: number; notUploaded: number };
    bank: { noTicket: number; noTicketUsd: number; rungAsOther: number };
    tickets: { all: number; ok: number; toVerify: number; notMatched: number };
    /** Problems still to look at: wrong tickets, shifts short/over, bank money with no ticket — not yet explained. */
    problems: number;
    /** Problems already explained. */
    explained: number;
    /**
     * Sold against what came in, for the day. Card is left out until the card company pays it.
     * shortUsd < 0 is money missing. Explained lines are left out (cashUsd/qrUsd say what is left).
     */
    money: {
      salesUsd: number;
      cashUsd: number;          // drawer counts: + over, - short (shifts not explained)
      qrUsd: number;            // QR money with no ticket, less QR tickets with no money (not explained)
      rungAsCashUsd: number;    // + cash tickets the bank got by QR (their drawer is short by the same)
      shortUsd: number;
      state: 'balanced' | 'mixup' | 'short' | 'over';
      cardWaitingUsd: number; cardWaiting: number;
      cashNotCounted: number;   // shifts still open or closed without a count
      qrNotUploaded: number;
    };
  };
  /** Reasons the owner can pick, by kind of problem. */
  reasons: typeof REASONS;
  shifts: OfficeShift[];
  bankOnly: OfficeBankLine[];
}

export class OfficeError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const PAID = "('paid', 'partial', 'partially_paid', 'refunded', 'partially_refunded')";
const round2 = (n: number) => Math.round(n * 100) / 100;

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function localParts(utc: string | null, tz: string): { hm: string; dayHm: string } | null {
  if (!utc) return null;
  const d = parseDbTimestamp(utc);
  if (Number.isNaN(d.getTime())) return null;
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(d);
  return { hm, dayHm: `${day} ${hm}` };
}

function acledaIds(db: Db): Set<number> {
  const rows = db.prepare("SELECT id FROM payment_methods WHERE lower(name) LIKE 'acleda%'").all() as { id: number }[];
  return new Set(rows.map((r) => Number(r.id)));
}

function methodNames(db: Db): Map<number, string> {
  const rows = db.prepare('SELECT id, name FROM payment_methods').all() as { id: number; name: string }[];
  const clean = (name: string) => {
    const n = name.trim();
    return n.toLowerCase().endsWith('(manual)') ? n.slice(0, -'(manual)'.length).trim() : n;
  };
  return new Map(rows.map((r) => [Number(r.id), clean(String(r.name))]));
}

interface RawLine {
  line: string; line_index: number; bill_id: number; order_number: string | null;
  table_number: string | null; tab_name: string | null; at: string | null;
}

/** Bank check for the day; an empty result when no bank messages were ever added. */
function bankRowsFor(date: string): { rows: BankCheckRow[]; first: string | null; last: string | null; messages: number } {
  try {
    const r = bankCheck(date, date);
    const rows = r.days.flatMap((d) => d.lines);
    return { rows, first: r.coverage.first, last: r.coverage.last, messages: r.coverage.deposits };
  } catch (error) {
    if (error instanceof BankCheckError) return { rows: [], first: null, last: null, messages: 0 };
    throw error;
  }
}

/**
 * Explanations that say money was really lost. They record why, but the money still counts as short
 * (owner: "no money arrived can't be a sale, it's a loss") and in Office → Cashiers.
 */
export const LOSS_REASONS = new Set(['not_received', 'money_missing', 'wrong_change']);

/** The day's start and end (UTC, database format) and the shop's time zone. */
export function officeDayBounds(date: string, db: Db = getDatabase()): { startUtc: string; endUtc: string; tz: string } {
  const tz = tenantTimezone();
  const [startUtc, endUtc] = dayBoundsInTimezone(date, tz, tenantBusinessDayStartTime(db));
  return { startUtc, endUtc, tz };
}

export function officeDay(date: string, db: Db = getDatabase()): OfficeDay {
  if (!isIsoDate(date)) throw new OfficeError(400, 'bad_date', 'Choose a date.');
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const [startUtc, endUtc] = dayBoundsInTimezone(date, tz, dayStart);
  const startMs = parseDbTimestamp(startUtc).getTime();
  const endMs = parseDbTimestamp(endUtc).getTime();
  const qrIds = acledaIds(db);
  const names = methodNames(db);

  const bank = bankRowsFor(date);
  const byLine = new Map<string, BankCheckRow>();
  for (const row of bank.rows) if (row.billId !== undefined && row.lineIndex !== undefined) byLine.set(`${row.billId}:${row.lineIndex}`, row);

  // Every payment line of the day (by when it was paid), with its shift.
  const raw = db.prepare(`
    SELECT je.value AS line, je.key AS line_index, b.id AS bill_id, o.order_number, t.number AS table_number, o.tab_name,
      COALESCE(datetime(NULLIF(json_extract(je.value, '$.timestamp'), '')), datetime(NULLIF(b.paid_at, '')), datetime(b.created_at)) AS at
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    LEFT JOIN tables t ON t.id = o.table_id
    JOIN json_each(CASE WHEN json_valid(b.payment_details) AND json_type(b.payment_details) = 'array' THEN b.payment_details ELSE '[]' END) je
    WHERE json_type(je.value) = 'object' AND b.payment_status IN ${PAID}
  `).all() as RawLine[];

  const ticketsBySession = new Map<number | null, OfficeTicket[]>();
  const sessionIds = new Set<number>();
  for (const r of raw) {
    if (!r.at) continue;
    const t = parseDbTimestamp(r.at).getTime();
    if (!(t >= startMs && t < endMs)) continue;
    let line: Record<string, unknown>;
    try { line = JSON.parse(r.line) as Record<string, unknown>; } catch { continue; }
    const amount = Number(line.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const pmId = Number(line.payment_method_id);
    const rawMethod = String(line.method || '').toLowerCase();
    const method: OfficeTicket['method'] = qrIds.has(pmId) || rawMethod === 'acleda' ? 'qr' : rawMethod === 'cash' ? 'cash' : rawMethod === 'card' ? 'card' : 'other';
    const methodLabel = method === 'qr' ? 'QR (ACLEDA)' : method === 'cash' ? 'Cash' : method === 'card' ? 'Card' : (names.get(pmId) || rawMethod || 'Other');
    const sessionRaw = Number(line.cash_session_id);
    const sessionId = Number.isInteger(sessionRaw) && sessionRaw > 0 ? sessionRaw : null;
    if (sessionId !== null) sessionIds.add(sessionId);
    const bankRow = byLine.get(`${r.bill_id}:${r.line_index}`);
    let status: TicketStatus;
    if (method === 'qr') {
      status = !bankRow ? 'not_uploaded' : bankRow.status === 'no_money' ? 'no_money' : bankRow.status === 'tip' ? 'tip' : bankRow.status === 'together' ? 'together' : 'ok';
    } else if (bankRow?.status === 'wrong_method') {
      status = 'bank_got_it';
    } else if (method === 'card' || method === 'other') {
      status = 'to_verify';
    } else {
      status = 'ok'; // cash: settled below from the shift's count
    }
    const ticket: OfficeTicket = {
      billId: Number(r.bill_id), lineIndex: Number(r.line_index),
      time: localParts(r.at, tz)?.hm ?? '',
      order: r.order_number ? `#${String(r.order_number).slice(-4)}` : '',
      table: r.table_number || r.tab_name || '',
      takenBy: typeof line.taken_by_name === 'string' ? line.taken_by_name : '',
      method, methodLabel, amount: round2(amount), status, at: t,
      key: `t:${Number(r.bill_id)}:${Number(r.line_index)}`,
    };
    if (status === 'no_money') ticket.problem = 'no_money';
    if (status === 'bank_got_it') ticket.problem = 'rung_wrong';
    if (bankRow && bankRow.bankAmount !== undefined && bankRow.status !== 'no_money') {
      ticket.bank = { time: bankRow.time ? (localParts(bankRow.time, tz)?.hm ?? '') : '', amount: bankRow.bankAmount, currency: bankRow.bankCurrency || 'USD' };
    }
    const list = ticketsBySession.get(sessionId) || [];
    list.push(ticket);
    ticketsBySession.set(sessionId, list);
  }

  // Shifts opened during the day also count, even with no sales (e.g. an empty shift after closing).
  const opened = db.prepare('SELECT id FROM cash_sessions WHERE opened_at >= ? AND opened_at < ?').all(startUtc, endUtc) as { id: number }[];
  for (const s of opened) sessionIds.add(Number(s.id));

  const shifts: OfficeShift[] = [];
  const banked = depositsBySession(db);
  const paidOut = paidOutDays(db).get(date);
  const start = depositsStart(db);
  const beforeOffice = !!start && date < start;
  const sessionRow = db.prepare('SELECT id, opened_by_name, opened_at, closed_at, status FROM cash_sessions WHERE id = ?');
  /** Each shift's open and close time (ms), for "maybe the same guest". */
  const shiftWindow = new Map<string, [number, number]>();
  const recRow = db.prepare(`SELECT expected_usd_cents, actual_usd_cents, variance_usd_cents, variance_khr_riel, variance_combined_usd_cents, status FROM cash_reconciliations WHERE session_id = ?`);
  const ordered = Array.from(sessionIds).sort((a, b) => a - b);
  for (const id of [...ordered, null]) {
    const tickets = (ticketsBySession.get(id) || []).sort((a, b) => a.at - b.at);
    if (id === null && tickets.length === 0) continue;
    const s = id === null ? undefined : sessionRow.get(id) as { id: number; opened_by_name: string | null; opened_at: string; closed_at: string | null; status: string } | undefined;
    if (s?.opened_at) shiftWindow.set(`s:${id ?? 'none'}`, [parseDbTimestamp(s.opened_at).getTime(), s.closed_at ? parseDbTimestamp(s.closed_at).getTime() : Date.now()]);
    const rec = id === null ? undefined : recRow.get(id) as { expected_usd_cents: number | null; actual_usd_cents: number | null; variance_usd_cents: number | null; variance_khr_riel: number | null; variance_combined_usd_cents: number | null; status: string } | undefined;
    // Dollars and riel together: riel counted as dollars (or changed into dollars) is not a difference.
    const total = rec ? Number(rec.variance_combined_usd_cents ?? rec.variance_usd_cents ?? 0) : 0;
    let cashStatus: ShiftCash;
    if (s && s.status === 'open') cashStatus = 'open';
    else if (!rec || rec.actual_usd_cents === null) cashStatus = 'not_counted';
    else if (total <= -MATCH_CENTS) cashStatus = 'short';
    else if (total >= MATCH_CENTS) cashStatus = 'over';
    else cashStatus = 'balanced';
    for (const tk of tickets) {
      if (tk.method === 'card' && tk.status === 'to_verify' && paidOut) { tk.status = 'ok'; tk.paidOut = paidOut; continue; }
      if (tk.method !== 'cash' || tk.status === 'bank_got_it') continue;
      tk.status = cashStatus === 'balanced' ? 'ok' : cashStatus === 'short' ? 'shift_short' : cashStatus === 'over' ? 'shift_over' : cashStatus === 'open' ? 'shift_open' : 'not_counted';
    }
    const sum = (m: OfficeTicket['method']) => round2(tickets.filter((t) => t.method === m).reduce((a, t) => a + t.amount, 0));
    const isOk = (t: OfficeTicket) => t.status === 'ok' || t.status === 'tip' || t.status === 'together';
    const isWait = (t: OfficeTicket) => t.status === 'to_verify' || t.status === 'not_uploaded' || t.status === 'shift_open' || t.status === 'not_counted';
    const isBad = (t: OfficeTicket) => t.status === 'no_money' || t.status === 'bank_got_it';
    shifts.push({
      sessionId: id,
      cashier: s?.opened_by_name || (id === null ? 'No shift' : `Shift #${id}`),
      part: s?.opened_at ? (() => { const h = Number(localParts(s.opened_at, tz)?.hm.slice(0, 2)); return h >= 5 && h < 16 ? 'morning' as const : 'night' as const; })() : null,
      opened: localParts(s?.opened_at ?? null, tz)?.dayHm ?? null,
      closed: localParts(s?.closed_at ?? null, tz)?.dayHm ?? null,
      cash: {
        status: cashStatus,
        expectedUsd: rec?.expected_usd_cents != null ? rec.expected_usd_cents / 100 : null,
        countedUsd: rec?.actual_usd_cents != null ? rec.actual_usd_cents / 100 : null,
        differenceUsd: rec?.variance_usd_cents != null ? round2(total / 100) : null,
        dollarsOnlyUsd: rec?.variance_usd_cents != null ? rec.variance_usd_cents / 100 : null,
        differenceKhr: rec?.variance_khr_riel ?? null,
        reviewed: rec ? !['pending_review', 'pending'].includes(rec.status) : false,
      },
      totals: { cash: sum('cash'), card: sum('card'), qr: sum('qr'), other: sum('other') },
      counts: {
        tickets: tickets.length,
        ok: tickets.filter(isOk).length,
        toVerify: tickets.filter(isWait).length,
        // Tickets that are wrong on their own; a short or over drawer is one problem for the shift.
        notMatched: tickets.filter(isBad).length,
        inShiftOff: tickets.filter((t) => t.status === 'shift_short' || t.status === 'shift_over').length,
      },
      tickets,
      ...(id !== null && banked.has(id) ? { banked: { depositId: banked.get(id)!.id, on: banked.get(id)!.on, bank: banked.get(id)!.bank } }
        : id !== null && beforeOffice ? { banked: { depositId: 0, on: start as string, bank: 'before' } } : {}),
      key: `s:${id ?? 'none'}`,
      ...(cashStatus === 'short' || cashStatus === 'over' ? { problem: 'shift' as ProblemKind } : {}),
    });
  }

  // A ticket rung as cash that the bank got by QR leaves its shift short by the same amount:
  // one explanation closes both.
  for (const sh of shifts) {
    if (sh.problem !== 'shift' || sh.cash.differenceUsd === null) continue;
    const short = -sh.cash.differenceUsd;
    for (const tk of sh.tickets) {
      if (tk.problem === 'rung_wrong' && tk.method === 'cash' && Math.abs(tk.amount - short) < 0.005) {
        tk.links = [sh.key];
        sh.links = [...(sh.links || []), tk.key];
      }
    }
  }

  const bankOnly: OfficeBankLine[] = bank.rows
    .filter((r) => r.status === 'bank_only' || r.status === 'large')
    .map((r) => ({ depositId: r.depositId ?? null, time: localParts(r.time, tz)?.hm ?? '', amount: r.bankAmount ?? 0, currency: r.bankCurrency || 'USD', status: r.status as 'bank_only' | 'large', key: `b:${r.depositId ?? 'none'}`, problem: 'bank' as ProblemKind, at: parseDbTimestamp(r.time).getTime() }))
    .sort((a, b) => a.at - b.at);
  const bankAt = new Map(bankOnly.map((l) => [l.key, (l as OfficeBankLine & { at: number }).at]));
  for (const l of bankOnly) delete (l as Partial<OfficeBankLine & { at: number }>).at;

  const explained = explanationsFor(date, db);
  const items: { key: string; problem?: ProblemKind; explanation?: OfficeExplanation }[] = [
    ...shifts, ...shifts.flatMap((s) => s.tickets), ...bankOnly,
  ];
  for (const it of items) {
    const e = it.problem ? explained.get(it.key) : undefined;
    if (e) it.explanation = e;
  }
  // Money from a known payer (partner, owner, envelope cash by phone…) explains itself. An
  // explanation the owner typed still wins.
  const payers = payersForDeposits(bankOnly.map((l) => l.depositId ?? 0), db);
  for (const line of bankOnly) {
    const p = line.depositId ? payers.get(line.depositId) : undefined;
    if (!p) continue;
    line.payer = { who: p.who, kindLabel: p.kindLabel };
    if (!line.explanation) line.explanation = { id: 0, reason: p.kind, reasonLabel: p.kindLabel, note: p.who, by: 'Known payers', at: '', alsoKeys: [], auto: true };
  }
  const rateNow = exchangeRate(db);
  suggestSameGuest(shifts, bankOnly, bankAt, shiftWindow, rateNow);
  const open = items.filter((it) => it.problem && !it.explanation).length;
  const done = items.filter((it) => it.problem && it.explanation).length;

  const all = shifts.flatMap((s) => s.tickets);
  const qr = all.filter((t) => t.method === 'qr');
  const counted = shifts.filter((s) => s.cash.countedUsd !== null);
  const rate = exchangeRate(db);
  return {
    date,
    bankCoverage: { first: localParts(bank.first, tz)?.dayHm ?? null, last: localParts(bank.last, tz)?.dayHm ?? null, messages: bank.messages },
    summary: {
      cash: {
        expectedUsd: round2(counted.reduce((a, s) => a + (s.cash.expectedUsd ?? 0), 0)),
        countedUsd: round2(counted.reduce((a, s) => a + (s.cash.countedUsd ?? 0), 0)),
        differenceUsd: round2(counted.reduce((a, s) => a + (s.cash.differenceUsd ?? 0), 0)),
        shifts: shifts.filter((s) => s.sessionId !== null).length,
        shiftsOff: shifts.filter((s) => s.cash.status === 'short' || s.cash.status === 'over').length,
        open: shifts.filter((s) => s.cash.status === 'open').length,
      },
      card: { total: round2(all.filter((t) => t.method === 'card').reduce((a, t) => a + t.amount, 0)), tickets: all.filter((t) => t.method === 'card').length },
      qr: {
        total: round2(qr.reduce((a, t) => a + t.amount, 0)), tickets: qr.length,
        matched: qr.filter((t) => t.status === 'ok' || t.status === 'tip' || t.status === 'together').length,
        noMoney: qr.filter((t) => t.status === 'no_money').length,
        notUploaded: qr.filter((t) => t.status === 'not_uploaded').length,
      },
      bank: {
        noTicket: bankOnly.length,
        noTicketUsd: round2(bankOnly.reduce((a, l) => a + (l.currency === 'KHR' ? l.amount / rate : l.amount), 0)),
        rungAsOther: all.filter((t) => t.status === 'bank_got_it').length,
      },
      tickets: {
        all: all.length,
        ok: shifts.reduce((a, s) => a + s.counts.ok, 0),
        toVerify: shifts.reduce((a, s) => a + s.counts.toVerify, 0),
        notMatched: shifts.reduce((a, s) => a + s.counts.notMatched, 0),
      },
      problems: open,
      explained: done,
      money: dayMoney(shifts, all, bankOnly, rate),
    },
    reasons: REASONS,
    shifts,
    bankOnly,
  };
}

/**
 * Explain one line that needs checking, and the lines linked to it if asked. Checked against the
 * day as it is now: the line must still need checking and not be explained already.
 */
/** Sold against what came in (see OfficeDay.summary.money). */
function dayMoney(shifts: OfficeShift[], all: OfficeTicket[], bankOnly: OfficeBankLine[], rate: number): OfficeDay['summary']['money'] {
  const sales = round2(all.reduce((a, t) => a + t.amount, 0));
  let cash = 0;
  let rungAsCash = 0;
  for (const sh of shifts) {
    if (sh.cash.differenceUsd === null || (sh.explanation && !LOSS_REASONS.has(sh.explanation.reason))) continue;
    cash += sh.cash.differenceUsd;
    rungAsCash += sh.tickets.filter((t) => t.method === 'cash' && t.status === 'bank_got_it').reduce((a, t) => a + t.amount, 0);
  }
  // QR money with no ticket counts too (a table paying two tickets at once, a tip). Transfers of $100 or more
  // and explained lines (owner money, a known payer) are left out.
  const noTicket = bankOnly.filter((l) => l.status === 'bank_only' && !l.explanation)
    .reduce((a, l) => a + (l.currency === 'KHR' ? l.amount / rate : l.amount), 0);
  const qr = noTicket - all.filter((t) => t.status === 'no_money' && (!t.explanation || LOSS_REASONS.has(t.explanation.reason))).reduce((a, t) => a + t.amount, 0);
  const short = round2(cash + qr + rungAsCash);
  const off = Math.abs(cash) * 100 >= MATCH_CENTS || Math.abs(qr) * 100 >= MATCH_CENTS;
  const state = Math.abs(short) * 100 < MATCH_CENTS ? (off ? 'mixup' : 'balanced') : short < 0 ? 'short' : 'over';
  const waiting = all.filter((t) => t.method === 'card' && t.status === 'to_verify');
  return {
    salesUsd: sales, cashUsd: round2(cash), qrUsd: round2(qr), rungAsCashUsd: round2(rungAsCash), shortUsd: short, state,
    cardWaitingUsd: round2(waiting.reduce((a, t) => a + t.amount, 0)), cardWaiting: waiting.length,
    cashNotCounted: shifts.filter((sh) => sh.sessionId !== null && (sh.cash.status === 'open' || sh.cash.status === 'not_counted')).length,
    qrNotUploaded: all.filter((t) => t.status === 'not_uploaded').length,
  };
}

/** How far around a shift bank money may be for "maybe the same guest": the whole shift, plus an hour
 * before it opens and after it closes (guests sometimes pay before the cashier opens the shift). */
const MAYBE_MARGIN_MS = 60 * 60_000;
/** The bank may have got the same amount or up to $3 more (a tip or rounding up), never less. */
const MAYBE_MAX_EXTRA = 3;

/**
 * Tickets rung as QR with no money arrived, and bank money with no ticket: when the bank money is the
 * same amount or up to $3 more and came during that ticket's shift (± 1 hour), each shows the other as
 * "maybe the same guest", closest first, at most 3. Nothing is paired until the owner taps Yes.
 */
function suggestSameGuest(shifts: OfficeShift[], bankOnly: OfficeBankLine[], bankAt: Map<string, number>, windows: Map<string, [number, number]>, rate: number): void {
  const open = bankOnly.filter((b) => !b.explanation && b.status === 'bank_only');
  const usdOf = (b: OfficeBankLine) => (b.currency === 'KHR' ? b.amount / rate : b.amount);
  const extraFor = (t: OfficeTicket, b: OfficeBankLine): number | null => {
    const extra = usdOf(b) - t.amount;
    // Riel at the till's rate is never exact: allow 4% under for riel only.
    const floor = b.currency === 'KHR' ? -0.04 * t.amount : -0.005;
    return extra >= floor && extra <= MAYBE_MAX_EXTRA + 0.005 ? round2(Math.max(0, extra)) : null;
  };
  const back = new Map<string, OfficeMaybe[]>();
  for (const sh of shifts) {
    const w = windows.get(sh.key);
    if (!w) continue;
    for (const t of sh.tickets) {
      if (t.problem !== 'no_money' || t.explanation) continue;
      const found: OfficeMaybe[] = [];
      for (const b of open) {
        const at = bankAt.get(b.key);
        if (at === undefined || at < w[0] - MAYBE_MARGIN_MS || at > w[1] + MAYBE_MARGIN_MS) continue;
        const extra = extraFor(t, b);
        if (extra === null) continue;
        const minutes = Math.round((at - t.at) / 60_000);
        found.push({ key: b.key, time: b.time, amount: b.amount, currency: b.currency, minutes, extraUsd: extra });
        const list = back.get(b.key) ?? [];
        list.push({ key: t.key, time: t.time, amount: t.amount, currency: 'USD', minutes, extraUsd: extra, table: t.table || t.order, cashier: t.takenBy || sh.cashier });
        back.set(b.key, list);
      }
      found.sort((a, b) => Math.abs(a.minutes) - Math.abs(b.minutes));
      if (found.length) t.maybe = found.slice(0, 3);
    }
  }
  for (const b of open) {
    const list = back.get(b.key);
    if (list) b.maybe = list.sort((a, c) => Math.abs(a.minutes) - Math.abs(c.minutes)).slice(0, 3);
  }
}

const fmtUsd = (n: number) => `$${n.toFixed(2)}`;

/**
 * "Yes, same guest": one explanation closes a ticket with no money arrived and the bank payment that
 * paid it. Only a pair the day itself suggests is accepted; the note is written for the owner.
 */
export function confirmSameGuest(
  input: { date: unknown; ticketKey: unknown; bankKey: unknown },
  user: { id: string | null; name: string },
  db: Db = getDatabase(),
): OfficeDay {
  if (!isIsoDate(input.date)) throw new OfficeError(400, 'bad_date', 'Choose a date.');
  if (typeof input.ticketKey !== 'string' || typeof input.bankKey !== 'string') throw new OfficeError(400, 'bad_line', 'Choose the ticket and the bank payment.');
  const day = officeDay(input.date, db);
  const ticket = day.shifts.flatMap((s) => s.tickets).find((t) => t.key === input.ticketKey);
  if (!ticket || ticket.problem !== 'no_money' || ticket.explanation) throw new OfficeError(404, 'not_a_problem', 'That ticket does not need checking any more. Refresh the day.');
  const pair = ticket.maybe?.find((m) => m.key === input.bankKey);
  if (!pair) throw new OfficeError(409, 'not_a_pair', 'That bank payment is not a possible match for this ticket any more. Refresh the day.');
  const money = pair.currency === 'KHR' ? `${Math.round(pair.amount).toLocaleString('en-US')} riel` : fmtUsd(pair.amount);
  const when = pair.minutes === 0 ? 'at the same time' : pair.minutes < 0 ? `${-pair.minutes} min before the ticket` : `${pair.minutes} min after the ticket`;
  const note = `Paid by QR: ${money} at ${pair.time} (${when})${pair.extraUsd > 0.004 ? `, ${fmtUsd(pair.extraUsd)} tip` : ''}.`;
  saveExplanation({ date: input.date, keys: [ticket.key, pair.key], reason: 'same_guest', note }, user, db);
  return officeDay(input.date, db);
}

export function explainLine(
  input: { date: unknown; key: unknown; reason: unknown; note: unknown; withLinks: unknown },
  user: { id: string | null; name: string },
  db: Db = getDatabase(),
): OfficeDay {
  if (!isIsoDate(input.date)) throw new OfficeError(400, 'bad_date', 'Choose a date.');
  if (typeof input.key !== 'string' || input.key.length > 40) throw new OfficeError(400, 'bad_line', 'Choose a line to explain.');
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';
  const day = officeDay(input.date, db);
  const lines: { key: string; problem?: ProblemKind; explanation?: OfficeExplanation; links?: string[] }[] = [
    ...day.shifts, ...day.shifts.flatMap((s) => s.tickets), ...day.bankOnly,
  ];
  const line = lines.find((l) => l.key === input.key);
  if (!line || !line.problem) throw new OfficeError(404, 'not_a_problem', 'That line does not need checking any more. Refresh the day.');
  // A label from the Known payers list can be replaced by the owner's own explanation.
  if (line.explanation && !line.explanation.auto) throw new OfficeError(409, 'already_explained', 'That line is already explained.');
  const reason = REASONS[line.problem].find((r) => r.code === input.reason);
  if (!reason) throw new OfficeError(400, 'bad_reason', 'Choose a reason.');
  if (reason.code === 'other' && !note) throw new OfficeError(400, 'note_needed', 'Write a short note for "Other".');
  const keys = [line.key];
  if (input.withLinks === true) {
    for (const k of line.links || []) {
      const other = lines.find((l) => l.key === k);
      if (other && other.problem && !other.explanation) keys.push(k);
    }
  }
  saveExplanation({ date: input.date, keys, reason: reason.code, note: note || null }, user, db);
  return officeDay(input.date, db);
}

export type WeekDayState = 'done' | 'to_check' | 'waiting' | 'empty' | 'future';

export interface OfficeWeekDay {
  date: string;
  sales: number;
  cash: number; card: number; qr: number;
  tickets: number;
  problems: number;
  explained: number;
  /** Lines still waiting on something outside Office: card payouts, bank messages not uploaded, an open shift. */
  waiting: number;
  state: WeekDayState;
  /** Sold against what came in (as summary.money.shortUsd): < 0 missing, > 0 extra. */
  short: number;
  money: 'balanced' | 'mixup' | 'short' | 'over' | 'none';
}

export interface OfficeWeek { start: string; end: string; today: string; days: OfficeWeekDay[] }

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday to Sunday around a date, one line per day. */
export function officeWeek(date: string, db: Db = getDatabase()): OfficeWeek {
  if (!isIsoDate(date)) throw new OfficeError(400, 'bad_date', 'Choose a date.');
  const today = officeToday(db);
  const weekday = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const start = addDays(date, -weekday);
  const days: OfficeWeekDay[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    if (d > today) {
      days.push({ date: d, sales: 0, cash: 0, card: 0, qr: 0, tickets: 0, problems: 0, explained: 0, waiting: 0, state: 'future', short: 0, money: 'none' });
      continue;
    }
    const day = officeDay(d, db);
    const s = day.summary;
    const cash = round2(day.shifts.reduce((a, sh) => a + sh.totals.cash, 0));
    const other = round2(day.shifts.reduce((a, sh) => a + sh.totals.other, 0));
    const sales = round2(cash + s.card.total + s.qr.total + other);
    const waiting = s.qr.notUploaded + s.cash.open + day.shifts.filter((sh) => sh.cash.status === 'not_counted' && sh.sessionId !== null).length;
    const state: WeekDayState = s.tickets.all === 0 && day.shifts.length === 0 && day.bankOnly.length === 0 ? 'empty'
      : s.problems > 0 ? 'to_check'
      : waiting > 0 ? 'waiting'
      : 'done';
    days.push({ date: d, sales, cash, card: s.card.total, qr: s.qr.total, tickets: s.tickets.all, problems: s.problems, explained: s.explained, waiting, state, short: s.money.shortUsd, money: state === 'empty' ? 'none' : s.money.state });
  }
  return { start, end: addDays(start, 6), today, days };
}

/** The business date "today" for the restaurant (the day starts at the business-day start time). */
export function officeToday(db: Db = getDatabase()): string {
  return localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db));
}
