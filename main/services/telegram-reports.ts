import fs from 'fs';
import { dayBoundsInTimezone, getDatabase, localDateInTimezone, tenantBusinessDayStartTime } from '../db';
import { buildDailySalesExportDataset } from './daily-sales-export';
import { serializeDailySalesExportCsv } from './daily-sales-export-files';
import { listSupplies } from './supplies';
import { getTenantCurrency } from './refund';
import { getCurrencyMinorUnitFactor } from '../countries';
import { computeDayAggregates, expectedCashFromAggregates, paymentMethodBreakdown, tenantTimezone } from '../routes/cash-closures';
import { buildCogsReport, buildWeeklyReport, mondayOf, periodSummary, shiftDate } from '../routes/reports';
import { buildTextPdf, pdfRow, type PdfLine } from '../lib/simple-pdf';
import { toCsvRow } from '../lib/csv';
import { TIP_JAR_REASON_PREFIX } from '../lib/tips';

type Db = ReturnType<typeof getDatabase>;

export const TELEGRAM_REPORT_TYPES = ['daily', 'shift', 'weekly', 'low_stock', 'purchasing', 'monthly_items'] as const;
export type TelegramReportType = typeof TELEGRAM_REPORT_TYPES[number];

export interface TelegramAttachment { filename: string; contentType: string; data: Buffer }
/** `parts` sends pre-split messages as given (e.g. monospace printout blocks that must not be cut). */
export interface TelegramReport { title: string; html: string; attachments: TelegramAttachment[]; parts?: string[] }
export interface ReportOptions { pdf: boolean; csv: boolean }

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function businessName(db: Db): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'business_name'").get() as { value?: string } | undefined;
  return row?.value?.trim() || 'POS';
}

function moneyFormatter(db: Db) {
  const currency = getTenantCurrency(db);
  const factor = getCurrencyMinorUnitFactor(currency);
  let formatter: Intl.NumberFormat;
  try {
    formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: factor === 1 ? 0 : 2 });
  } catch {
    formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
  }
  return { money: (amount: number) => formatter.format(amount), cents: (minor: number) => formatter.format(minor / factor) };
}

const percent = (value: number | null | undefined) => (value === null || value === undefined ? '-' : `${Math.round(value)}%`);
const prettyDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export function currentBusinessDate(db: Db = getDatabase(), now: Date = new Date()): string {
  return localDateInTimezone(now, tenantTimezone(), tenantBusinessDayStartTime(db));
}

function pre(rows: string[]): string {
  return `<pre>${escapeHtml(rows.join('\n'))}</pre>`;
}

function lowStockRows(db: Db) {
  return listSupplies(db, { lowStockOnly: true }).map((s) => ({ name: s.name, stock: s.stock_quantity, unit: s.base_unit, threshold: s.low_stock_threshold }));
}

