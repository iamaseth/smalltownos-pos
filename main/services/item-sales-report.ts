/**
 * BackStreet: Item Sales Report for the accountant (one row per item, grouped by category,
 * one quantity column per business day), in the layout of his old system:
 *
 *   Category | Item Name | <day 1> … <day N> | Price | Discount | Bill Discount | Cost | Total Sales | Category Total
 *
 * - Business days run from the tenant's business-day start (06:00 at BackStreet) to just before
 *   the next one, in the tenant timezone. A sale belongs to the day its bill was paid.
 * - Same item rules as the daily sales export: paid bills only, split bills by their share,
 *   void / cancelled lines left out. Refunds are not taken off (they appear in cash reports).
 * - Total Sales = line value before any discount. Discount = item discounts, including Free.
 *   Bill Discount = the bill's own discount shared over its items by value (to the cent, so
 *   item shares add up to the bill). Price = Total Sales − Discount − Bill Discount (what was
 *   actually charged). Cost = the product's current cost × quantity (cost is not stored per sale).
 * - Every product in a category is listed, with zeros when it did not sell, like the old report.
 */
import type { Database } from 'better-sqlite3';
import ExcelJS from 'exceljs';
import { dayBoundsInTimezone, getDatabase, getSettingValue, tenantBusinessDayStartTime } from '../db';
import { resolveRegionalSnapshot } from '../countries';
import { toCsvRow } from '../lib/csv';

export const ITEM_SALES_MAX_DAYS = 62;
const NO_CATEGORY = 'No category';

export interface ItemSalesRow {
  item: string;
  quantities: number[]; // one per business day
  quantity: number;
  price: number;
  discount: number;
  billDiscount: number;
  cost: number;
  totalSales: number;
}

export interface ItemSalesCategory { name: string; rows: ItemSalesRow[]; totalSales: number }

