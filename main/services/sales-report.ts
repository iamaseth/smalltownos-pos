/**
 * BackStreet Riverside — Office → Reports → Sales: any period (today to 12 months, or own dates),
 * compared with the period before or the same period last year.
 *
 * Money is counted the same way as Sales check: what was taken (payment lines), on the business
 * day it was taken (the day starts at the till's business-day start, e.g. 08:00). Refunds come
 * off. Sales before 20 Nov were imported from iB4 (9 Oct onwards) and count the same way.
 * Breakfast/lunch = taken 05:00–15:59, dinner = the rest (as the morning/night shift rule).
 */
import { dayBoundsInTimezone, getDatabase, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';

type Db = ReturnType<typeof getDatabase>;
const PAID = "('paid', 'partial', 'partially_paid', 'refunded', 'partially_refunded')";
const r2 = (n: number) => Math.round(n * 100) / 100;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export class SalesReportError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export type Compare = 'previous' | 'last_year' | 'none';

export interface SalesTotals {
  netSales: number; tickets: number; averageTicket: number; guests: number;
  discounts: number; free: number; voids: number; refunds: number;
  day: number; night: number;
}
export interface SalesRow { name: string; group?: string; quantity: number; sales: number; share: number; before?: number }
export interface SalesReport {
  from: string; to: string; days: number; compare: Compare;
  compareFrom: string | null; compareTo: string | null;
  firstSale: string | null;
  totals: SalesTotals; before: SalesTotals | null;
  bucket: 'day' | 'week' | 'month';
  trend: { label: string; start: string; day: number; night: number; before: number | null }[];
  categories: SalesRow[]; items: SalesRow[];
  hours: { hour: number; sales: number; tickets: number }[];
  weekdays: { day: string; sales: number; tickets: number; average: number }[];
  staff: { name: string; sales: number; tickets: number; averageTicket: number }[];
  payments: { method: string; sales: number; count: number; share: number }[];
}

function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000) + 1;
const minusYear = (date: string) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCFullYear(d.getUTCFullYear() - 1); return d.toISOString().slice(0, 10); };

/** Local wall-clock parts of a database timestamp. */
function localParts(utc: string, tz: string): { date: string; hour: number; weekday: number } {
  const d = parseDbTimestamp(utc);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), weekday: WEEKDAYS.indexOf(String(parts.weekday)) };
}

interface Line { billId: number; orderId: number; amount: number; method: string; at: string; takenBy: string }

function methodOf(line: Record<string, unknown>, qrIds: Set<number>, names: Map<number, string>): string {
  const raw = String(line.method || '').toLowerCase();
  const pm = Number(line.payment_method_id);
  if (raw === 'cash') return 'Cash';
  if (raw === 'card') return 'Card';
  if (raw === 'acleda' || qrIds.has(pm)) return 'QR (ACLEDA)';
  const n = names.get(pm);
  return n ? n.replace(/\s*\(manual\)\s*$/i, '') : raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Other';
}

