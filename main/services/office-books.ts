/**
 * BackStreet Office — books (owner only). Read only: each day's entries are worked out from what
 * the POS already stores, every time the page loads. Nothing is posted or stored except the
 * owner's choices (which account each menu group and spending kind goes to, and VAT).
 *
 * - Sales: every payment line of the day, the same lines and the same day as Office → Day, so
 *   cash, card and QR here are the Day view's boxes. Each bill's sales are split into food, drink
 *   and service charge by what was on the order; discounts and rounding are booked as they are.
 * - Money out: the Money out lines (till pay-outs and bills paid by the owner or the bank), each
 *   to the account of its kind. Tips to staff are not an expense and are not booked here.
 * - Dollars and riel are booked separately; each must balance on its own.
 */
import { getDatabase } from '../db';
import { officeDay } from './office-day';
import { moneyOutDay, type SpendType } from './office-money';
import { ACCOUNT_BY_CODE, BOOKABLE, OFFICE_ACCOUNTS, type OfficeAccount } from '../../shared/office-accounts';

type Db = ReturnType<typeof getDatabase>;

export class BooksError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

export type VatMode = 'none' | 'included';
export interface BooksSettings { groups: Record<string, string>; kinds: Record<string, string>; vat: VatMode }

export interface BookLine { code: string; name: string; debitUsd: number; creditUsd: number; debitKhr: number; creditKhr: number }
export interface BookEntry { key: string; title: string; lines: BookLine[] }
/** What was sold, for the Profit and loss: breakfast/lunch (morning shift) and dinner (night shift). */
export type SaleKind = 'food' | 'beer' | 'bar' | 'soft' | 'other';
export type SalesSplit = Record<'day' | 'night', Record<SaleKind, number>>;

export interface BooksDay {
  date: string;
  /** Food and drink sales (accounts 40100 + 40200) by shift and kind, unrounded dollars. */
  split: SalesSplit;
  entries: BookEntry[];
  totals: { debitUsd: number; creditUsd: number; debitKhr: number; creditKhr: number };
  checks: { balancedUsd: boolean; balancedKhr: boolean; matchesDay: boolean; dayTotals: { cash: number; card: number; qr: number; other: number } };
  /** Amounts that went to a holding account and need an account chosen. */
  needsAccount: { code: string; usd: number; khr: number }[];
  notBooked: { what: string; usd: number; khr: number }[];
  vat: VatMode;
}

const KEY = 'office_books_map';
const SALES_ACCOUNTS = new Set(['40100', '40200', '43000', '48000', '49000', '49999']);
const FOOD = ['ASIAN', 'SNACKS', 'WESTERN', 'FOOD', 'KITCHEN', 'KHMER'];
const DRINK = ['BEER', 'COCKTAILS', 'DRINKS', 'SPIRITS', 'WINE', 'BAR', 'COFFEE'];
export const DEFAULT_KINDS: Record<SpendType, string> = {
  stock: '50000', cleaning: '61400', repair: '61200', transport: '61800', equipment: '15000',
  music: '69999', other: '69999', till_other: '69999', tips: '',
};
const HOLDING = new Set(['49999', '69999']);
const MONEY = { cash: '10110', card: '10220', qr: '10230', other: '11000' } as const;

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 10 || s[4] !== '-' || s[7] !== '-') return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Top-level menu groups (categories with no parent). */
export function menuGroups(db: Db = getDatabase()): { id: string; name: string }[] {
  return (db.prepare('SELECT id, name FROM categories WHERE parent_id IS NULL AND deleted_at IS NULL AND COALESCE(is_active, 1) = 1 ORDER BY sort_order, name').all() as { id: string | number; name: string }[])
    .map((g) => ({ id: String(g.id), name: g.name }));
}

function defaultGroupAccount(name: string): string {
  const n = name.trim().toUpperCase();
  if (FOOD.includes(n)) return '40100';
  if (DRINK.includes(n)) return '40200';
  return '49999';
}