export function buildDailyReport(db: Db, businessDate: string, options: ReportOptions): TelegramReport {
  const { money, cents } = moneyFormatter(db);
  const dataset = buildDailySalesExportDataset(businessDate, db);
  const summary = dataset.summary;
  const aggregates = computeDayAggregates(db, businessDate);
  const closure = db.prepare(`SELECT expected_cash_cents, counted_cash_cents, variance_cents, z_number FROM cash_closures WHERE scope = 'day' AND business_date = ?`)
    .get(businessDate) as { expected_cash_cents: number; counted_cash_cents: number; variance_cents: number; z_number: number } | undefined;
  const cogs = buildCogsReport(db, businessDate, businessDate, 'week').totals;
  const topItems = [...dataset.items].sort((a, b) => b.net_item_sales - a.net_item_sales).slice(0, 5);
  const lowStock = lowStockRows(db);
  const title = `Daily summary ${prettyDate(businessDate)}`;
  const expectedCash = closure ? closure.expected_cash_cents : expectedCashFromAggregates(aggregates);

  const salesRows = [
    `Bills          ${summary.paid_bill_count}`,
    `Gross          ${money(summary.gross_collected)}`,
    `Refunds        ${money(summary.refunds_issued)}`,
    `Discounts      ${money(summary.discount_total)}`,
    `Net collected  ${money(summary.net_collected)}`,
    cogs.costedSales > 0 ? `Cost of goods  ${money(cogs.cost)} (${percent(cogs.costPercent)} of costed sales)` : 'Cost of goods  no costed recipes sold',
  ];
  const paymentRows = summary.payment_methods.map((p) => `${(p.method.charAt(0).toUpperCase() + p.method.slice(1)).slice(0, 18).padEnd(18)} ${money(p.total)}`);
  const cashRows = closure
    ? [`Expected       ${cents(closure.expected_cash_cents)}`, `Counted        ${cents(closure.counted_cash_cents)}`, `Difference     ${cents(closure.variance_cents)}`, `Z number       ${closure.z_number}`]
    : [`Expected       ${cents(expectedCash)}`, 'Day not closed yet'];
  const topRows = topItems.map((i) => `${i.product_name.slice(0, 22).padEnd(22)} ${String(i.quantity).padStart(4)} ${money(i.net_item_sales)}`);

  const html = [
    `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>`,
    '', '<b>Sales</b>', pre(salesRows),
    '<b>Payments</b>', pre(paymentRows.length ? paymentRows : ['No payments']),
    '<b>Cash</b>', pre(cashRows),
    '<b>Best sellers</b>', pre(topRows.length ? topRows : ['No sales']),
    lowStock.length ? `<b>Low stock (${lowStock.length})</b>\n${pre(lowStock.slice(0, 10).map((s) => `${s.name.slice(0, 24).padEnd(24)} ${s.stock} ${s.unit}`))}` : '',
  ].filter((part) => part !== '').join('\n');

  const attachments: TelegramAttachment[] = [];
  if (options.pdf) {
    const lines: PdfLine[] = [
      { text: `${businessName(db)} - ${title}`, bold: true, size: 15, gap: 4 },
      { text: 'Sales', bold: true, size: 12, gap: 8 }, ...salesRows.map((t) => ({ text: t, mono: true })),
      { text: 'Payments', bold: true, size: 12, gap: 8 }, ...(paymentRows.length ? paymentRows : ['No payments']).map((t) => ({ text: t, mono: true })),
      { text: 'Cash', bold: true, size: 12, gap: 8 }, ...cashRows.map((t) => ({ text: t, mono: true })),
      { text: 'Items sold', bold: true, size: 12, gap: 8 },
      { text: pdfRow(['Item', 'Qty', 'Net'], [34, 6, 14]), mono: true, bold: true },
      ...[...dataset.items].sort((a, b) => b.net_item_sales - a.net_item_sales).map((i) => ({ text: pdfRow([i.product_name, i.quantity, money(i.net_item_sales)], [34, 6, 14]), mono: true })),
    ];
    attachments.push({ filename: `daily-summary-${businessDate}.pdf`, contentType: 'application/pdf', data: buildTextPdf(lines) });
  }
  if (options.csv) {
    attachments.push({ filename: `daily-sales-${businessDate}-items.csv`, contentType: 'text/csv', data: Buffer.from(`﻿${serializeDailySalesExportCsv(dataset, 'items')}`, 'utf8') });
  }
  return { title, html, attachments };
}