function collect(db: Db, from: string, to: string): {
  lines: Line[]; startUtc: string; endUtc: string;
} {
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const [startUtc] = dayBoundsInTimezone(from, tz, dayStart);
  const [, endUtc] = dayBoundsInTimezone(to, tz, dayStart);
  const qrIds = new Set((db.prepare("SELECT id FROM payment_methods WHERE lower(name) LIKE 'acleda%'").all() as { id: number }[]).map((r) => Number(r.id)));
  const names = new Map((db.prepare('SELECT id, name FROM payment_methods').all() as { id: number; name: string }[]).map((r) => [Number(r.id), r.name]));
  const rows = db.prepare(`
    SELECT je.value AS line, b.id AS bill_id, b.order_id, u.name AS order_by,
      COALESCE(datetime(NULLIF(json_extract(je.value, '$.timestamp'), '')), datetime(NULLIF(b.paid_at, '')), datetime(b.created_at)) AS at
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    LEFT JOIN users u ON u.id = o.user_id
    JOIN json_each(CASE WHEN json_valid(b.payment_details) AND json_type(b.payment_details) = 'array' THEN b.payment_details ELSE '[]' END) je
    WHERE json_type(je.value) = 'object' AND b.payment_status IN ${PAID}
      AND COALESCE(datetime(NULLIF(json_extract(je.value, '$.timestamp'), '')), datetime(NULLIF(b.paid_at, '')), datetime(b.created_at)) >= datetime(?)
      AND COALESCE(datetime(NULLIF(json_extract(je.value, '$.timestamp'), '')), datetime(NULLIF(b.paid_at, '')), datetime(b.created_at)) < datetime(?)
  `).all(startUtc, endUtc) as { line: string; bill_id: number; order_id: number; order_by: string | null; at: string }[];
  const lines: Line[] = [];
  for (const r of rows) {
    let l: Record<string, unknown>;
    try { l = JSON.parse(r.line) as Record<string, unknown>; } catch { continue; }
    const amount = Number(l.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const method = methodOf(l, qrIds, names);
    if (method.toLowerCase() === 'wallet') continue;
    lines.push({
      billId: Number(r.bill_id), orderId: Number(r.order_id), amount, method, at: r.at,
      takenBy: (typeof l.taken_by_name === 'string' && l.taken_by_name) || r.order_by || 'Not known',
    });
  }
  return { lines, startUtc, endUtc };
}

function totalsFor(db: Db, lines: Line[], startUtc: string, endUtc: string, tz: string): SalesTotals {
  const bills = [...new Set(lines.map((l) => l.billId))];
  const orders = [...new Set(lines.map((l) => l.orderId))];
  let day = 0; let night = 0;
  for (const l of lines) {
    const h = localParts(l.at, tz).hour;
    if (h >= 5 && h < 16) day += l.amount; else night += l.amount;
  }
  const refunds = Number((db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS c FROM refunds WHERE created_at >= ? AND created_at < ?`).get(startUtc, endUtc) as { c: number }).c) / 100;
  let discounts = 0; let free = 0; let voids = 0; let guests = 0;
  const chunk = 500;
  for (let i = 0; i < bills.length; i += chunk) {
    const ids = bills.slice(i, i + chunk);
    discounts += Number((db.prepare(`SELECT COALESCE(SUM(discount_amount), 0) AS d FROM bills WHERE id IN (${ids.map(() => '?').join(',')})`).get(...ids) as { d: number }).d);
  }
  for (let i = 0; i < orders.length; i += chunk) {
    const ids = orders.slice(i, i + chunk);
    const q = ids.map(() => '?').join(',');
    const it = db.prepare(`
      SELECT COALESCE(SUM(CASE WHEN comped_at IS NOT NULL THEN COALESCE(subtotal, unit_price * quantity, 0) ELSE 0 END), 0) AS free,
             COALESCE(SUM(CASE WHEN voided_at IS NOT NULL OR status IN ('voided', 'cancelled') THEN COALESCE(subtotal, unit_price * quantity, 0) ELSE 0 END), 0) AS voids
      FROM order_items WHERE order_id IN (${q})
    `).get(...ids) as { free: number; voids: number };
    free += Number(it.free); voids += Number(it.voids);
    guests += Number((db.prepare(`SELECT COALESCE(SUM(COALESCE(guest_count, 0)), 0) AS g FROM orders WHERE id IN (${q})`).get(...ids) as { g: number }).g);
  }
  const net = lines.reduce((a, l) => a + l.amount, 0) - refunds;
  return {
    netSales: r2(net), tickets: bills.length, averageTicket: bills.length ? r2(net / bills.length) : 0, guests,
    discounts: r2(discounts), free: r2(free), voids: r2(voids), refunds: r2(refunds), day: r2(day), night: r2(night),
  };
}

/** Items and top-level menu groups sold on the bills in the period, scaled to what was paid. */
function itemRows(db: Db, lines: Line[]): { categories: Map<string, { q: number; s: number }>; items: Map<string, { q: number; s: number; g: string }> } {
  const paidByBill = new Map<number, { paid: number; orderId: number }>();
  for (const l of lines) {
    const e = paidByBill.get(l.billId) ?? { paid: 0, orderId: l.orderId };
    e.paid += l.amount;
    paidByBill.set(l.billId, e);
  }
  const categories = new Map<string, { q: number; s: number }>();
  const items = new Map<string, { q: number; s: number; g: string }>();
  const itemsOf = db.prepare(`
    SELECT oi.product_name, oi.quantity, COALESCE(oi.subtotal, oi.unit_price * oi.quantity, 0) AS amount,
      COALESCE(p2.name, c.name, 'Not in the menu now') AS grp
    FROM order_items oi
    LEFT JOIN products pr ON pr.id = oi.product_id
    LEFT JOIN categories c ON c.id = pr.category_id
    LEFT JOIN categories p2 ON p2.id = c.parent_id
    WHERE oi.order_id = ? AND oi.voided_at IS NULL AND oi.comped_at IS NULL AND COALESCE(oi.status, '') NOT IN ('voided', 'cancelled')
  `);
  const seenOrders = new Map<number, number>();
  for (const e of paidByBill.values()) {
    const rows = itemsOf.all(e.orderId) as { product_name: string; quantity: number; amount: number; grp: string }[];
    const sum = rows.reduce((a, r) => a + Math.max(0, Number(r.amount)), 0);
    if (!(sum > 0)) continue;
    // Split bills of one order: the money is each bill's payment; the quantity counts once.
    const qShare = seenOrders.has(e.orderId) ? 0 : 1;
    seenOrders.set(e.orderId, 1);
    for (const r of rows) {
      const money = (e.paid * Math.max(0, Number(r.amount))) / sum;
      const name = String(r.product_name || 'Item');
      const grp = String(r.grp).trim() || 'Other';
      const c = categories.get(grp) ?? { q: 0, s: 0 };
      c.q += Number(r.quantity) * qShare; c.s += money; categories.set(grp, c);
      const it = items.get(name) ?? { q: 0, s: 0, g: grp };
      it.q += Number(r.quantity) * qShare; it.s += money; items.set(name, it);
    }
  }
  return { categories, items };
}

export function salesReport(input: { from: unknown; to: unknown; compare?: unknown }, db: Db = getDatabase()): SalesReport {
  const { from, to } = input as { from: string; to: string };
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw new SalesReportError(400, 'Choose a start and end date.');
  const days = daysBetween(from, to);
  if (days > 400) throw new SalesReportError(400, 'Choose at most 13 months.');
  const compare: Compare = input.compare === 'last_year' || input.compare === 'none' ? input.compare : 'previous';
  const tz = tenantTimezone();

  const now = collect(db, from, to);
  const totals = totalsFor(db, now.lines, now.startUtc, now.endUtc, tz);

  let compareFrom: string | null = null; let compareTo: string | null = null;
  let before: SalesTotals | null = null; let prev: ReturnType<typeof collect> | null = null;
  if (compare !== 'none') {
    const monthToDate = from.slice(8) === '01' && from.slice(0, 7) === to.slice(0, 7);
    if (compare === 'last_year') { compareFrom = minusYear(from); compareTo = minusYear(to); }
    else if (monthToDate) {
      // A month (or this month so far): the same days of the month before (1–12 Nov for 1–12 Dec).
      const d = new Date(`${from}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1);
      compareFrom = d.toISOString().slice(0, 10);
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      compareTo = `${compareFrom.slice(0, 8)}${String(Math.min(Number(to.slice(8)), last)).padStart(2, '0')}`;
    } else { compareFrom = addDays(from, -days); compareTo = addDays(from, -1); }
    prev = collect(db, compareFrom, compareTo);
    before = totalsFor(db, prev.lines, prev.startUtc, prev.endUtc, tz);
  }

  // Trend buckets
  const bucket: SalesReport['bucket'] = days <= 45 ? 'day' : days <= 190 ? 'week' : 'month';
  const keyOf = (date: string): string => {
    if (bucket === 'day') return date;
    if (bucket === 'month') return date.slice(0, 7);
    const d = new Date(`${date}T12:00:00Z`); const wd = (d.getUTCDay() + 6) % 7; // Monday first
    return addDays(date, -wd);
  };
  const businessDate = (at: string) => {
    // The business day starts at e.g. 08:00: earlier sales belong to the day before.
    const lp = localParts(at, tz);
    const startHour = Number((tenantBusinessDayStartTime(db) || '00:00').slice(0, 2)) || 0;
    return lp.hour < startHour ? addDays(lp.date, -1) : lp.date;
  };
  const trendMap = new Map<string, { day: number; night: number; before: number }>();
  for (let d = from; d <= to; d = addDays(d, 1)) { const k = keyOf(d); if (!trendMap.has(k)) trendMap.set(k, { day: 0, night: 0, before: 0 }); }
  for (const l of now.lines) {
    const k = keyOf(businessDate(l.at)); const e = trendMap.get(k); if (!e) continue;
    const h = localParts(l.at, tz).hour;
    if (h >= 5 && h < 16) e.day += l.amount; else e.night += l.amount;
  }
  if (prev && compareFrom) {
    // Same position in the compared period (day 1 with day 1, week 1 with week 1…).
    const keys = [...trendMap.keys()];
    const prevKeys: string[] = [];
    for (let d = compareFrom; d <= (compareTo as string); d = addDays(d, 1)) { const k = keyOf(d); if (!prevKeys.includes(k)) prevKeys.push(k); }
    const prevSum = new Map<string, number>();
    for (const l of prev.lines) { const k = keyOf(businessDate(l.at)); prevSum.set(k, (prevSum.get(k) ?? 0) + l.amount); }
    keys.forEach((k, i) => { const pk = prevKeys[i]; const e = trendMap.get(k)!; e.before = pk ? (prevSum.get(pk) ?? 0) : 0; });
  }
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const trend = [...trendMap.entries()].map(([k0, e]) => {
    // The first week or month starts on the period's first day, not before it.
    const k = bucket === 'month' ? k0 : (k0 < from ? from : k0);
    return {
    start: bucket === 'month' ? `${k}-01` : k,
    label: bucket === 'month' ? `${monthNames[Number(k.slice(5, 7)) - 1]} ${k.slice(2, 4)}` : `${Number(k.slice(8, 10))} ${monthNames[Number(k.slice(5, 7)) - 1]}`,
    day: r2(e.day), night: r2(e.night), before: prev ? r2(e.before) : null,
    };
  });

  // Categories and items (with the compared period's sales for the change column)
  const cur = itemRows(db, now.lines);
  const old = prev ? itemRows(db, prev.lines) : null;
  const itemSales = [...cur.items.values()].reduce((a, x) => a + x.s, 0) || 1;
  const categories: SalesRow[] = [...cur.categories.entries()].map(([name, v]) => ({
    name, quantity: Math.round(v.q * 100) / 100, sales: r2(v.s), share: Math.round((v.s / itemSales) * 1000) / 10,
    ...(old ? { before: r2(old.categories.get(name)?.s ?? 0) } : {}),
  })).sort((a, b) => b.sales - a.sales);
  const items: SalesRow[] = [...cur.items.entries()].map(([name, v]) => ({
    name, group: v.g, quantity: Math.round(v.q * 100) / 100, sales: r2(v.s), share: Math.round((v.s / itemSales) * 1000) / 10,
    ...(old ? { before: r2(old.items.get(name)?.s ?? 0) } : {}),
  })).sort((a, b) => b.sales - a.sales);

  // Peak hours and weekdays
  const hourMap = new Map<number, { s: number; bills: Set<number> }>();
  const wdMap = new Map<number, { s: number; bills: Set<number>; dates: Set<string> }>();
  const staffMap = new Map<string, { s: number; bills: Set<number> }>();
  const payMap = new Map<string, { s: number; n: number }>();
  for (const l of now.lines) {
    const lp = localParts(l.at, tz);
    const h = hourMap.get(lp.hour) ?? { s: 0, bills: new Set<number>() }; h.s += l.amount; h.bills.add(l.billId); hourMap.set(lp.hour, h);
    const bd = businessDate(l.at); const wd = new Date(`${bd}T12:00:00Z`).getUTCDay();
    const w = wdMap.get(wd) ?? { s: 0, bills: new Set<number>(), dates: new Set<string>() }; w.s += l.amount; w.bills.add(l.billId); w.dates.add(bd); wdMap.set(wd, w);
    const st = staffMap.get(l.takenBy) ?? { s: 0, bills: new Set<number>() }; st.s += l.amount; st.bills.add(l.billId); staffMap.set(l.takenBy, st);
    const p = payMap.get(l.method) ?? { s: 0, n: 0 }; p.s += l.amount; p.n += 1; payMap.set(l.method, p);
  }
  const lineSum = now.lines.reduce((a, l) => a + l.amount, 0) || 1;
  const hours = [...hourMap.entries()].sort((a, b) => a[0] - b[0]).map(([hour, v]) => ({ hour, sales: r2(v.s), tickets: v.bills.size }));
  const weekdays = [1, 2, 3, 4, 5, 6, 0].map((wd) => { const v = wdMap.get(wd); return { day: WEEKDAYS[wd], sales: r2(v?.s ?? 0), tickets: v?.bills.size ?? 0, average: v && v.dates.size ? r2(v.s / v.dates.size) : 0 }; });
  const staff = [...staffMap.entries()].map(([name, v]) => ({ name, sales: r2(v.s), tickets: v.bills.size, averageTicket: v.bills.size ? r2(v.s / v.bills.size) : 0 })).sort((a, b) => b.sales - a.sales);
  const payments = [...payMap.entries()].map(([method, v]) => ({ method, sales: r2(v.s), count: v.n, share: Math.round((v.s / lineSum) * 1000) / 10 })).sort((a, b) => b.sales - a.sales);

  const first = db.prepare(`SELECT MIN(COALESCE(paid_at, created_at)) AS f FROM bills WHERE payment_status IN ${PAID}`).get() as { f: string | null };
  return {
    from, to, days, compare, compareFrom, compareTo,
    firstSale: first.f ? localParts(first.f, tz).date : null,
    totals, before, bucket, trend, categories, items, hours, weekdays, staff, payments,
  };
}