export function booksSettings(db: Db = getDatabase()): BooksSettings {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value?: string } | undefined;
  let saved: Partial<BooksSettings> = {};
  try { saved = row?.value ? JSON.parse(row.value) as Partial<BooksSettings> : {}; } catch { saved = {}; }
  const groups: Record<string, string> = {};
  for (const g of menuGroups(db)) {
    const s = saved.groups?.[String(g.id)];
    groups[String(g.id)] = s && BOOKABLE.has(s) ? s : defaultGroupAccount(g.name);
  }
  const kinds: Record<string, string> = {};
  for (const [k, def] of Object.entries(DEFAULT_KINDS)) {
    if (k === 'tips') continue;
    const s = saved.kinds?.[k];
    kinds[k] = s && BOOKABLE.has(s) ? s : def;
  }
  return { groups, kinds, vat: saved.vat === 'included' ? 'included' : 'none' };
}

export function saveBooksSettings(input: unknown, db: Db = getDatabase()): BooksSettings {
  const body = (input ?? {}) as { groups?: unknown; kinds?: unknown; vat?: unknown };
  const now = booksSettings(db);
  const pick = (from: unknown, into: Record<string, string>, allowed: (code: string) => boolean) => {
    if (!from || typeof from !== 'object') return;
    for (const [k, v] of Object.entries(from as Record<string, unknown>)) {
      if (!(k in into)) continue;
      if (typeof v !== 'string' || !BOOKABLE.has(v) || !allowed(v)) throw new BooksError(400, 'bad_account', 'Choose an account from the list.');
      into[k] = v;
    }
  };
  const typeOf = (code: string) => ACCOUNT_BY_CODE.get(code)?.type;
  pick(body.groups, now.groups, (c) => typeOf(c) === 'Revenue');
  pick(body.kinds, now.kinds, (c) => typeOf(c) === 'Expense' || typeOf(c) === 'Asset');
  if (body.vat !== undefined) {
    if (body.vat !== 'none' && body.vat !== 'included') throw new BooksError(400, 'bad_vat', 'Choose how VAT works.');
    now.vat = body.vat;
  }
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(KEY, JSON.stringify(now));
  return now;
}

/** Running totals by account, in cents and riel, before rounding. */
class Ledger {
  usd = new Map<string, number>(); // + debit, - credit, in dollars (unrounded)
  khr = new Map<string, number>();
  dr(code: string, usd: number, khr = 0) { this.usd.set(code, (this.usd.get(code) ?? 0) + usd); if (khr) this.khr.set(code, (this.khr.get(code) ?? 0) + khr); }
  cr(code: string, usd: number, khr = 0) { this.dr(code, -usd, -khr); }
  /** Lines in dollars rounded to cents; the rounding left over goes to the largest credit so it balances. */
  lines(order: string[]): BookLine[] {
    const codes = [...new Set([...this.usd.keys(), ...this.khr.keys()])];
    const cents = new Map(codes.map((c) => [c, Math.round((this.usd.get(c) ?? 0) * 100)]));
    const off = [...cents.values()].reduce((a, b) => a + b, 0);
    if (off !== 0) {
      const credits = codes.filter((c) => (cents.get(c) ?? 0) < 0).sort((x, y) => (cents.get(x) ?? 0) - (cents.get(y) ?? 0));
      const fix = credits[0] ?? codes[0];
      if (fix) cents.set(fix, (cents.get(fix) ?? 0) - off);
    }
    const rank = (c: string) => { const i = order.indexOf(c); return i < 0 ? 999 : i; };
    return codes
      .map((code) => {
        const c = cents.get(code) ?? 0;
        const k = Math.round(this.khr.get(code) ?? 0);
        return { code, name: ACCOUNT_BY_CODE.get(code)?.name ?? code, debitUsd: c > 0 ? c / 100 : 0, creditUsd: c < 0 ? -c / 100 : 0, debitKhr: k > 0 ? k : 0, creditKhr: k < 0 ? -k : 0 };
      })
      .filter((l) => l.debitUsd || l.creditUsd || l.debitKhr || l.creditKhr)
      .sort((x, y) => rank(x.code) - rank(y.code) || x.code.localeCompare(y.code));
  }
}

