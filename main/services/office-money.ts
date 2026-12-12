/**
 * BackStreet Office — money out (owner only). Read only: nothing here changes the till or a shift.
 *
 * - Day: cash taken out of the drawer (pay-outs, with the purchase they paid for when there is one),
 *   bills paid outside the till (by the owner or the bank), and tips passed to staff from the drawer.
 *   Till pay-outs are already counted in each shift's expected cash; they are listed, never re-counted.
 * - Owed: bills received on credit and not yet paid, oldest due first.
 * - Spending: what went out over a week or a month, by kind (stock, cleaning, repair...).
 */
import { dayBoundsInTimezone, getDatabase, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { exchangeRate } from './bank-check';
import { EXPENSE_TYPES, type ExpenseType } from '../../shared/purchasing';

type Db = ReturnType<typeof getDatabase>;

export class MoneyError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

export type MoneyOutKind = 'tips' | 'purchase' | 'spending';
export type MoneyOutSource = 'till' | 'owner';

export interface MoneyOutLine {
  key: string;
  at: string | null;
  /** Local clock time, HH:MM. */
  time: string | null;
  by: string | null;
  kind: MoneyOutKind;
  source: MoneyOutSource;
  what: string;
  /** Purchase order number and vendor, when the money paid for one. */
  order: { id: number; number: string; vendor: string | null } | null;
  /** Kind of spending, for the chart of accounts later. */
  type: SpendType;
  usdCents: number;
  khrRiel: number;
}

export interface MoneyOutDay {
  date: string;
  lines: MoneyOutLine[];
  totals: {
    till: { usdCents: number; khrRiel: number };
    owner: { usdCents: number; khrRiel: number };
    tips: { usdCents: number; khrRiel: number };
  };
}

export interface OwedBill {
  id: number;
  number: string;
  vendor: string | null;
  vendorId: string | null;
  termsDays: number | null;
  invoice: string | null;
  receivedAt: string | null;
  dueDate: string | null;
  overdue: boolean;
  /** Due within the next 7 days (not yet late). */
  dueSoon: boolean;
  usdCents: number;
  khrRiel: number;
  lines: Array<{ name: string; quantity: number | null; unit: string | null; price: number | null; currency: string | null }>;
}

export type SpendType = 'stock' | ExpenseType | 'till_other' | 'tips';

export interface SpendingRow { type: SpendType; usdCents: number; khrRiel: number; count: number }
export interface SpendingPeriod { from: string; to: string; rows: SpendingRow[]; totalUsdCents: number; totalKhrRiel: number; totalAsUsdCents: number }
export interface Spending { date: string; rate: number; week: SpendingPeriod; month: SpendingPeriod }

const TIP_JAR = 'tip jar';

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function clockOf(at: string | null): string | null {
  if (!at) return null;
  const d = parseDbTimestamp(at);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-GB', { timeZone: tenantTimezone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function hasTable(db: Db, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** Start (inclusive) and end (exclusive) of business days from..to, in ms. */
function windowMs(db: Db, from: string, to: string): [number, number] {
  const tz = tenantTimezone();
  const start = tenantBusinessDayStartTime(db);
  const [a] = dayBoundsInTimezone(from, tz, start);
  const [, b] = dayBoundsInTimezone(to, tz, start);
  return [parseDbTimestamp(a).getTime(), parseDbTimestamp(b).getTime()];
}

function inWindow(at: string | null, [a, b]: [number, number]): boolean {
  if (!at) return false;
  const t = parseDbTimestamp(at).getTime();
  return t >= a && t < b;
}

interface PayOutRow {
  id: number; business_date: string; amount_cents: number; amount_khr_riel: number | null; reason: string | null;
  created_at: string; by_name: string | null; order_id: number | null; order_number: string | null;
  vendor_name: string | null; order_kind: string | null;
}

interface OrderRow {
  id: number; number: string; kind: string; vendor_name: string | null; paid_with: string | null; paid_at: string | null;
  received_at: string | null; created_at: string; payment_status: string | null; status: string;
  total_usd_cents: number; total_khr_riel: number; cash_movement_id: number | null; by_name: string | null;
}

function payOuts(db: Db, from: string, to: string): PayOutRow[] {
  const hasOrders = hasTable(db, 'purchase_orders');
  return db.prepare(`
    SELECT m.id, m.business_date, m.amount_cents, m.amount_khr_riel, m.reason, m.created_at, u.name AS by_name,
      ${hasOrders ? 'po.id' : 'NULL'} AS order_id, ${hasOrders ? 'po.number' : 'NULL'} AS order_number,
      ${hasOrders ? 'po.vendor_name' : 'NULL'} AS vendor_name, ${hasOrders ? 'po.kind' : 'NULL'} AS order_kind
    FROM cash_drawer_movements m
    LEFT JOIN users u ON u.id = m.created_by
    ${hasOrders ? "LEFT JOIN purchase_orders po ON po.cash_movement_id = m.id AND po.status != 'cancelled'" : ''}
    WHERE m.movement_type = 'pay_out' AND m.voided_at IS NULL AND m.business_date BETWEEN ? AND ?
    ORDER BY m.created_at, m.id
  `).all(from, to) as PayOutRow[];
}

function orders(db: Db): OrderRow[] {
  if (!hasTable(db, 'purchase_orders')) return [];
  return db.prepare(`
    SELECT po.id, po.number, po.kind, po.vendor_name, po.paid_with, po.paid_at, po.received_at, po.created_at,
      po.payment_status, po.status, po.total_usd_cents, po.total_khr_riel, po.cash_movement_id, u.name AS by_name
    FROM purchase_orders po
    LEFT JOIN users u ON u.id = COALESCE(po.paid_by, po.received_by, po.created_by)
    WHERE po.status = 'received'
  `).all() as OrderRow[];
}

/** One type per purchase: stock for orders and market runs, otherwise the type of its first line. */
function orderTypes(db: Db): Map<number, SpendType> {
  const types = new Map<number, SpendType>();
  if (!hasTable(db, 'purchase_order_lines')) return types;
  const rows = db.prepare(`
    SELECT po.id, po.kind,
      (SELECT l.expense_type FROM purchase_order_lines l WHERE l.order_id = po.id AND l.expense_type IS NOT NULL ORDER BY l.sort_order, l.id LIMIT 1) AS expense_type,
      (SELECT COUNT(*) FROM purchase_order_lines l WHERE l.order_id = po.id AND l.supply_id IS NOT NULL) AS stock_lines
    FROM purchase_orders po WHERE po.status = 'received'
  `).all() as Array<{ id: number; kind: string; expense_type: string | null; stock_lines: number }>;
  for (const r of rows) {
    const t = r.kind !== 'other' || r.stock_lines > 0 ? 'stock'
      : (EXPENSE_TYPES as readonly string[]).includes(String(r.expense_type)) ? (r.expense_type as ExpenseType) : 'other';
    types.set(r.id, t);
  }
  return types;
}

function payOutLine(r: PayOutRow, types: Map<number, SpendType>): MoneyOutLine {
  const tips = !r.order_id && (r.reason || '').trim().toLowerCase().startsWith(TIP_JAR);
  return {
    key: `m:${r.id}`,
    at: r.created_at,
    time: clockOf(r.created_at),
    by: r.by_name,
    kind: tips ? 'tips' : r.order_id ? 'purchase' : 'spending',
    source: 'till',
    what: (r.reason || '').trim() || (tips ? 'Tip jar' : 'Pay-out'),
    order: r.order_id ? { id: r.order_id, number: String(r.order_number), vendor: r.vendor_name } : null,
    type: tips ? 'tips' : r.order_id ? (types.get(r.order_id) ?? 'stock') : 'till_other',
    usdCents: Math.max(0, Number(r.amount_cents) || 0),
    khrRiel: Math.max(0, Number(r.amount_khr_riel) || 0),
  };
}

function ownerPaid(o: OrderRow): boolean {
  return o.payment_status !== 'unpaid' && o.paid_with === 'other';
}

function ownerLine(o: OrderRow, types: Map<number, SpendType>): MoneyOutLine {
  return {
    key: `p:${o.id}`,
    at: o.paid_at || o.received_at,
    time: clockOf(o.paid_at || o.received_at),
    by: o.by_name,
    kind: 'purchase',
    source: 'owner',
    what: o.vendor_name || o.number,
    order: { id: o.id, number: o.number, vendor: o.vendor_name },
    type: types.get(o.id) ?? 'stock',
    usdCents: Math.max(0, Number(o.total_usd_cents) || 0),
    khrRiel: Math.max(0, Number(o.total_khr_riel) || 0),
  };
}

function add(t: { usdCents: number; khrRiel: number }, l: { usdCents: number; khrRiel: number }): void {
  t.usdCents += l.usdCents;
  t.khrRiel += l.khrRiel;
}

export function moneyOutDay(date: string, db: Db = getDatabase()): MoneyOutDay {
  if (!isIsoDate(date)) throw new MoneyError(400, 'bad_date', 'Choose a date.');
  const types = orderTypes(db);
  const lines: MoneyOutLine[] = payOuts(db, date, date).map((r) => payOutLine(r, types));
  const win = windowMs(db, date, date);
  for (const o of orders(db)) if (ownerPaid(o) && inWindow(o.paid_at || o.received_at, win)) lines.push(ownerLine(o, types));
  lines.sort((a, b) => (a.at && b.at ? parseDbTimestamp(a.at).getTime() - parseDbTimestamp(b.at).getTime() : 0));
  const totals = { till: { usdCents: 0, khrRiel: 0 }, owner: { usdCents: 0, khrRiel: 0 }, tips: { usdCents: 0, khrRiel: 0 } };
  for (const l of lines) add(l.kind === 'tips' ? totals.tips : l.source === 'till' ? totals.till : totals.owner, l);
  return { date, lines, totals };
}

export function owedBills(today: string, db: Db = getDatabase()): { bills: OwedBill[]; total: { usdCents: number; khrRiel: number }; overdue: number; overdueTotal: { usdCents: number; khrRiel: number }; dueWeek: { usdCents: number; khrRiel: number } } {
  const empty = () => ({ usdCents: 0, khrRiel: 0 });
  if (!hasTable(db, 'purchase_orders')) return { bills: [], total: empty(), overdue: 0, overdueTotal: empty(), dueWeek: empty() };
  const rows = db.prepare(`
    SELECT o.id, o.number, o.vendor_id, o.vendor_name, o.vendor_invoice_number, o.received_at, o.due_date, o.total_usd_cents, o.total_khr_riel,
      v.payment_terms_days,
      (SELECT json_group_array(json_object('name', l.description, 'quantity', COALESCE(l.received_quantity, l.quantity), 'unit', l.unit, 'price', l.price_minor, 'currency', l.price_currency))
        FROM purchase_order_lines l WHERE l.order_id = o.id AND COALESCE(l.received_quantity, 1) > 0) AS lines_json
    FROM purchase_orders o LEFT JOIN vendors v ON v.id = o.vendor_id
    WHERE o.status = 'received' AND o.payment_status = 'unpaid'
    ORDER BY o.due_date IS NULL, o.due_date, o.received_at, o.id
  `).all() as Array<{ id: number; number: string; vendor_id: string | null; vendor_name: string | null; vendor_invoice_number: string | null; received_at: string | null; due_date: string | null; total_usd_cents: number; total_khr_riel: number; payment_terms_days: number | null; lines_json: string | null }>;
  const total = empty();
  const overdueTotal = empty();
  const dueWeek = empty();
  const week = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  let overdue = 0;
  const bills = rows.map((r) => {
    let lines: OwedBill['lines'] = [];
    try { lines = JSON.parse(r.lines_json || '[]'); } catch { lines = []; }
    const late = Boolean(r.due_date && r.due_date < today);
    const bill: OwedBill = {
      id: r.id, number: r.number, vendor: r.vendor_name, vendorId: r.vendor_id, termsDays: r.payment_terms_days, invoice: r.vendor_invoice_number, receivedAt: r.received_at,
      dueDate: r.due_date, overdue: late, dueSoon: Boolean(!late && r.due_date && r.due_date <= week),
      usdCents: Math.max(0, Number(r.total_usd_cents) || 0), khrRiel: Math.max(0, Number(r.total_khr_riel) || 0), lines,
    };
    add(total, bill);
    if (bill.overdue) { overdue += 1; add(overdueTotal, bill); }
    if (bill.dueSoon) add(dueWeek, bill);
    return bill;
  });
  return { bills, total, overdue, overdueTotal, dueWeek };
}

const ORDER: SpendType[] = ['stock', 'cleaning', 'repair', 'equipment', 'transport', 'music', 'other', 'till_other', 'tips'];

function period(db: Db, from: string, to: string, rate: number, types: Map<number, SpendType>, all: OrderRow[]): SpendingPeriod {
  const rows = new Map<SpendType, SpendingRow>();
  const put = (type: SpendType, l: { usdCents: number; khrRiel: number }) => {
    const row = rows.get(type) ?? { type, usdCents: 0, khrRiel: 0, count: 0 };
    add(row, l);
    row.count += 1;
    rows.set(type, row);
  };
  // What went out of the drawer (purchases paid from the till included).
  for (const r of payOuts(db, from, to)) { const l = payOutLine(r, types); put(l.type, l); }
  // What the owner or the bank paid. Bills still owed are counted once paid.
  const win = windowMs(db, from, to);
  for (const o of all) if (ownerPaid(o) && inWindow(o.paid_at || o.received_at, win)) { const l = ownerLine(o, types); put(l.type, l); }
  const list = ORDER.filter((t) => rows.has(t)).map((t) => rows.get(t) as SpendingRow);
  const spent = list.filter((r) => r.type !== 'tips');
  const totalUsdCents = spent.reduce((s, r) => s + r.usdCents, 0);
  const totalKhrRiel = spent.reduce((s, r) => s + r.khrRiel, 0);
  return { from, to, rows: list, totalUsdCents, totalKhrRiel, totalAsUsdCents: totalUsdCents + Math.round((totalKhrRiel / rate) * 100) };
}

export function spending(date: string, db: Db = getDatabase()): Spending {
  if (!isIsoDate(date)) throw new MoneyError(400, 'bad_date', 'Choose a date.');
  const rate = exchangeRate(db);
  const types = orderTypes(db);
  const all = orders(db);
  const dow = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
  const weekStart = addDays(date, -dow);
  const monthStart = `${date.slice(0, 8)}01`;
  const monthEnd = addDays(`${addDays(monthStart, 32).slice(0, 8)}01`, -1);
  return {
    date,
    rate,
    week: period(db, weekStart, addDays(weekStart, 6), rate, types, all),
    month: period(db, monthStart, monthEnd, rate, types, all),
  };
}