export function buildWeeklyManagementReport(db: Db, anyDateInWeek: string, options: ReportOptions): TelegramReport {
  const { money } = moneyFormatter(db);
  const weekStart = mondayOf(anyDateInWeek);
  const weekly = buildWeeklyReport(db, weekStart, true);
  const cogs = buildCogsReport(db, weekStart, shiftDate(weekStart, 6), 'week');
  const title = `Weekly report ${prettyDate(weekly.weekStart)} - ${prettyDate(weekly.weekEnd)}`;
  const change = weekly.previous.net > 0 ? Math.round(((weekly.total.net - weekly.previous.net) / weekly.previous.net) * 100) : null;
  const dayRows = weekly.days.map((d) => `${prettyDate(d.date).replace(/ \d{4}$/, '').padEnd(11)} ${String(d.orders).padStart(4)} ${money(d.net).padStart(11)}`);
  const costed = cogs.items.filter((i) => i.cost !== null);
  const topProfit = [...costed].sort((a, b) => (b.profit ?? 0) - (a.profit ?? 0)).slice(0, 5);
  const lowMargin = costed.filter((i) => i.net > 0 && (i.profit ?? 0) / i.net < 0.55).slice(0, 5);
  const headline = [
    `Net sales      ${money(weekly.total.net)}${change === null ? '' : ` (${change >= 0 ? '+' : ''}${change}% vs last week)`}`,
    `Orders         ${weekly.total.orders}`,
    `Average bill   ${money(weekly.total.averageBill ?? 0)}`,
    ...(cogs.totals.costedSales > 0 ? [
      `Cost of goods  ${money(cogs.totals.cost)} (${percent(cogs.totals.costPercent)})`,
      `Gross profit   ${money(cogs.totals.grossProfit)} (margin ${percent(cogs.totals.margin)})`,
    ] : ['Cost of goods  no costed recipes sold']),
    `No recipe      ${cogs.totals.uncostedItems} items, ${money(cogs.totals.uncostedSales)} of sales`,
  ];
  const html = [
    `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>`, '', pre(headline),
    '<b>By day</b>', pre(dayRows),
    topProfit.length ? `<b>Most profitable</b>\n${pre(topProfit.map((i) => `${i.name.slice(0, 22).padEnd(22)} ${money(i.profit ?? 0)}`))}` : '',
    lowMargin.length ? `<b>Margin under 55%</b>\n${pre(lowMargin.map((i) => `${i.name.slice(0, 22).padEnd(22)} ${percent(((i.profit ?? 0) / i.net) * 100)}`))}` : '',
  ].filter((part) => part !== '').join('\n');

  const attachments: TelegramAttachment[] = [];
  if (options.pdf) {
    const lines: PdfLine[] = [
      { text: `${businessName(db)} - ${title}`, bold: true, size: 15, gap: 4 },
      ...headline.map((t) => ({ text: t, mono: true })),
      { text: 'By day', bold: true, size: 12, gap: 8 },
      { text: pdfRow(['Day', 'Orders', 'Net'], [16, 8, 14]), mono: true, bold: true },
      ...weekly.days.map((d) => ({ text: pdfRow([prettyDate(d.date), d.orders, money(d.net)], [16, 8, 14]), mono: true })),
      { text: 'Items and cost of goods', bold: true, size: 12, gap: 8 },
      { text: pdfRow(['Item', 'Sold', 'Sales', 'Cost', 'Profit', 'Margin'], [26, 5, 11, 10, 11, 7]), mono: true, bold: true },
      ...costed.map((i) => ({ text: pdfRow([i.name, i.quantity, money(i.net), money(i.cost ?? 0), money(i.profit ?? 0), percent(i.net > 0 ? ((i.profit ?? 0) / i.net) * 100 : null)], [26, 5, 11, 10, 11, 7]), mono: true })),
    ];
    attachments.push({ filename: `weekly-report-${weekly.weekStart}.pdf`, contentType: 'application/pdf', data: buildTextPdf(lines) });
  }
  if (options.csv) {
    const rows = [toCsvRow(['item', 'category', 'sold', 'sales', 'cost_each', 'total_cost', 'gross_profit'])];
    for (const i of cogs.items) rows.push(toCsvRow([i.name, i.category ?? '', i.quantity, i.net.toFixed(2), i.unitCost === null ? '' : i.unitCost.toFixed(2), i.cost === null ? '' : i.cost.toFixed(2), i.profit === null ? '' : i.profit.toFixed(2)]));
    attachments.push({ filename: `weekly-items-${weekly.weekStart}.csv`, contentType: 'text/csv', data: Buffer.from(`﻿${rows.join('\r\n')}\r\n`, 'utf8') });
  }
  return { title, html, attachments };
}