interface BillRow { id: number; order_id: number; subtotal: number; discount_amount: number; service_charge: number; delivery_charge: number; packaging_charge: number; tax_amount: number; round_off: number; total: number }

/** Share of an order's items in each top-level menu group. */
function groupMix(db: Db, orderId: number, cache: Map<number, Map<string, number>>): Map<string, number> {
  const hit = cache.get(orderId);
  if (hit) return hit;
  const rows = db.prepare(`
    SELECT CAST(COALESCE(p2.id, c.id) AS TEXT) AS grp, SUM(COALESCE(oi.subtotal, oi.unit_price * oi.quantity, 0)) AS amount
    FROM order_items oi
    LEFT JOIN products pr ON pr.id = oi.product_id
    LEFT JOIN categories c ON c.id = pr.category_id
    LEFT JOIN categories p2 ON p2.id = c.parent_id
    WHERE oi.order_id = ? AND oi.voided_at IS NULL AND oi.comped_at IS NULL AND COALESCE(oi.status, '') NOT IN ('voided', 'cancelled')
    GROUP BY grp
  `).all(orderId) as { grp: string | null; amount: number | null }[];
  const total = rows.reduce((a, r) => a + Math.max(0, Number(r.amount) || 0), 0);
  const mix = new Map<string, number>();
  for (const r of rows) {
    const amt = Math.max(0, Number(r.amount) || 0);
    if (total > 0 && amt > 0) mix.set(r.grp === null ? 'none' : String(r.grp), amt / total);
  }
  cache.set(orderId, mix);
  return mix;
}

const emptySplit = (): SalesSplit => ({
  day: { food: 0, beer: 0, bar: 0, soft: 0, other: 0 },
  night: { food: 0, beer: 0, bar: 0, soft: 0, other: 0 },
});

/**
 * Kind of an item by its menu group (top-level category), sub-group and the account the group books to:
 * BEER → beer (cigarettes kept apart), DRINKS / COFFEE → coffee & soft drinks, other drink groups
 * (cocktails, spirits, wine) → bar, food groups → food.
 */
function saleKind(account: string, root: string, leaf: string): SaleKind {
  const r = root.trim().toUpperCase();
  const l = leaf.trim().toUpperCase();
  if (account === '40100') return 'food';
  if (r === 'BEER') return l.startsWith('CIG') ? 'other' : 'beer';
  if (r === 'DRINKS' || r === 'COFFEE') return 'soft';
  return 'bar';
}

/** An order's items as shares by (group, kind), over the same total as groupMix. */
function kindMix(db: Db, orderId: number): { grp: string; root: string; leaf: string; share: number }[] {
  const rows = db.prepare(`
    SELECT CAST(COALESCE(p2.id, c.id) AS TEXT) AS grp, COALESCE(p2.name, c.name, '') AS root, COALESCE(c.name, '') AS leaf,
      SUM(COALESCE(oi.subtotal, oi.unit_price * oi.quantity, 0)) AS amount
    FROM order_items oi
    LEFT JOIN products pr ON pr.id = oi.product_id
    LEFT JOIN categories c ON c.id = pr.category_id
    LEFT JOIN categories p2 ON p2.id = c.parent_id
    WHERE oi.order_id = ? AND oi.voided_at IS NULL AND oi.comped_at IS NULL AND COALESCE(oi.status, '') NOT IN ('voided', 'cancelled')
    GROUP BY grp, root, leaf
  `).all(orderId) as { grp: string | null; root: string; leaf: string; amount: number | null }[];
  const total = rows.reduce((a, r) => a + Math.max(0, Number(r.amount) || 0), 0);
  if (!(total > 0)) return [];
  return rows.filter((r) => r.grp !== null && Number(r.amount) > 0)
    .map((r) => ({ grp: String(r.grp), root: r.root, leaf: r.leaf, share: Number(r.amount) / total }));
}

const ORDER = ['10110', '10105', '10220', '10230', '11000', '49000', '40100', '40200', '43000', '23300', '49999'];

