/**
 * BackStreet Office — card payouts.
 *
 * Card sales are not paid ticket by ticket. The card agent pays a run of days at once, less a fee
 * (3%), into the bank. Those bank messages are labelled 'card_payout' when the owner has marked the
 * sender as the card agent. Here each payout is matched to the run of card days it covers: Office
 * suggests the run whose card sales less the fee come closest, the owner confirms it, and the card
 * tickets of those days show "Paid out <date>". Append-only: a wrong confirmation is undone.
 */
import { dayBoundsInTimezone, getDatabase, localDateInTimezone, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { cardPayoutSenders, exchangeRate, posLines } from './bank-check';

type Db = ReturnType<typeof getDatabase>;

export class CardError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const FEE_KEY = 'office_card_fee_percent';
/** How far back a payout can reach. */
const LOOKBACK_DAYS = 14;
/** Within this, a suggestion is called a match. */
const MATCH_CENTS = 50;

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function cardFeePercent(db: Db = getDatabase()): number {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(FEE_KEY) as { value?: string } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n >= 0 && n < 20 ? n : 3;
}

export function setCardFeePercent(value: unknown, db: Db = getDatabase()): void {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n >= 20) throw new CardError(400, 'bad_fee', 'The fee must be between 0 and 20%.');
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(FEE_KEY, String(n));
}

/** Card sales (cents) per business day between two dates, from paid bills' card lines. */
export function cardSalesByDay(from: string, to: string, db: Db = getDatabase()): Map<string, number> {
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const [start] = dayBoundsInTimezone(from, tz, dayStart);
  const [, end] = dayBoundsInTimezone(to, tz, dayStart);
  const out = new Map<string, number>();
  for (const l of posLines(db, start, end).other) {
    const m = l.method.toLowerCase();
    if (!(m.includes('card') || m.includes('visa') || m.includes('master'))) continue;
    const day = localDateInTimezone(new Date(l.t), tz, dayStart);
    out.set(day, (out.get(day) || 0) + Math.round(l.amount * 100));
  }
  return out;
}

interface PayoutRow { id: number; deposit_id: number; from_date: string; to_date: string; card_sales_cents: number; payout_cents: number; fee_cents: number; note: string | null; created_by_name: string | null; created_at: string }

function confirmedRows(db: Db): PayoutRow[] {
  return db.prepare(`SELECT id, deposit_id, from_date, to_date, card_sales_cents, payout_cents, fee_cents, note, created_by_name, created_at
    FROM office_card_payouts WHERE undone_at IS NULL ORDER BY from_date`).all() as PayoutRow[];
}

/** Business days already covered by a confirmed payout, with the payout's date. */
export function paidOutDays(db: Db = getDatabase()): Map<string, string> {
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const out = new Map<string, string>();
  for (const r of confirmedRows(db)) {
    const dep = db.prepare('SELECT paid_at FROM bank_deposits WHERE id = ?').get(r.deposit_id) as { paid_at: string } | undefined;
    const on = dep ? localDateInTimezone(parseDbTimestamp(dep.paid_at), tz, dayStart) : r.to_date;
    for (let d = r.from_date; d <= r.to_date; d = addDays(d, 1)) out.set(d, on);
  }
  return out;
}

export interface Suggestion { from: string; to: string; salesCents: number; expectedCents: number; diffCents: number; matches: boolean }

/** The run of not-yet-paid card days before the payout whose sales less the fee come closest. */
function suggest(payoutCents: number, payDate: string, sales: Map<string, number>, covered: Map<string, string>, fee: number): Suggestion | null {
  const days: string[] = [];
  for (let d = addDays(payDate, -LOOKBACK_DAYS); d <= payDate; d = addDays(d, 1)) days.push(d);
  let best: Suggestion | null = null;
  for (let i = 0; i < days.length; i++) {
    if (covered.has(days[i]) || !(sales.get(days[i]) || 0)) continue;
    let sum = 0;
    for (let j = i; j < days.length; j++) {
      if (covered.has(days[j])) break;
      sum += sales.get(days[j]) || 0;
      if (!(sales.get(days[j]) || 0)) continue;
      const expected = Math.round(sum * (1 - fee / 100));
      const diff = payoutCents - expected;
      if (!best || Math.abs(diff) < Math.abs(best.diffCents)) {
        best = { from: days[i], to: days[j], salesCents: sum, expectedCents: expected, diffCents: diff, matches: Math.abs(diff) <= MATCH_CENTS };
      }
    }
  }
  return best;
}

export interface CardPayoutLine {
  depositId: number; date: string; time: string; amountCents: number;
  confirmed?: { id: number; from: string; to: string; salesCents: number; feeCents: number; note: string | null; by: string };
  suggestion?: Suggestion | null;
}