export function buildPeriodReport(db: Db, startDate: string, endDate: string, options: ReportOptions): TelegramReport {
  const { money } = moneyFormatter(db);
  const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1;
  const current = periodSummary(db, startDate, endDate).summary;
  const previous = periodSummary(db, shiftDate(startDate, -days), shiftDate(startDate, -1)).summary;
  const cogs = buildCogsReport(db, startDate, endDate, days > 62 ? 'month' : 'week');
  const payments = paymentMethodBreakdown(db, { startDate, endDate, paidOnly: true });
  const title = `Sales summary ${prettyDate(startDate)} - ${prettyDate(endDate)}`;
  const change = previous.netSales > 0 ? Math.round(((current.netSales - previous.netSales) / previous.netSales) * 100) : null;
  const headline = [
    `Net sales      ${money(current.netSales)}${change === null ? '' : ` (${change >= 0 ? '+' : ''}${change}% vs previous ${days} days)`}`,
    `Orders         ${current.orders}`,
    `Average bill   ${money(current.averageBill)}`,
    `Discounts      ${money(current.discounts)}`,
    `Refunds        ${money(current.refunds)}`,
    ...(cogs.totals.costedSales > 0 ? [
      `Cost of goods  ${money(cogs.totals.cost)} (${percent(cogs.totals.costPercent)})`,
      `Gross profit   ${money(cogs.totals.grossProfit)} (margin ${percent(cogs.totals.margin)})`,
    ] : ['Cost of goods  no costed recipes sold']),
  ];
  const paymentRows = payments.map((p) => `${(p.method.charAt(0).toUpperCase() + p.method.slice(1)).slice(0, 18).padEnd(18)} ${money(p.total)}`);
  const top = [...cogs.items].sort((a, b) => b.net - a.net).slice(0, 8);
  const topRows = top.map((i) => `${i.name.slice(0, 22).padEnd(22)} ${String(i.quantity).padStart(5)} ${money(i.net)}`);
  const html = [
    `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>`, '', pre(headline),
    '<b>Payments</b>', pre(paymentRows.length ? paymentRows : ['No payments']),
    topRows.length ? `<b>Best sellers</b>\n${pre(topRows)}` : '',
  ].filter((part) => part !== '').join('\n');

  const attachments: TelegramAttachment[] = [];
  if (options.pdf) {
    const lines: PdfLine[] = [
      { text: `${businessName(db)} - ${title}`, bold: true, size: 15, gap: 4 },
      ...headline.map((t) => ({ text: t, mono: true })),
      { text: 'Payments', bold: true, size: 12, gap: 8 }, ...(paymentRows.length ? paymentRows : ['No payments']).map((t) => ({ text: t, mono: true })),
      { text: 'Items', bold: true, size: 12, gap: 8 },
      { text: pdfRow(['Item', 'Sold', 'Sales', 'Cost', 'Profit'], [28, 6, 12, 11, 11]), mono: true, bold: true },
      ...[...cogs.items].sort((a, b) => b.net - a.net).map((i) => ({ text: pdfRow([i.name, i.quantity, money(i.net), i.cost === null ? '-' : money(i.cost), i.profit === null ? '-' : money(i.profit)], [28, 6, 12, 11, 11]), mono: true })),
    ];
    attachments.push({ filename: `sales-summary-${startDate}-to-${endDate}.pdf`, contentType: 'application/pdf', data: buildTextPdf(lines) });
  }
  if (options.csv) {
    const rows = [toCsvRow(['item', 'category', 'sold', 'sales', 'cost_each', 'total_cost', 'gross_profit'])];
    for (const i of cogs.items) rows.push(toCsvRow([i.name, i.category ?? '', i.quantity, i.net.toFixed(2), i.unitCost === null ? '' : i.unitCost.toFixed(2), i.cost === null ? '' : i.cost.toFixed(2), i.profit === null ? '' : i.profit.toFixed(2)]));
    attachments.push({ filename: `sales-items-${startDate}-to-${endDate}.csv`, contentType: 'text/csv', data: Buffer.from(`\ufeff${rows.join('\r\n')}\r\n`, 'utf8') });
  }
  return { title, html, attachments };
}