export function booksDay(date: string, db: Db = getDatabase()): BooksDay {
  if (!isIsoDate(date)) throw new BooksError(400, 'bad_date', 'Choose a date.');
  const settings = booksSettings(db);
  const day = officeDay(date, db);
  const tickets = day.shifts.flatMap((s) => s.tickets);
  const dayTotals = { cash: 0, card: 0, qr: 0, other: 0 };
  for (const t of tickets) dayTotals[t.method] = r2(dayTotals[t.method] + t.amount);

  // Sales: what came in, by how it was paid, against what was sold.
  const sales = new Ledger();
  const paidByBill = new Map<number, number>();
  // Morning shift = breakfast/lunch, night shift = dinner (a sale with no shift goes by its time).
  const partOf = new Map<number, 'day' | 'night'>();
  for (const sh of day.shifts) {
    for (const t of sh.tickets) {
      const h = Number(t.time.slice(0, 2));
      const part = sh.part === 'morning' ? 'day' : sh.part === 'night' ? 'night' : (h >= 5 && h < 16 ? 'day' : 'night');
      if (!partOf.has(t.billId)) partOf.set(t.billId, part);
    }
  }
  const split = emptySplit();
  for (const t of tickets) {
    sales.dr(MONEY[t.method], t.amount);
    paidByBill.set(t.billId, (paidByBill.get(t.billId) ?? 0) + t.amount);
  }
  const billRow = db.prepare(`SELECT id, order_id, COALESCE(subtotal, 0) AS subtotal, COALESCE(discount_amount, 0) AS discount_amount, COALESCE(service_charge, 0) AS service_charge,
    COALESCE(delivery_charge, 0) AS delivery_charge, COALESCE(packaging_charge, 0) AS packaging_charge, COALESCE(tax_amount, 0) AS tax_amount, COALESCE(round_off, 0) AS round_off, COALESCE(total, 0) AS total
    FROM bills WHERE id = ?`);
  const mixCache = new Map<number, Map<string, number>>();
  for (const [billId, paid] of paidByBill) {
    const b = billRow.get(billId) as BillRow | undefined;
    if (!b || !(Number(b.total) > 0)) { sales.cr('49999', paid); continue; }
    const f = paid / Number(b.total);
    const items = (Number(b.subtotal) + Number(b.delivery_charge) + Number(b.packaging_charge)) * f;
    const mix = groupMix(db, Number(b.order_id), mixCache);
    if (mix.size === 0) sales.cr('49999', items);
    for (const [grp, share] of mix) sales.cr(grp === 'none' ? '49999' : (settings.groups[grp] ?? '49999'), items * share);
    const part = partOf.get(billId) ?? 'night';
    for (const k of kindMix(db, Number(b.order_id))) {
      const account = settings.groups[k.grp] ?? '49999';
      if (account === '40100' || account === '40200') split[part][saleKind(account, k.root, k.leaf)] += items * k.share;
    }
    sales.cr('43000', Number(b.service_charge) * f);
    sales.cr('23300', Number(b.tax_amount) * f);
    sales.dr('49000', Number(b.discount_amount) * f);
    sales.cr('49000', Number(b.round_off) * f);
    // Anything the bill's parts do not explain.
    const parts = Number(b.subtotal) + Number(b.delivery_charge) + Number(b.packaging_charge) + Number(b.service_charge) + Number(b.tax_amount) - Number(b.discount_amount) + Number(b.round_off);
    const rest = (Number(b.total) - parts) * f;
    if (Math.abs(rest) >= 0.005) sales.cr('49999', rest);
  }
  if (settings.vat === 'included') {
    for (const part of ['day', 'night'] as const) for (const k of Object.keys(split[part]) as SaleKind[]) split[part][k] -= split[part][k] / 11;
    // Menu prices include VAT: 1/11 of sales (after discounts) is VAT owed.
    for (const code of ['40100', '40200', '43000', '49000']) {
      const v = sales.usd.get(code) ?? 0; // credits are negative
      if (v) { sales.dr(code, -v / 11); sales.cr('23300', -v / 11); }
    }
  }

  const entries: BookEntry[] = [];
  const salesLines = sales.lines(ORDER);
  if (salesLines.length) entries.push({ key: 'sales', title: 'sales', lines: salesLines });

  // Money out.
  const money = moneyOutDay(date, db);
  const notBooked: BooksDay['notBooked'] = [];
  for (const l of money.lines) {
    if (l.kind === 'tips') { notBooked.push({ what: l.what, usd: l.usdCents / 100, khr: l.khrRiel }); continue; }
    const led = new Ledger();
    const to = settings.kinds[l.type] || '69999';
    led.dr(to, l.usdCents / 100, l.khrRiel);
    if (l.source === 'till') { led.cr('10110', l.usdCents / 100); if (l.khrRiel) led.cr('10105', 0, l.khrRiel); }
    else led.cr('39007', l.usdCents / 100, l.khrRiel);
    entries.push({ key: l.key, title: l.order ? `${l.order.vendor || l.order.number}` : l.what, lines: led.lines([to]) });
  }

  const totals = { debitUsd: 0, creditUsd: 0, debitKhr: 0, creditKhr: 0 };
  const holding = new Map<string, { usd: number; khr: number }>();
  for (const e of entries) for (const l of e.lines) {
    totals.debitUsd = r2(totals.debitUsd + l.debitUsd); totals.creditUsd = r2(totals.creditUsd + l.creditUsd);
    totals.debitKhr += l.debitKhr; totals.creditKhr += l.creditKhr;
    if (HOLDING.has(l.code)) {
      const h = holding.get(l.code) ?? { usd: 0, khr: 0 };
      h.usd = r2(h.usd + l.creditUsd + l.debitUsd); h.khr += l.creditKhr + l.debitKhr;
      holding.set(l.code, h);
    }
  }
  const salesIn = salesLines.filter((l) => Object.values(MONEY).includes(l.code as never));
  const got = (code: string) => r2(salesIn.filter((l) => l.code === code).reduce((a, l) => a + l.debitUsd, 0));
  const matchesDay = got(MONEY.cash) === dayTotals.cash && got(MONEY.card) === dayTotals.card && got(MONEY.qr) === dayTotals.qr && got(MONEY.other) === dayTotals.other;
  return {
    date,
    split,
    entries,
    totals,
    checks: { balancedUsd: totals.debitUsd === totals.creditUsd, balancedKhr: totals.debitKhr === totals.creditKhr, matchesDay, dayTotals },
    needsAccount: [...holding.entries()].map(([code, h]) => ({ code, usd: h.usd, khr: h.khr })),
    notBooked,
    vat: settings.vat,
  };
}