export interface ItemSalesReport {
  from: string; // first business date (YYYY-MM-DD)
  to: string; // last business date
  dayStart: string; // e.g. 06:00
  timezone: string;
  windowStart: string; // UTC 'YYYY-MM-DD HH:MM:SS'
  windowEnd: string;
  days: string[];
  categories: ItemSalesCategory[];
  totals: { quantity: number; price: number; discount: number; billDiscount: number; cost: number; totalSales: number };
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const cents = (n: number) => Math.round(Number(n || 0) * 100);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`));

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function reportTimezone(): string {
  return resolveRegionalSnapshot({
    country: getSettingValue('country') ?? undefined,
    currency: getSettingValue('currency') ?? undefined,
    timezone: getSettingValue('timezone') ?? undefined,
  }).timezone;
}

export function validateItemSalesRange(from: unknown, to: unknown): { from: string; to: string } {
  const f = String(from ?? '');
  const t = String(to ?? '');
  if (!isDate(f) || !isDate(t)) throw Object.assign(new Error('from and to must be dates (YYYY-MM-DD)'), { statusCode: 400 });
  if (t < f) throw Object.assign(new Error('to must not be before from'), { statusCode: 400 });
  const days = Math.round((Date.parse(`${t}T12:00:00Z`) - Date.parse(`${f}T12:00:00Z`)) / 86_400_000) + 1;
  if (days > ITEM_SALES_MAX_DAYS) throw Object.assign(new Error(`At most ${ITEM_SALES_MAX_DAYS} days per report`), { statusCode: 400 });
  return { from: f, to: t };
}

/** Shares `amount` (cents) over `weights` (cents) by value, largest remainder, so shares add up exactly. */
export function shareCents(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (!amount || !total) return weights.map(() => 0);
  const exact = weights.map((w) => (amount * Math.max(0, w)) / total);
  const out = exact.map((x) => Math.floor(x));
  let left = amount - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k][1]] += 1;
  return out;
}

export function buildItemSalesReport(fromDate: string, toDate: string, db: Database = getDatabase()): ItemSalesReport {
  const { from, to } = validateItemSalesRange(fromDate, toDate);
  const timezone = reportTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const bounds = days.map((d) => dayBoundsInTimezone(d, timezone, dayStart));
  const windowStart = bounds[0][0];
  const windowEnd = bounds[bounds.length - 1][1];
  const dayIndex = (paidAt: string) => {
    for (let i = 0; i < bounds.length; i++) if (paidAt >= bounds[i][0] && paidAt < bounds[i][1]) return i;
    return -1;
  };

  // One row per sold line on a paid bill, with that bill's share of the line (split bills).
  const lines = db.prepare(`
    SELECT
      b.id AS bill_id, b.paid_at AS paid_at, COALESCE(b.discount_amount, 0) AS bill_discount,
      oi.product_id AS product_id, oi.product_name AS product_name,
      CASE WHEN b.split_group_id IS NULL OR b.split_group_id = ''
           THEN 1.0 ELSE (bi.quantity * 1.0 / COALESCE(bi.share_of, 1)) / NULLIF(oi.quantity, 0) END AS share,
      oi.quantity AS quantity, oi.subtotal AS subtotal, COALESCE(oi.discount_amount, 0) AS discount
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    JOIN order_items oi ON oi.order_id = o.id
    LEFT JOIN bill_items bi ON bi.bill_id = b.id AND bi.order_item_id = oi.id
    WHERE b.paid_at >= ? AND b.paid_at < ?
      AND (oi.status IS NULL OR oi.status NOT IN ('cancelled', 'voided', 'void_adjustment'))
      AND (b.split_group_id IS NULL OR b.split_group_id = '' OR bi.bill_id IS NOT NULL)
    ORDER BY b.id, oi.id
  `).all(windowStart, windowEnd) as Array<{
    bill_id: number; paid_at: string; bill_discount: number; product_id: string; product_name: string;
    share: number | null; quantity: number; subtotal: number; discount: number;
  }>;

  type Acc = { quantities: number[]; gross: number; discount: number; bill: number };
  const acc = new Map<string, Acc>();
  const keyFor = (productId: string, name: string) => `${productId}\u0000${name}`;
  const get = (productId: string, name: string) => {
    const k = keyFor(productId, name);
    let a = acc.get(k);
    if (!a) { a = { quantities: days.map(() => 0), gross: 0, discount: 0, bill: 0 }; acc.set(k, a); }
    return a;
  };

  // Group by bill so its discount can be shared over its own lines.
  for (let i = 0; i < lines.length;) {
    const billId = lines[i].bill_id;
    const group: typeof lines = [];
    while (i < lines.length && lines[i].bill_id === billId) group.push(lines[i++]);
    const day = dayIndex(group[0].paid_at);
    if (day < 0) continue;
    const nets = group.map((l) => cents(Number(l.subtotal) * Number(l.share ?? 0)));
    const billShares = shareCents(cents(group[0].bill_discount), nets);
    group.forEach((l, j) => {
      const share = Number(l.share ?? 0);
      const a = get(String(l.product_id), String(l.product_name));
      a.quantities[day] += Number(l.quantity) * share;
      a.gross += cents((Number(l.subtotal) + Number(l.discount)) * share);
      a.discount += cents(Number(l.discount) * share);
      a.bill += billShares[j];
    });
  }

  // Every product (active, or sold in the period), in menu order, under its category.
  const products = db.prepare(`
    SELECT p.id, p.name, COALESCE(p.cost, 0) AS cost, p.is_active, c.name AS category,
           COALESCE(c.sort_order, 1e9) AS c_order, COALESCE(p.sort_order, 0) AS p_order
    FROM products p LEFT JOIN categories c ON c.id = p.category_id
    ORDER BY c_order, c.name, p_order, p.name
  `).all() as Array<{ id: string; name: string; cost: number; is_active: number; category: string | null }>;

  const byCategory = new Map<string, ItemSalesRow[]>();
  const used = new Set<string>();
  const add = (category: string, item: string, a: Acc | undefined, unitCost: number) => {
    const quantities = a ? a.quantities.map((q) => Math.round(q * 1000) / 1000) : days.map(() => 0);
    const quantity = quantities.reduce((s, q) => s + q, 0);
    const gross = a?.gross ?? 0;
    const discount = a?.discount ?? 0;
    const bill = a?.bill ?? 0;
    const row: ItemSalesRow = {
      item, quantities, quantity: Math.round(quantity * 1000) / 1000,
      totalSales: gross / 100, discount: discount / 100, billDiscount: bill / 100,
      price: (gross - discount - bill) / 100, cost: round2(unitCost * quantity),
    };
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)!.push(row);
  };

  for (const p of products) {
    // A product can appear under more than one name if it was renamed: list each name sold.
    const sold = [...acc.keys()].filter((k) => k.startsWith(`${p.id}\u0000`));
    const category = p.category || NO_CATEGORY;
    if (sold.length === 0) {
      if (p.is_active) add(category, p.name, undefined, Number(p.cost));
      continue;
    }
    for (const k of sold) {
      used.add(k);
      add(category, k.split('\u0000')[1], acc.get(k), Number(p.cost));
    }
  }
  for (const [k, a] of acc) { // sold lines whose product no longer exists
    if (!used.has(k)) add(NO_CATEGORY, k.split('\u0000')[1], a, 0);
  }

  const categories: ItemSalesCategory[] = [...byCategory].map(([name, rows]) => ({
    name, rows, totalSales: round2(rows.reduce((s, r) => s + r.totalSales, 0)),
  }));
  const all = categories.flatMap((c) => c.rows);
  const sum = (f: (r: ItemSalesRow) => number) => round2(all.reduce((s, r) => s + f(r), 0));
  return {
    from, to, dayStart, timezone, windowStart, windowEnd, days, categories,
    totals: {
      quantity: Math.round(all.reduce((s, r) => s + r.quantity, 0) * 1000) / 1000,
      price: sum((r) => r.price), discount: sum((r) => r.discount), billDiscount: sum((r) => r.billDiscount),
      cost: sum((r) => r.cost), totalSales: sum((r) => r.totalSales),
    },
  };
}

// ---------- files ----------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = MONTHS.map((m) => m.slice(0, 3));
const dayLabel = (d: string) => `${Number(d.slice(8, 10))} ${SHORT[Number(d.slice(5, 7)) - 1]}`;
const longDate = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))} ${d.slice(0, 4)}`;

export function itemSalesFilename(r: Pick<ItemSalesReport, 'from' | 'to'>, ext: 'xlsx' | 'csv'): string {
  return `Item_Sales_Report_${longDate(r.from).replace(/ /g, '_')}_-_${longDate(r.to).replace(/ /g, '_')}.${ext}`;
}

function headerLines(r: ItemSalesReport, outlet: string, generated: Date): string[] {
  const endDate = addDays(r.to, 1);
  const [h, m] = r.dayStart.split(':').map(Number);
  const startClock = `${String(h).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}:00`;
  const endMinutes = (h * 60 + (m || 0) + 1439) % 1440;
  const endClock = `${String(Math.floor(endMinutes / 60)).padStart(2, '0')}:${String(endMinutes % 60).padStart(2, '0')}:59`;
  const gen = generated.toLocaleString('en-US', { timeZone: r.timezone, month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  return [
    `Item Sales Report Outlet Name: ${outlet}`,
    `Date From: ${r.from} ${startClock}`,
    `Date To: ${endMinutes < h * 60 + (m || 0) ? endDate : r.to} ${endClock}`,
    `Generated Date: ${gen}`,
  ];
}

function columns(r: ItemSalesReport): string[] {
  return ['Category', 'Item Name', ...r.days.map(dayLabel), 'Price', 'Discount', 'Bill Discount', 'Cost', 'Total Sales', 'Category Total'];
}

function bodyRows(r: ItemSalesReport): Array<Array<string | number | null>> {
  const out: Array<Array<string | number | null>> = [];
  for (const c of r.categories) {
    c.rows.forEach((row, i) => out.push([
      i === 0 ? c.name : null, row.item, ...row.quantities,
      row.price, row.discount, row.billDiscount, row.cost, row.totalSales, i === 0 ? c.totalSales : null,
    ]));
  }
  out.push(['Total', null, ...r.days.map((_, i) => Math.round(r.categories.reduce((s, c) => s + c.rows.reduce((t, row) => t + row.quantities[i], 0), 0) * 1000) / 1000),
    r.totals.price, r.totals.discount, r.totals.billDiscount, r.totals.cost, r.totals.totalSales, r.totals.totalSales]);
  return out;
}

export function itemSalesCsv(r: ItemSalesReport, outlet: string, generated = new Date()): string {
  const lines = [...headerLines(r, outlet, generated).map((l) => toCsvRow([l])), '', toCsvRow(['Item Sales Report']), toCsvRow(columns(r))];
  for (const row of bodyRows(r)) lines.push(toCsvRow(row.map((v) => (v == null ? '' : v))));
  return `﻿${lines.join('\r\n')}\r\n`;
}

export async function itemSalesXlsx(r: ItemSalesReport, outlet: string, generated = new Date()): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'BackStreet POS';
  const ws = wb.addWorksheet('Sheet1', { views: [{ state: 'frozen', xSplit: 3, ySplit: 8 }] });
  const font = { name: 'Arial', size: 10 };
  headerLines(r, outlet, generated).forEach((text, i) => { const c = ws.getCell(2 + i, 2); c.value = text; c.font = { ...font, bold: i === 0 }; });
  ws.getCell(7, 2).value = 'Item Sales Report';
  ws.getCell(7, 2).font = { ...font, bold: true, size: 12 };
  const head = ws.getRow(8);
  columns(r).forEach((label, i) => {
    const c = head.getCell(2 + i);
    c.value = label;
    c.font = { ...font, bold: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
    c.alignment = { horizontal: i < 2 ? 'left' : 'center', vertical: 'middle', wrapText: true };
    c.border = { bottom: { style: 'thin' } };
  });
  const money = '#,##0.00';
  const firstMoney = 2 + 2 + r.days.length; // column index of Price
  const rows = bodyRows(r);
  rows.forEach((values, i) => {
    const row = ws.getRow(9 + i);
    values.forEach((v, j) => {
      const c = row.getCell(2 + j);
      c.value = v;
      c.font = { ...font, bold: i === rows.length - 1 || (j === 0 && v != null) };
      if (j >= 2 && typeof v === 'number') c.numFmt = 2 + j >= firstMoney ? money : '#,##0.###';
    });
    if (values[0] != null && i > 0) row.getCell(2).border = { top: { style: 'thin', color: { argb: 'FFBFBFBF' } } };
    if (i === rows.length - 1) for (let j = 0; j < values.length; j++) row.getCell(2 + j).border = { top: { style: 'thin' } };
  });
  ws.getColumn(1).width = 2;
  ws.getColumn(2).width = 22;
  ws.getColumn(3).width = 30;
  for (let j = 0; j < r.days.length; j++) ws.getColumn(4 + j).width = 7;
  for (let j = 0; j < 6; j++) ws.getColumn(firstMoney + j).width = 13;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