export function buildShiftReport(db: Db, sessionId: number, event: 'open' | 'close' | 'envelope'): TelegramReport {
  const { cents } = moneyFormatter(db);
  const session = db.prepare('SELECT * FROM cash_sessions WHERE id = ?').get(sessionId) as {
    id: number; opened_by_name: string; opened_at: string; opening_float_cents: number; closed_at: string | null; closure_id: number | null;
  } | undefined;
  if (!session) throw new Error(`shift ${sessionId} not found`);
  if (event === 'envelope') {
    // Follow-up when the sealed-envelope photo arrives after the closing report was sent.
    const env = db.prepare(`
      SELECT e.usd_cents, e.khr_riel, m.file_path, m.mime FROM cash_envelopes e JOIN media_uploads m ON m.id = e.media_id
      WHERE e.session_id = ? ORDER BY e.id DESC LIMIT 1`).get(sessionId) as { usd_cents: number; khr_riel: number; file_path: string; mime: string } | undefined;
    const title = `Envelope photo (${session.opened_by_name || 'staff'})`;
    const attachments = env && fs.existsSync(env.file_path)
      ? [{ filename: `envelope-shift-${sessionId}.${env.mime.split('/')[1]}`, contentType: env.mime, data: fs.readFileSync(env.file_path) }]
      : [];
    return { title, attachments, html: `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>\n${pre([`Shift      ${session.opened_at}`, `Envelope   ${env ? `${usd(env.usd_cents)} + ${khr(env.khr_riel)}` : '-'}`])}` };
  }
  if (event === 'open') {
    const title = `Shift opened by ${session.opened_by_name || 'staff'}`;
    return { title, attachments: [], html: `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>\n${pre([`Opened   ${session.opened_at}`, `Float    ${cents(session.opening_float_cents)}`])}` };
  }
  const closure = session.closure_id
    ? db.prepare('SELECT expected_cash_cents, counted_cash_cents, variance_cents, net_collected_cents, bill_count FROM cash_closures WHERE id = ?').get(session.closure_id) as
      { expected_cash_cents: number; counted_cash_cents: number; variance_cents: number; net_collected_cents: number; bill_count: number } | undefined
    : undefined;
  const title = `Shift closed (${session.opened_by_name || 'staff'})`;
  const rows = [`Opened     ${session.opened_at}`, `Closed     ${session.closed_at ?? '-'}`];
  const cashDetail = event === 'close' ? buildCashReconciliationSection(db, session.id) : null;
  if (closure && !cashDetail) rows.push(`Bills      ${closure.bill_count}`, `Collected  ${cents(closure.net_collected_cents)}`, `Expected   ${cents(closure.expected_cash_cents)}`, `Counted    ${cents(closure.counted_cash_cents)}`, `Difference ${cents(closure.variance_cents)}`);
  if (closure && cashDetail) rows.push(`Bills      ${closure.bill_count}`, `Collected  ${cents(closure.net_collected_cents)}`);
  const html = [`<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>`, pre(rows), ...(cashDetail?.blocks ?? [])].join('\n');
  return { title: cashDetail?.alert ? `⚠️ ${title}` : title, attachments: cashDetail?.attachments ?? [], html };
}

/* BackStreet dual-currency closing detail (cash-handover.ts tables, migration 105). */
function usd(c: number | null | undefined): string {
  const v = Number(c || 0);
  return `${v < 0 ? '-' : ''}$${(Math.abs(v) / 100).toFixed(2)}`;
}
function khr(r: number | null | undefined): string {
  const v = Number(r || 0);
  return `${v < 0 ? '-' : ''}${Math.abs(v).toLocaleString('en-US')}៛`;
}