export interface BooksMonth {
  from: string; to: string; days: number;
  split: SalesSplit;
  accounts: Array<{ code: string; name: string; type: OfficeAccount['type']; toi: string | null; usd: number; khr: number }>;
  totals: { revenueUsd: number; expenseUsd: number; expenseKhr: number };
  balanced: boolean;
}

/** Totals by account for the month of `date`, up to `today`. Revenue is shown as a positive figure. */
export function booksMonth(date: string, today: string, db: Db = getDatabase()): BooksMonth {
  if (!isIsoDate(date) || !isIsoDate(today)) throw new BooksError(400, 'bad_date', 'Choose a date.');
  const from = `${date.slice(0, 8)}01`;
  const next = new Date(`${from}T12:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1); next.setUTCDate(0);
  const last = next.toISOString().slice(0, 10);
  const to = last < today ? last : today;
  const usd = new Map<string, number>();
  const khr = new Map<string, number>();
  let balanced = true;
  let days = 0;
  const split = emptySplit();
  for (let d = from; d <= to; ) {
    const b = booksDay(d, db);
    days += 1;
    if (!b.checks.balancedUsd || !b.checks.balancedKhr) balanced = false;
    for (const part of ['day', 'night'] as const) for (const k of Object.keys(split[part]) as SaleKind[]) split[part][k] += b.split[part][k];
    for (const e of b.entries) for (const l of e.lines) {
      usd.set(l.code, r2((usd.get(l.code) ?? 0) + l.debitUsd - l.creditUsd));
      khr.set(l.code, (khr.get(l.code) ?? 0) + l.debitKhr - l.creditKhr);
    }
    const n = new Date(`${d}T12:00:00Z`); n.setUTCDate(n.getUTCDate() + 1); d = n.toISOString().slice(0, 10);
  }
  const accounts = OFFICE_ACCOUNTS
    .filter((acc) => (usd.get(acc.code) ?? 0) !== 0 || (khr.get(acc.code) ?? 0) !== 0)
    .map((acc) => {
      const sign = acc.type === 'Revenue' || acc.type === 'Liability' || acc.type === 'Equity' ? -1 : 1;
      return { code: acc.code, name: acc.name, type: acc.type, toi: acc.toi, usd: r2(sign * (usd.get(acc.code) ?? 0)), khr: sign * (khr.get(acc.code) ?? 0) };
    });
  const revenueUsd = r2(accounts.filter((x) => x.type === 'Revenue').reduce((a, x) => a + x.usd, 0));
  const expenseUsd = r2(accounts.filter((x) => x.type === 'Expense').reduce((a, x) => a + x.usd, 0));
  const expenseKhr = accounts.filter((x) => x.type === 'Expense').reduce((a, x) => a + x.khr, 0);
  return { from, to, days, split, accounts, totals: { revenueUsd, expenseUsd, expenseKhr }, balanced };
}

export function isSalesAccount(code: string): boolean { return SALES_ACCOUNTS.has(code); }

export interface PlLine { code: string; name: string; toi: string | null; usd: number; khr: number }
export interface PlSection { key: 'sales' | 'cost' | 'expenses' | 'other'; lines: PlLine[]; usd: number; khr: number }
export interface ProfitAndLoss {
  from: string; to: string; days: number; rate: number; balanced: boolean;
  sections: PlSection[];
  grossProfitUsd: number; grossMarginPct: number | null;
  /**
   * Food and drink sales (accounts 40100 + 40200) by breakfast/lunch and dinner, in cents-rounded
   * dollars that add up exactly to those two accounts. Null when there were none.
   */
  salesSplit: { day: Record<SaleKind, number>; night: Record<SaleKind, number>; codes: string[] } | null;
  /** Net profit in dollars, riel spending shown apart and converted at the rate for `netAsUsd`. */
  netUsd: number; netKhr: number; netAsUsd: number;
}

const COST_CODES = /^5/;

/** Round the split to cents; any cents left over (rounding) go on the biggest line so it matches the accounts. */
function roundSplit(split: SalesSplit, accountLines: PlLine[]): ProfitAndLoss['salesSplit'] {
  if (accountLines.length === 0) return null;
  const target = Math.round(accountLines.reduce((a, l) => a + l.usd, 0) * 100);
  const cents: { part: 'day' | 'night'; kind: SaleKind; c: number }[] = [];
  for (const part of ['day', 'night'] as const) for (const kind of Object.keys(split[part]) as SaleKind[]) cents.push({ part, kind, c: Math.round(split[part][kind] * 100) });
  const off = target - cents.reduce((a, x) => a + x.c, 0);
  const big = cents.reduce((a, x) => (x.c > a.c ? x : a), cents[0]);
  big.c += off;
  const out = { day: { food: 0, beer: 0, bar: 0, soft: 0, other: 0 }, night: { food: 0, beer: 0, bar: 0, soft: 0, other: 0 }, codes: accountLines.map((l) => l.code) };
  for (const x of cents) out[x.part][x.kind] = x.c / 100;
  return out;
}
const OTHER_CODES = new Set(['80000', '80500', '90000', '90500', '95000']);

/** Profit and Loss for the month of `date`, from the books (revenue and expense accounts only). */
export function profitAndLoss(date: string, today: string, db: Db = getDatabase()): ProfitAndLoss {
  const m = booksMonth(date, today, db);
  const rateRow = db.prepare("SELECT value FROM settings WHERE key = 'usd_khr_exchange_rate'").get() as { value?: string } | undefined;
  const rate = Number(rateRow?.value) > 0 ? Number(rateRow?.value) : 4000;
  const pick = (f: (a: BooksMonth['accounts'][number]) => boolean, key: PlSection['key']): PlSection => {
    const lines = m.accounts.filter(f).map((a) => ({ code: a.code, name: a.name, toi: a.toi, usd: a.usd, khr: a.khr }));
    return { key, lines, usd: r2(lines.reduce((s, l) => s + l.usd, 0)), khr: lines.reduce((s, l) => s + l.khr, 0) };
  };
  const sales = pick((a) => a.type === 'Revenue' && !OTHER_CODES.has(a.code), 'sales');
  const cost = pick((a) => a.type === 'Expense' && COST_CODES.test(a.code) && a.code !== '50012', 'cost');
  const expenses = pick((a) => a.type === 'Expense' && (!COST_CODES.test(a.code) || a.code === '50012') && !OTHER_CODES.has(a.code), 'expenses');
  const other = pick((a) => OTHER_CODES.has(a.code), 'other');
  // Other: income is positive, costs negative.
  const otherUsd = r2(other.lines.reduce((s, l) => s + (ACCOUNT_BY_CODE.get(l.code)?.type === 'Revenue' ? l.usd : -l.usd), 0));
  const otherKhr = other.lines.reduce((s, l) => s + (ACCOUNT_BY_CODE.get(l.code)?.type === 'Revenue' ? l.khr : -l.khr), 0);
  const grossProfitUsd = r2(sales.usd - cost.usd);
  const netUsd = r2(grossProfitUsd - expenses.usd + otherUsd);
  const netKhr = sales.khr - cost.khr - expenses.khr + otherKhr;
  const salesSplit = roundSplit(m.split, sales.lines.filter((l) => l.code === '40100' || l.code === '40200'));
  return {
    from: m.from, to: m.to, days: m.days, rate, balanced: m.balanced,
    sections: [sales, cost, expenses, other],
    salesSplit,
    grossProfitUsd,
    grossMarginPct: sales.usd > 0 ? Math.round((grossProfitUsd / sales.usd) * 1000) / 10 : null,
    netUsd, netKhr, netAsUsd: r2(netUsd + netKhr / rate),
  };
}

export interface TaxMonth {
  from: string; to: string; complete: boolean; dueOn: string; vat: VatMode; rate: number;
  turnoverUsd: number;
  prepayment: { rate: number; baseUsd: number; usd: number };
  vatReturn: { outputUsd: number; inputUsd: number; payableUsd: number } | null;
  withholding: { usd: number; recorded: boolean };
  salary: { recorded: boolean };
}

/** The month's figures for the GDT monthly return, from the books. Read only; nothing is filed. */
export function taxMonth(date: string, today: string, db: Db = getDatabase()): TaxMonth {
  const m = booksMonth(date, today, db);
  const pl = profitAndLoss(date, today, db);
  const settings = booksSettings(db);
  const acct = (code: string) => m.accounts.find((a) => a.code === code)?.usd ?? 0;
  const sales = pl.sections.find((x) => x.key === 'sales')?.usd ?? 0;
  const next = new Date(`${m.from}T12:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1); next.setUTCDate(25);
  const last = new Date(`${m.from}T12:00:00Z`); last.setUTCMonth(last.getUTCMonth() + 1); last.setUTCDate(0);
  const output = r2(acct('23300'));
  const input = r2(acct('14300'));
  return {
    from: m.from, to: m.to, complete: m.to === last.toISOString().slice(0, 10) && m.to < today,
    dueOn: next.toISOString().slice(0, 10), vat: settings.vat, rate: pl.rate,
    turnoverUsd: sales,
    prepayment: { rate: 1, baseUsd: sales, usd: r2(sales * 0.01) },
    vatReturn: settings.vat === 'included' ? { outputUsd: output, inputUsd: input, payableUsd: r2(output - input) } : null,
    withholding: { usd: r2(acct('23400')), recorded: m.accounts.some((a) => a.code === '23400') },
    salary: { recorded: m.accounts.some((a) => a.code === '62000') },
  };
}
