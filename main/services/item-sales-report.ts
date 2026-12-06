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
 * - Extras (add-ons such as "Extra Coke" on a Jack & Coke) are NOT counted in the item they were
 *   added to: the item row shows the item alone, and each extra has its own row in an Extras
 *   section at the bottom, grouped by add-on group (like the old report's Modifier Sales). An
 *   item discount is shared between the item and its extras by value; the bill discount is shared
 *   over everything on the bill. Grand totals are unchanged: items + extras = what was sold.
 */
import type { Database } from 'better-sqlite3';
import ExcelJS from 'exceljs';
import { dayBoundsInTimezone, getDatabase, getSettingValue, tenantBusinessDayStartTime } from '../db';
import { resolveRegionalSnapshot } from '../countries';
import { toCsvRow } from '../lib/csv';

export const ITEM_SALES_MAX_DAYS = 62;
const NO_CATEGORY = 'No category';
const OTHER_EXTRAS = 'Other extras';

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
  /** Extras (add-ons), one group per add-on group. Empty when the menu has no extras. */
  extras: ItemSalesCategory[];
  /** Items only (without their extras). */
  itemTotals: ItemSalesTotals;
  /** Extras only. */
  extrasTotals: ItemSalesTotals;
  /** Everything sold: items + extras. */
  totals: ItemSalesTotals;
}