function buildCashReconciliationSection(db: Db, sessionId: number):
  { blocks: string[]; attachments: TelegramAttachment[]; alert: boolean } | null {
  const hasTable = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cash_reconciliations'`).get();
  if (!hasTable) return null;
  const rec = db.prepare(`SELECT * FROM cash_reconciliations WHERE session_id = ?`).get(sessionId) as Record<string, number | string | null> | undefined;
  if (!rec || rec.actual_usd_cents == null) return null;
  const opening = db.prepare(`SELECT c.usd_cents, c.khr_riel FROM cash_sessions s JOIN cash_counts c ON c.id = s.opening_count_id WHERE s.id = ?`).get(sessionId) as { usd_cents: number; khr_riel: number } | undefined;
  const handover = db.prepare(`
    SELECT h.status, h.diff_usd_cents, h.diff_khr_riel, u.name AS incoming FROM cash_handovers h
    LEFT JOIN cash_sessions s2 ON s2.id = h.to_session_id LEFT JOIN users u ON u.id = s2.opened_by
    WHERE h.from_session_id = ?`).get(sessionId) as { status: string; diff_usd_cents: number | null; diff_khr_riel: number | null; incoming: string | null } | undefined;
  const tickets = db.prepare(`
    SELECT COUNT(i.id) AS n, COALESCE(SUM(i.balance), 0) AS value, MAX(th.status) AS status
    FROM ticket_handovers th LEFT JOIN ticket_handover_items i ON i.ticket_handover_id = th.id WHERE th.from_session_id = ?`).get(sessionId) as { n: number; value: number; status: string | null };
  const notes = db.prepare(`SELECT kind, body, author_role FROM cash_reconciliation_notes WHERE reconciliation_id = ? ORDER BY id`).all(rec.id) as { kind: string; body: string; author_role: string }[];
  const envelope = db.prepare(`
    SELECT e.usd_cents, e.khr_riel, m.file_path, m.mime FROM cash_envelopes e LEFT JOIN media_uploads m ON m.id = e.media_id
    WHERE e.session_id = ? ORDER BY e.id DESC LIMIT 1`).get(sessionId) as { usd_cents: number; khr_riel: number; file_path: string | null; mime: string | null } | undefined;
  const varianceUsd = Number(rec.variance_usd_cents || 0);
  const varianceKhr = Number(rec.variance_khr_riel || 0);
  const alert = rec.status !== 'balanced';
  const spent = db.prepare(`
    SELECT reason, amount_cents, amount_khr_riel FROM cash_drawer_movements
    WHERE cash_session_id = ? AND movement_type = 'pay_out' AND voided_at IS NULL ORDER BY id`).all(sessionId) as { reason: string | null; amount_cents: number; amount_khr_riel: number }[];
  const recon = [
    `Opening float ${opening ? `${usd(opening.usd_cents)} + ${khr(opening.khr_riel)}` : '-'}`,
    `Expected USD  ${usd(Number(rec.expected_usd_cents))}`,
    `Actual USD    ${usd(Number(rec.actual_usd_cents))}`,
    `Diff USD      ${usd(varianceUsd)}${varianceUsd ? '  <<' : ''}`,
    `Expected KHR  ${khr(Number(rec.expected_khr_riel))}`,
    `Actual KHR    ${khr(Number(rec.actual_khr_riel))}`,
    `Diff KHR      ${khr(varianceKhr)}${varianceKhr ? '  <<' : ''}`,
    `Diff combined ${usd(Number(rec.variance_combined_usd_cents))} @ ${rec.rate_khr_per_usd}៛/$`,
    `Float left    ${usd(Number(rec.float_retained_usd_cents))} + ${khr(Number(rec.float_retained_khr_riel))}`,
    `Envelope      ${usd(Number(rec.envelope_usd_cents))} + ${khr(Number(rec.envelope_khr_riel))}`,
  ];
  const tipJar = spent.filter((item) => (item.reason ?? '').startsWith(TIP_JAR_REASON_PREFIX));
  for (const item of spent) {
    if (tipJar.includes(item)) continue;
    recon.push(`Spent         ${item.amount_khr_riel ? khr(item.amount_khr_riel) : usd(item.amount_cents)}  ${item.reason ?? ''}`);
  }
  if (tipJar.length) recon.push(`Tips to jar   ${usd(tipJar.reduce((sum, item) => sum + Number(item.amount_cents || 0), 0))}  (${tipJar.length} QR/card tip${tipJar.length === 1 ? '' : 's'})`);
  if (Number(rec.untracked_cash_lines || 0) > 0) recon.push(`Note: ${rec.untracked_cash_lines} cash payment(s) without USD/KHR split counted as USD`);
  const blocks = [
    alert ? '<b>⚠️ CASH DIFFERENCE</b>' : '<b>Cash matches ✓</b>',
    pre(recon),
    `<b>Status:</b> ${escapeHtml(String(rec.status).replace('_', ' '))}`,
  ];
  for (const n of notes) blocks.push(`<i>${escapeHtml(n.kind.replace(/_/g, ' '))}</i>: ${escapeHtml(n.body)}`);
  if (handover) {
    blocks.push(`<b>Handover:</b> ${escapeHtml(handover.incoming ?? 'waiting for incoming cashier')} · ${escapeHtml(handover.status)}`
      + (handover.diff_usd_cents || handover.diff_khr_riel ? ` · float diff ${usd(handover.diff_usd_cents)} / ${khr(handover.diff_khr_riel)}` : ''));
  }
  blocks.push(`<b>Open tickets:</b> ${tickets?.n ?? 0} (${usd(Math.round(Number(tickets?.value || 0) * 100))})${tickets?.status ? ` · ${escapeHtml(tickets.status)}` : ''}`);
  const attachments: TelegramAttachment[] = [];
  if (envelope?.file_path && fs.existsSync(envelope.file_path)) {
    attachments.push({ filename: `envelope-shift-${sessionId}.${(envelope.mime || 'image/jpeg').split('/')[1]}`, contentType: envelope.mime || 'image/jpeg', data: fs.readFileSync(envelope.file_path) });
  }
  return { blocks, attachments, alert };
}