export interface CardPage {
  feePercent: number;
  senders: string[];
  payouts: CardPayoutLine[];
  /** Card days with sales not yet covered by a confirmed payout (last 30 days). */
  waiting: { date: string; salesCents: number }[];
  today: string;
}

export function cardPage(db: Db = getDatabase()): CardPage {
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const today = localDateInTimezone(new Date(), tz, dayStart);
  const fee = cardFeePercent(db);
  const deposits = db.prepare(`SELECT id, paid_at, amount, currency FROM bank_deposits WHERE kind = 'card_payout' ORDER BY paid_at DESC LIMIT 60`)
    .all() as { id: number; paid_at: string; amount: number; currency: string }[];
  const oldest = deposits.length ? localDateInTimezone(parseDbTimestamp(deposits[deposits.length - 1].paid_at), tz, dayStart) : today;
  const from = addDays(oldest < addDays(today, -30) ? oldest : addDays(today, -30), -LOOKBACK_DAYS);
  const sales = cardSalesByDay(from, today, db);
  const confirmed = new Map(confirmedRows(db).map((r) => [Number(r.deposit_id), r]));
  const covered = paidOutDays(db);
  const payouts: CardPayoutLine[] = deposits.map((d) => {
    const at = parseDbTimestamp(d.paid_at);
    const date = localDateInTimezone(at, tz, dayStart);
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz });
    const amountCents = Math.round(Number(d.amount) * (d.currency === 'KHR' ? 100 / exchangeRate(db) : 100));
    const c = confirmed.get(Number(d.id));
    if (c) {
      return { depositId: Number(d.id), date, time, amountCents, confirmed: { id: Number(c.id), from: c.from_date, to: c.to_date, salesCents: Number(c.card_sales_cents), feeCents: Number(c.fee_cents), note: c.note, by: c.created_by_name || '' } };
    }
    return { depositId: Number(d.id), date, time, amountCents, suggestion: suggest(amountCents, date, sales, covered, fee) };
  });
  const waiting = Array.from(sales.entries())
    .filter(([d, c]) => c > 0 && !covered.has(d) && d >= addDays(today, -30))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, salesCents]) => ({ date, salesCents }));
  return { feePercent: fee, senders: cardPayoutSenders(db), payouts, waiting, today };
}

export function confirmPayout(
  input: { depositId: unknown; from: unknown; to: unknown; note: unknown },
  user: { id: string | null; name: string },
  db: Db = getDatabase(),
): void {
  const depositId = Number(input.depositId);
  if (!Number.isInteger(depositId) || depositId <= 0) throw new CardError(400, 'bad_payout', 'Choose a card payout.');
  if (!isIsoDate(input.from) || !isIsoDate(input.to) || input.from > input.to) throw new CardError(400, 'bad_days', 'Choose the first and last card day it pays.');
  if (addDays(input.from, LOOKBACK_DAYS + 7) < input.to) throw new CardError(400, 'too_many_days', 'That is too many days for one payout.');
  const dep = db.prepare(`SELECT id, amount, currency FROM bank_deposits WHERE id = ? AND kind = 'card_payout'`).get(depositId) as { id: number; amount: number; currency: string } | undefined;
  if (!dep) throw new CardError(404, 'not_found', 'That bank payment is not a card payout.');
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) || null : null;
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM office_card_payouts WHERE deposit_id = ? AND undone_at IS NULL').get(depositId)) {
      throw new CardError(409, 'already_confirmed', 'That payout is already confirmed.');
    }
    const covered = paidOutDays(db);
    for (let d = input.from as string; d <= (input.to as string); d = addDays(d, 1)) {
      if (covered.has(d)) throw new CardError(409, 'day_taken', `${d} is already paid by another payout.`);
    }
    const salesCents = Array.from(cardSalesByDay(input.from as string, input.to as string, db).values()).reduce((a, b) => a + b, 0);
    if (!salesCents) throw new CardError(400, 'no_card_sales', 'Those days have no card sales.');
    const payoutCents = Math.round(Number(dep.amount) * (dep.currency === 'KHR' ? 100 / exchangeRate(db) : 100));
    db.prepare(`INSERT INTO office_card_payouts (deposit_id, from_date, to_date, card_sales_cents, payout_cents, fee_cents, note, created_by, created_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(depositId, input.from, input.to, salesCents, payoutCents, salesCents - payoutCents, note, user.id, user.name);
  })();
}

export function undoPayout(id: number, user: { name: string }, db: Db = getDatabase()): void {
  const r = db.prepare(`UPDATE office_card_payouts SET undone_at = datetime('now'), undone_by_name = ? WHERE id = ? AND undone_at IS NULL`).run(user.name, id);
  if (r.changes === 0) throw new CardError(404, 'not_found', 'That confirmation was already undone.');
}