export interface ItemSalesTotals { quantity: number; price: number; discount: number; billDiscount: number; cost: number; totalSales: number }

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
      oi.id AS item_id, oi.product_id AS product_id, oi.product_name AS product_name,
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
    bill_id: number; paid_at: string; bill_discount: number; item_id: number; product_id: string; product_name: string;
    share: number | null; quantity: number; subtotal: number; discount: number;
  }>;

  // The extras chosen on those lines (price is per extra, per item; quantity is per item).
  const addonRows = db.prepare(`
    SELECT DISTINCT oia.id AS id, oia.order_item_id AS item_id, oia.addon_id AS addon_id, oia.addon_name AS name,
           COALESCE(oia.price, 0) AS price, COALESCE(oia.quantity, 1) AS quantity
    FROM order_item_addons oia
    JOIN order_items oi ON oi.id = oia.order_item_id
    JOIN bills b ON b.order_id = oi.order_id
    WHERE b.paid_at >= ? AND b.paid_at < ?
    ORDER BY oia.id
  `).all(windowStart, windowEnd) as Array<{ id: number; item_id: number; addon_id: string | null; name: string; price: number; quantity: number }>;
  const addonsByItem = new Map<number, typeof addonRows>();
  for (const a of addonRows) {
    const list = addonsByItem.get(a.item_id) || [];
    list.push(a);
    addonsByItem.set(a.item_id, list);
  }

  type Acc = { quantities: number[]; gross: number; discount: number; bill: number };
  const newAcc = (): Acc => ({ quantities: days.map(() => 0), gross: 0, discount: 0, bill: 0 });
  const acc = new Map<string, Acc>();
  const extraAcc = new Map<string, Acc>();
  const keyFor = (id: string, name: string) => `${id}\u0000${name}`;
  const getIn = (map: Map<string, Acc>, id: string, name: string) => {
    const k = keyFor(id, name);
    let a = map.get(k);
    if (!a) { a = newAcc(); map.set(k, a); }
    return a;
  };

  // One part per item and per extra on each line, so each can be counted on its own row.
  type Part = { target: Acc; quantity: number; gross: number; discount: number };

  // Group by bill so its discount can be shared over its own lines.
  for (let i = 0; i < lines.length;) {
    const billId = lines[i].bill_id;
    const group: typeof lines = [];
    while (i < lines.length && lines[i].bill_id === billId) group.push(lines[i++]);
    const day = dayIndex(group[0].paid_at);
    if (day < 0) continue;
    const parts: Part[] = [];
    for (const l of group) {
      const share = Number(l.share ?? 0);
      const lineQty = Number(l.quantity) * share;
      const lineGross = cents((Number(l.subtotal) + Number(l.discount)) * share);
      const lineExtras = (addonsByItem.get(Number(l.item_id)) || []).map((a) => ({
        a,
        quantity: Number(a.quantity) * lineQty,
        value: Number(a.price) * Number(a.quantity) * Number(l.quantity),
      }));
      // Split the line's (already rounded) gross between the item and its extras by their unrounded
      // values, so the parts always add up to the line exactly, even on split bills with tiny amounts.
      const fullGross = Number(l.subtotal) + Number(l.discount);
      const itemValue = Math.max(0, fullGross - lineExtras.reduce((s, e) => s + e.value, 0));
      const grosses = lineExtras.length ? shareCents(lineGross, [itemValue, ...lineExtras.map((e) => e.value)]) : [lineGross];
      if (lineExtras.length && !grosses.some((g) => g > 0)) grosses[0] = lineGross; // nothing to share by
      const lineParts: Part[] = [
        { target: getIn(acc, String(l.product_id), String(l.product_name)), quantity: lineQty, gross: grosses[0], discount: 0 },
        ...lineExtras.map((e, j) => ({ target: getIn(extraAcc, e.a.addon_id ?? '', String(e.a.name)), quantity: e.quantity, gross: grosses[j + 1], discount: 0 })),
      ];
      // An item discount covers the item and its extras: share it by value.
      const discounts = shareCents(cents(Number(l.discount) * share), lineParts.map((p) => p.gross));
      lineParts.forEach((p, j) => { p.discount = Math.min(discounts[j], p.gross); });
      const shared = lineParts.reduce((s, p) => s + p.discount, 0);
      const leftover = cents(Number(l.discount) * share) - shared;
      if (leftover > 0) lineParts[0].discount += leftover; // only when every part was zero-value
      parts.push(...lineParts);
    }
    const billShares = shareCents(cents(group[0].bill_discount), parts.map((p) => p.gross - p.discount));
    parts.forEach((p, j) => {
      p.target.quantities[day] += p.quantity;
      p.target.gross += p.gross;
      p.target.discount += p.discount;
      p.target.bill += billShares[j];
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
  const makeRow = (item: string, a: Acc | undefined, unitCost: number): ItemSalesRow => {
    const quantities = a ? a.quantities.map((q) => Math.round(q * 1000) / 1000) : days.map(() => 0);
    const quantity = quantities.reduce((s, q) => s + q, 0);
    const gross = a?.gross ?? 0;
    const discount = a?.discount ?? 0;
    const bill = a?.bill ?? 0;
    return {
      item, quantities, quantity: Math.round(quantity * 1000) / 1000,
      totalSales: gross / 100, discount: discount / 100, billDiscount: bill / 100,
      price: (gross - discount - bill) / 100, cost: round2(unitCost * quantity),
    };
  };
  const add = (category: string, item: string, a: Acc | undefined, unitCost: number) => {
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category)!.push(makeRow(item, a, unitCost));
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

  const toGroups = (map: Map<string, ItemSalesRow[]>): ItemSalesCategory[] => [...map].map(([name, rows]) => ({
    name, rows, totalSales: round2(rows.reduce((s, r) => s + r.totalSales, 0)),
  }));
  const categories = toGroups(byCategory);

  // Every extra on the menu (active, or sold in the period), in menu order, under its group.
  const addons = db.prepare(`
    SELECT a.id, a.name, a.is_active, g.name AS grp,
           COALESCE(g.sort_order, 1e9) AS g_order, COALESCE(a.sort_order, 0) AS a_order
    FROM addons a LEFT JOIN addon_groups g ON g.id = a.addon_group_id
    ORDER BY g_order, g.name, a_order, a.name
  `).all() as Array<{ id: string; name: string; is_active: number; grp: string | null }>;
  const byGroup = new Map<string, ItemSalesRow[]>();
  const usedExtras = new Set<string>();
  const addExtra = (group: string, name: string, a: Acc | undefined) => {
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group)!.push(makeRow(name, a, 0));
  };
  for (const a of addons) {
    const sold = [...extraAcc.keys()].filter((k) => k.startsWith(`${a.id}\u0000`));
    const group = a.grp || OTHER_EXTRAS;
    if (sold.length === 0) {
      if (a.is_active) addExtra(group, a.name, undefined);
      continue;
    }
    for (const k of sold) {
      usedExtras.add(k);
      addExtra(group, k.split('\u0000')[1], extraAcc.get(k));
    }
  }
  for (const [k, a] of extraAcc) { // extras no longer on the menu
    if (!usedExtras.has(k)) addExtra(OTHER_EXTRAS, k.split('\u0000')[1], a);
  }
  const extras = toGroups(byGroup);

  const totalsOf = (rows: ItemSalesRow[]): ItemSalesTotals => {
    const sum = (f: (r: ItemSalesRow) => number) => round2(rows.reduce((s, r) => s + f(r), 0));
    return {
      quantity: Math.round(rows.reduce((s, r) => s + r.quantity, 0) * 1000) / 1000,
      price: sum((r) => r.price), discount: sum((r) => r.discount), billDiscount: sum((r) => r.billDiscount),
      cost: sum((r) => r.cost), totalSales: sum((r) => r.totalSales),
    };
  };
  const itemRows = categories.flatMap((c) => c.rows);
  const extraRows = extras.flatMap((c) => c.rows);
  return {
    from, to, dayStart, timezone, windowStart, windowEnd, days, categories, extras,
    itemTotals: totalsOf(itemRows),
    extrasTotals: totalsOf(extraRows),
    totals: totalsOf([...itemRows, ...extraRows]),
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

function extrasColumns(r: ItemSalesReport): string[] {
  return ['Extras Group', 'Extra Name', ...r.days.map(dayLabel), 'Price', 'Discount', 'Bill Discount', 'Cost', 'Total Sales', 'Group Total'];
}

type Cell = string | number | null;
type Line = { kind: 'row' | 'total' | 'grand' | 'title' | 'head' | 'blank'; values: Cell[] };

/** The whole sheet below the header lines: items, then (if the menu has extras) the Extras section. */
function sheetLines(r: ItemSalesReport): Line[] {
  const out: Line[] = [{ kind: 'title', values: ['Item Sales Report'] }, { kind: 'head', values: columns(r) }];
  const groupRows = (groups: ItemSalesCategory[]) => {
    for (const c of groups) {
      c.rows.forEach((row, i) => out.push({ kind: 'row', values: [
        i === 0 ? c.name : null, row.item, ...row.quantities,
        row.price, row.discount, row.billDiscount, row.cost, row.totalSales, i === 0 ? c.totalSales : null,
      ] }));
    }
  };
  const dayQty = (groups: ItemSalesCategory[], i: number) =>
    Math.round(groups.reduce((s, c) => s + c.rows.reduce((t, row) => t + row.quantities[i], 0), 0) * 1000) / 1000;
  const totalLine = (kind: Line['kind'], label: string, groups: ItemSalesCategory[], t: ItemSalesTotals): Line => ({
    kind, values: [label, null, ...r.days.map((_, i) => dayQty(groups, i)), t.price, t.discount, t.billDiscount, t.cost, t.totalSales, t.totalSales],
  });

  groupRows(r.categories);
  const hasExtras = r.extras.length > 0;
  out.push(totalLine('total', hasExtras ? 'Items total' : 'Total', r.categories, r.itemTotals));
  if (!hasExtras) return out;
  out.push({ kind: 'blank', values: [] }, { kind: 'title', values: ['Extras Sales Report'] }, { kind: 'head', values: extrasColumns(r) });
  groupRows(r.extras);
  out.push(totalLine('total', 'Extras total', r.extras, r.extrasTotals));
  out.push({ kind: 'blank', values: [] });
  out.push(totalLine('grand', 'Total (items + extras)', [...r.categories, ...r.extras], r.totals));
  return out;
}

export function itemSalesCsv(r: ItemSalesReport, outlet: string, generated = new Date()): string {
  const lines = [...headerLines(r, outlet, generated).map((l) => toCsvRow([l])), ''];
  for (const line of sheetLines(r)) lines.push(line.kind === 'blank' ? '' : toCsvRow(line.values.map((v) => (v == null ? '' : v))));
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

export async function itemSalesXlsx(r: ItemSalesReport, outlet: string, generated = new Date()): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'BackStreet POS';
  const ws = wb.addWorksheet('Sheet1', { views: [{ state: 'frozen', xSplit: 3, ySplit: 8 }] });
  const font = { name: 'Arial', size: 10 };
  headerLines(r, outlet, generated).forEach((text, i) => { const c = ws.getCell(2 + i, 2); c.value = text; c.font = { ...font, bold: i === 0 }; });
  const money = '#,##0.00';
  const firstMoney = 2 + 2 + r.days.length; // column index of Price
  let rowNo = 7;
  let firstInSection = false;
  for (const line of sheetLines(r)) {
    const row = ws.getRow(rowNo++);
    if (line.kind === 'blank') continue;
    if (line.kind === 'title') {
      const c = row.getCell(2);
      c.value = line.values[0];
      c.font = { ...font, bold: true, size: 12 };
      continue;
    }
    if (line.kind === 'head') {
      line.values.forEach((label, i) => {
        const c = row.getCell(2 + i);
        c.value = label;
        c.font = { ...font, bold: true };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE7E6E6' } };
        c.alignment = { horizontal: i < 2 ? 'left' : 'center', vertical: 'middle', wrapText: true };
        c.border = { bottom: { style: 'thin' } };
      });
      firstInSection = true;
      continue;
    }
    const isTotal = line.kind === 'total' || line.kind === 'grand';
    line.values.forEach((v, j) => {
      const c = row.getCell(2 + j);
      c.value = v;
      c.font = { ...font, bold: isTotal || (j === 0 && v != null) };
      if (j >= 2 && typeof v === 'number') c.numFmt = 2 + j >= firstMoney ? money : '#,##0.###';
    });
    if (line.kind === 'row' && line.values[0] != null && !firstInSection) row.getCell(2).border = { top: { style: 'thin', color: { argb: 'FFBFBFBF' } } };
    if (isTotal) for (let j = 0; j < line.values.length; j++) row.getCell(2 + j).border = line.kind === 'grand' ? { top: { style: 'thin' }, bottom: { style: 'double' } } : { top: { style: 'thin' } };
    firstInSection = false;
  }
  ws.getColumn(1).width = 2;
  ws.getColumn(2).width = 22;
  ws.getColumn(3).width = 30;
  for (let j = 0; j < r.days.length; j++) ws.getColumn(4 + j).width = 7;
  for (let j = 0; j < 6; j++) ws.getColumn(firstMoney + j).width = 13;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