export function buildLowStockAlert(db: Db, supplyNames: string[]): TelegramReport {
  const rows = lowStockRows(db).filter((s) => supplyNames.includes(s.name));
  const title = `Low stock: ${rows.map((r) => r.name).slice(0, 3).join(', ')}${rows.length > 3 ? ` +${rows.length - 3}` : ''}`;
  return {
    title,
    attachments: [],
    html: `<b>${escapeHtml(businessName(db))} - Low stock</b>\n${pre(rows.map((s) => `${s.name.slice(0, 24).padEnd(24)} ${s.stock} ${s.unit} (alert at ${s.threshold})`))}`,
  };
}

export function buildPurchasingReport(db: Db, startDate: string, endDate: string, options: ReportOptions): TelegramReport {
  const { money } = moneyFormatter(db);
  const tz = tenantTimezone();
  const startTime = tenantBusinessDayStartTime(db);
  const [from] = dayBoundsInTimezone(startDate, tz, startTime);
  const [, to] = dayBoundsInTimezone(endDate, tz, startTime);
  const lines = db.prepare(`
    SELECT s.name, s.base_unit, COALESCE(v.name, 'No vendor') AS vendor, SUM(m.quantity_delta) AS quantity,
      SUM(m.quantity_delta * COALESCE(m.unit_cost, s.unit_cost, 0)) AS spend, COUNT(DISTINCT m.reference_id) AS deliveries
    FROM supply_movements m
    JOIN supplies s ON s.id = m.supply_id
    LEFT JOIN vendors v ON v.id = s.vendor_id
    WHERE m.movement_type = 'receive' AND m.created_at >= ? AND m.created_at < ?
    GROUP BY s.id ORDER BY spend DESC
  `).all(from, to) as { name: string; base_unit: string; vendor: string; quantity: number; spend: number; deliveries: number }[];
  const byVendor = new Map<string, number>();
  for (const line of lines) byVendor.set(line.vendor, (byVendor.get(line.vendor) ?? 0) + Number(line.spend || 0));
  const total = [...byVendor.values()].reduce((a, b) => a + b, 0);
  const title = `Purchasing ${prettyDate(startDate)} - ${prettyDate(endDate)}`;
  const vendorRows = [...byVendor.entries()].sort((a, b) => b[1] - a[1]).map(([vendor, spend]) => `${vendor.slice(0, 24).padEnd(24)} ${money(spend)}`);
  const html = [
    `<b>${escapeHtml(businessName(db))} - ${escapeHtml(title)}</b>`,
    pre([`Total received  ${money(total)}`, `Items           ${lines.length}`]),
    '<b>By supplier</b>', pre(vendorRows.length ? vendorRows : ['No deliveries recorded']),
    lines.length ? `<b>Top items</b>\n${pre(lines.slice(0, 8).map((l) => `${l.name.slice(0, 22).padEnd(22)} ${money(Number(l.spend || 0))}`))}` : '',
  ].filter((part) => part !== '').join('\n');
  const attachments: TelegramAttachment[] = [];
  if (options.csv && lines.length) {
    const rows = [toCsvRow(['item', 'supplier', 'quantity', 'unit', 'spend', 'deliveries'])];
    for (const l of lines) rows.push(toCsvRow([l.name, l.vendor, Number(l.quantity).toFixed(2), l.base_unit, Number(l.spend || 0).toFixed(2), l.deliveries]));
    attachments.push({ filename: `purchasing-${startDate}-to-${endDate}.csv`, contentType: 'text/csv', data: Buffer.from(`﻿${rows.join('\r\n')}\r\n`, 'utf8') });
  }
  if (options.pdf && lines.length) {
    attachments.push({
      filename: `purchasing-${startDate}-to-${endDate}.pdf`, contentType: 'application/pdf',
      data: buildTextPdf([
        { text: `${businessName(db)} - ${title}`, bold: true, size: 15, gap: 4 },
        { text: `Total received ${money(total)}`, mono: true },
        { text: 'By supplier', bold: true, size: 12, gap: 8 }, ...vendorRows.map((t) => ({ text: t, mono: true })),
        { text: 'Items', bold: true, size: 12, gap: 8 },
        { text: pdfRow(['Item', 'Supplier', 'Qty', 'Spend'], [24, 18, 10, 12]), mono: true, bold: true },
        ...lines.map((l) => ({ text: pdfRow([l.name, l.vendor, `${Number(l.quantity).toFixed(1)}${l.base_unit}`, money(Number(l.spend || 0))], [24, 18, 10, 12]), mono: true })),
      ]),
    });
  }
  return { title, html, attachments };
}

/** BackStreet: last month's Item Sales Report for the accountant, as an Excel file plus a short summary. */
export async function buildMonthlyItemsReport(db: Db, startDate: string, endDate: string): Promise<TelegramReport> {
  const { buildItemSalesReport, itemSalesFilename, itemSalesXlsx } = require('./item-sales-report') as typeof import('./item-sales-report');
  const { money } = moneyFormatter(db);
  const report = buildItemSalesReport(startDate, endDate, db);
  const name = businessName(db);
  const sameMonth = startDate.slice(0, 7) === endDate.slice(0, 7) && startDate.endsWith('-01');
  const label = sameMonth
    ? new Date(`${startDate}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : `${prettyDate(startDate)} - ${prettyDate(endDate)}`;
  const title = `Item Sales Report ${label}`;
  const t = report.totals;
  const topCategories = [...report.categories].sort((a, b) => b.totalSales - a.totalSales).slice(0, 6)
    .map((c) => `${c.name.slice(0, 22).padEnd(22)} ${money(c.totalSales)}`);
  const html = [
    `<b>${escapeHtml(name)} - ${escapeHtml(title)}</b>`,
    pre([
      `Total sales     ${money(t.totalSales)}`,
      ...(report.extrasTotals.totalSales ? [`  of it extras  ${money(report.extrasTotals.totalSales)}`] : []),
      `Discounts       ${money(t.discount)}`,
      `Bill discounts  ${money(t.billDiscount)}`,
      `Charged         ${money(t.price)}`,
    ]),
    topCategories.length ? `<b>Top categories</b>\n${pre(topCategories)}` : '',
    'Excel file attached (opens in Google Sheets).',
  ].filter((part) => part !== '').join('\n');
  const data = await itemSalesXlsx(report, name === 'POS' ? '' : name);
  return {
    title,
    html,
    attachments: [{ filename: itemSalesFilename(report, 'xlsx'), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data }],
  };
}
