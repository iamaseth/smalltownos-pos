import { randomBytes } from 'crypto';
import { dayBoundsInTimezone, getDatabase, getSettingValue, localDateInTimezone, now, tenantBusinessDayStartTime, withTxn } from '../db';
import { resolveRegionalSnapshot } from '../countries';
import { createSupply, getSupply, receiveDelivery, type DeliveryLineInput, type SupplyRecord } from './supplies';
import { convertQuantity, isSupplyUnit, roundQuantity } from './units';
import { getOpenSession } from './shift-session-gate';
import { recordTillPayOut } from './till-payout';
import { EXPENSE_TYPES, guessExpenseType, namesLookAlike, normalizeName, type ExpenseType, type PurchaseCurrency } from '../../shared/purchasing';

type Db = ReturnType<typeof getDatabase>;

export class PurchasingError extends Error {
  readonly statusCode: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(statusCode: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'PurchasingError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export type OrderKind = 'order' | 'market' | 'other';
export type OrderStatus = 'draft' | 'ordered' | 'confirmed' | 'received' | 'cancelled';
export type PaidWith = 'till' | 'other';
export type PhotoKind = 'items' | 'receipt';

export const MARKET_VENDOR_NAME = 'Market';
const MAX_LINES = 200;
const PACK_UNIT = 'pack';

export interface PurchaseOrderRow {
  id: number;
  number: string;
  kind: OrderKind;
  status: OrderStatus;
  vendor_id: string | null;
  vendor_name: string | null;
  note: string | null;
  created_by: string;
  sent_via: string | null;
  sent_at: string | null;
  received_at: string | null;
  received_by: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  bill_total_minor: number | null;
  bill_currency: PurchaseCurrency | null;
  total_usd_cents: number;
  total_khr_riel: number;
  paid_with: PaidWith | null;
  paid_to: string | null;
  cash_movement_id: number | null;
  delivery_id: string | null;
  photos_json: string;
  created_at: string;
  updated_at: string;
}

export interface PurchaseLineRow {
  id: number;
  order_id: number;
  supply_id: string | null;
  description: string;
  quantity: number | null;
  unit: string | null;
  price_minor: number | null;
  price_currency: PurchaseCurrency | null;
  vendor_answer: string | null;
  vendor_quantity: number | null;
  received_quantity: number | null;
  expense_type: string | null;
  sort_order: number;
  created_at: string;
}

export interface LineInput {
  supply_id?: unknown;
  new_item?: { name?: unknown; unit?: unknown } | null;
  quantity?: unknown;
  unit?: unknown;
  price_minor?: unknown;
  currency?: unknown;
}

export interface PhotoInput { media_id?: unknown; kind?: unknown }

/* ── small validators ─────────────────────────────────────────────────── */

function text(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw new PurchasingError(400, `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new PurchasingError(400, `${field} must be text`);
  const trimmed = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    if (required) throw new PurchasingError(400, `${field} is required`);
    return null;
  }
  if (trimmed.length > max) throw new PurchasingError(400, `${field} must be at most ${max} characters`);
  return trimmed;
}

function positiveNumber(value: unknown, field: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > 1_000_000) throw new PurchasingError(400, `${field} must be a number above 0`);
  return roundQuantity(n);
}

function nonNegativeNumber(value: unknown, field: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1_000_000) throw new PurchasingError(400, `${field} must be 0 or more`);
  return roundQuantity(n);
}

function currency(value: unknown, field = 'currency'): PurchaseCurrency {
  if (value === 'USD' || value === 'KHR') return value;
  throw new PurchasingError(400, `${field} must be USD or KHR`);
}

function minor(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000) {
    throw new PurchasingError(400, `${field} must be a whole number of cents or riel`);
  }
  return value;
}

function optionalPrice(raw: { price_minor?: unknown; currency?: unknown }, field: string): { price: number | null; currency: PurchaseCurrency | null } {
  if (raw.price_minor === undefined || raw.price_minor === null || raw.price_minor === '') return { price: null, currency: null };
  return { price: minor(raw.price_minor, field), currency: currency(raw.currency, `${field} currency`) };
}

function paidWith(value: unknown): PaidWith | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'till' || value === 'other') return value;
  throw new PurchasingError(400, 'paid_with must be till or other');
}

export function exchangeRateKhrPerUsd(): number {
  const parsed = parseInt(getSettingValue('usd_khr_exchange_rate') ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4100;
}

function toUsd(amountMinor: number, cur: PurchaseCurrency, rate: number): number {
  return cur === 'USD' ? amountMinor / 100 : amountMinor / rate;
}

function assertVendor(db: Db, vendorId: unknown): { id: string; name: string } | null {
  if (vendorId === undefined || vendorId === null || vendorId === '') return null;
  const row = db.prepare('SELECT id, name FROM vendors WHERE id = ? AND deleted_at IS NULL').get(String(vendorId)) as { id: string; name: string } | undefined;
  if (!row) throw new PurchasingError(400, 'Vendor not found');
  return row;
}

function photos(db: Db, raw: unknown): Array<{ media_id: number; kind: PhotoKind }> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new PurchasingError(400, 'photos must be a list of at most 10');
  return raw.map((entry: PhotoInput) => {
    const id = Number(entry?.media_id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new PurchasingError(400, 'Photo not found');
    const row = db.prepare('SELECT kind FROM media_uploads WHERE id = ?').get(id) as { kind: string } | undefined;
    if (!row || row.kind !== 'purchase_receipt') throw new PurchasingError(400, 'Photo not found');
    const kind: PhotoKind = entry?.kind === 'receipt' ? 'receipt' : 'items';
    return { media_id: id, kind };
  });
}

function nextNumber(db: Db): string {
  const row = db.prepare(`SELECT MAX(CAST(SUBSTR(number, 3) AS INTEGER)) AS n FROM purchase_orders WHERE number LIKE 'P-%'`).get() as { n: number | null };
  return `P-${String((row.n ?? 0) + 1).padStart(4, '0')}`;
}

/* ── ingredients ──────────────────────────────────────────────────────── */

/** An unknown item becomes a new ingredient flagged for a manager to review; a name that already exists is reused. */
function resolveSupply(db: Db, line: LineInput, actorUserId: string): SupplyRecord {
  if (line.supply_id !== undefined && line.supply_id !== null && line.supply_id !== '') {
    try {
      return getSupply(db, String(line.supply_id));
    } catch {
      throw new PurchasingError(400, 'Item not found');
    }
  }
  const name = text(line.new_item?.name, 'item name', 200, true) as string;
  const existing = db.prepare(`SELECT id FROM supplies WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE LIMIT 1`).get(name) as { id: string } | undefined;
  if (existing) return getSupply(db, existing.id);
  const unit = line.new_item?.unit ?? 'each';
  if (!isSupplyUnit(unit)) throw new PurchasingError(400, 'unit must be each, g, kg, ml or l');
  const created = createSupply(db, { name, baseUnit: unit, actorUserId } as Parameters<typeof createSupply>[1]);
  db.prepare('UPDATE supplies SET needs_review = 1 WHERE id = ?').run(created.id);
  return getSupply(db, created.id);
}

function lineUnit(raw: unknown, supply: SupplyRecord): string {
  if (raw === undefined || raw === null || raw === '') return supply.base_unit;
  if (raw === PACK_UNIT || isSupplyUnit(raw)) return String(raw);
  throw new PurchasingError(400, 'unit must be each, g, kg, ml, l or pack');
}

function baseQuantity(db: Db, supply: SupplyRecord, quantity: number, unit: string, vendorId: string | null): number {
  if (unit === PACK_UNIT) {
    const vendorPack = vendorId === null ? undefined : db.prepare(
      'SELECT pack_size FROM supply_vendors WHERE supply_id = ? AND vendor_id = ? AND pack_size > 0',
    ).get(supply.id, vendorId) as { pack_size: number } | undefined;
    const size = vendorPack?.pack_size ?? supply.pack_size;
    if (!size) throw new PurchasingError(400, `${supply.name} has no pack size set`);
    return roundQuantity(quantity * Number(size));
  }
  return convertQuantity(quantity, unit, supply.base_unit);
}

function insertLines(db: Db, orderId: number, lines: unknown, actorUserId: string, requirePrice = false): void {
  if (!Array.isArray(lines) || lines.length === 0) throw new PurchasingError(400, 'Add at least one item');
  if (lines.length > MAX_LINES) throw new PurchasingError(400, `At most ${MAX_LINES} items`);
  const insert = db.prepare(`
    INSERT INTO purchase_order_lines (order_id, supply_id, description, quantity, unit, price_minor, price_currency, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const at = now();
  lines.forEach((raw: LineInput, index: number) => {
    const supply = resolveSupply(db, raw, actorUserId);
    const quantity = positiveNumber(raw.quantity, `${supply.name} amount`);
    const unit = lineUnit(raw.unit, supply);
    const { price, currency: cur } = optionalPrice(raw, `${supply.name} price`);
    if (requirePrice && price === null) throw new PurchasingError(400, `${supply.name} needs a price`);
    insert.run(orderId, supply.id, supply.name, quantity, unit, price, cur, index, at);
  });
}

/* ── reading ──────────────────────────────────────────────────────────── */

export interface PurchaseOrderView extends Omit<PurchaseOrderRow, 'photos_json'> {
  photos: Array<{ media_id: number; kind: PhotoKind }>;
  created_by_name: string | null;
  created_by_role: string | null;
  lines: Array<PurchaseLineRow & { base_unit: string | null; needs_review: number; usual_vendor_id: string | null; usual_vendor_name: string | null }>;
}

export function getPurchaseOrder(db: Db, id: number): PurchaseOrderView {
  const order = db.prepare(`
    SELECT o.*, u.name AS created_by_name, u.role AS created_by_role FROM purchase_orders o LEFT JOIN users u ON u.id = o.created_by WHERE o.id = ?
  `).get(id) as (PurchaseOrderRow & { created_by_name: string | null; created_by_role: string | null }) | undefined;
  if (!order) throw new PurchasingError(404, 'Order not found');
  const lines = db.prepare(`
    SELECT l.*, s.base_unit, COALESCE(s.needs_review, 0) AS needs_review, s.vendor_id AS usual_vendor_id, v.name AS usual_vendor_name
    FROM purchase_order_lines l
    LEFT JOIN supplies s ON s.id = l.supply_id
    LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE l.order_id = ? ORDER BY l.sort_order, l.id
  `).all(id) as PurchaseOrderView['lines'];
  const { photos_json: photosJson, ...rest } = order;
  let parsed: PurchaseOrderView['photos'] = [];
  try { parsed = JSON.parse(photosJson || '[]'); } catch { parsed = []; }
  return { ...rest, photos: parsed, lines };
}

export function listPurchaseOrders(db: Db, filters: { status?: unknown; kind?: unknown; limit?: unknown; payment?: unknown; vendor_id?: unknown } = {}) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (typeof filters.status === 'string' && filters.status) {
    const statuses = filters.status.split(',').filter((s) => ['draft', 'ordered', 'confirmed', 'received', 'cancelled'].includes(s));
    if (statuses.length) { where.push(`o.status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses); }
  }
  if (filters.kind === 'order' || filters.kind === 'market' || filters.kind === 'other') { where.push('o.kind = ?'); params.push(filters.kind); }
  if (typeof filters.vendor_id === 'string' && filters.vendor_id) { where.push('o.vendor_id = ?'); params.push(filters.vendor_id); }
  if (filters.payment === 'unpaid' || filters.payment === 'paid') { where.push("o.status = 'received' AND o.payment_status = ?"); params.push(filters.payment); }
  if (filters.payment === 'overdue') { where.push("o.status = 'received' AND o.payment_status = 'unpaid' AND o.due_date < ?"); params.push(new Date().toISOString().slice(0, 10)); }
  const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
  const rows = db.prepare(`
    SELECT o.id, o.number, o.kind, o.status, o.vendor_id, o.vendor_name, o.note, o.sent_via, o.sent_at, o.received_at,
      o.total_usd_cents, o.total_khr_riel, o.paid_with, o.created_at, u.name AS created_by_name, u.role AS created_by_role,
      o.payment_status, o.due_date, o.paid_at, o.vendor_invoice_number, o.vendor_invoice_date, o.bill_total_minor, o.bill_currency,
      (SELECT COUNT(*) FROM purchase_order_lines l WHERE l.order_id = o.id) AS line_count,
      (SELECT GROUP_CONCAT(x.item, ' · ') FROM (
        SELECT l.description || CASE WHEN l.quantity IS NULL THEN '' ELSE ' ' || printf('%g', l.quantity) END
          || CASE WHEN l.unit IS NULL OR l.unit = 'each' THEN '' ELSE ' ' || l.unit END AS item
        FROM purchase_order_lines l WHERE l.order_id = o.id ORDER BY l.sort_order, l.id LIMIT 6) x) AS items_summary,
      (SELECT json_group_array(json_object('name', y.description, 'quantity', y.quantity, 'unit', y.unit, 'received', y.received_quantity, 'price', y.price_minor, 'currency', y.price_currency)) FROM (
        SELECT l.description, l.quantity, l.unit, l.received_quantity, l.price_minor, l.price_currency FROM purchase_order_lines l WHERE l.order_id = o.id ORDER BY l.sort_order, l.id LIMIT 60) y) AS lines_json,
      (SELECT v.name FROM purchase_order_lines l JOIN supplies s ON s.id = l.supply_id JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
        WHERE l.order_id = o.id ORDER BY l.sort_order, l.id LIMIT 1) AS usual_vendor_name
    FROM purchase_orders o LEFT JOIN users u ON u.id = o.created_by
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY o.id DESC LIMIT ?
  `).all(...params, limit) as Array<Record<string, unknown> & { lines_json?: string | null }>;
  // The items of each order, so the list can show them without opening every order.
  return rows.map(({ lines_json: json, ...row }) => {
    let lines: Array<{ name: string; quantity: number | null; unit: string | null; received?: number | null; price?: number | null; currency?: string | null }> = [];
    try { lines = JSON.parse(json || '[]'); } catch { lines = []; }
    return { ...row, lines };
  });
}

/* ── orders ───────────────────────────────────────────────────────────── */

export function createPurchaseOrder(db: Db, input: { vendor_id?: unknown; note?: unknown; lines?: unknown }, actorUserId: string): PurchaseOrderView {
  const id = withTxn(() => {
    const vendor = assertVendor(db, input.vendor_id);
    const at = now();
    const orderId = Number(db.prepare(`
      INSERT INTO purchase_orders (number, kind, status, vendor_id, vendor_name, note, created_by, created_at, updated_at)
      VALUES (?, 'order', 'draft', ?, ?, ?, ?, ?, ?)
    `).run(nextNumber(db), vendor?.id ?? null, vendor?.name ?? null, text(input.note, 'note', 500), actorUserId, at, at).lastInsertRowid);
    insertLines(db, orderId, input.lines, actorUserId);
    return orderId;
  });
  return getPurchaseOrder(db, id);
}

function loadOrder(db: Db, id: number): PurchaseOrderRow {
  const row = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as PurchaseOrderRow | undefined;
  if (!row) throw new PurchasingError(404, 'Order not found');
  return row;
}

export function updatePurchaseOrder(db: Db, id: number, input: { vendor_id?: unknown; note?: unknown; lines?: unknown }, actorUserId: string): PurchaseOrderView {
  withTxn(() => {
    const order = loadOrder(db, id);
    if (order.kind !== 'order' || order.status !== 'draft') throw new PurchasingError(409, 'Only a draft order can be changed');
    const vendor = input.vendor_id === undefined ? undefined : assertVendor(db, input.vendor_id);
    db.prepare('UPDATE purchase_orders SET vendor_id = ?, vendor_name = ?, note = ?, updated_at = ? WHERE id = ?').run(
      vendor === undefined ? order.vendor_id : vendor?.id ?? null,
      vendor === undefined ? order.vendor_name : vendor?.name ?? null,
      input.note === undefined ? order.note : text(input.note, 'note', 500),
      now(), id,
    );
    if (input.lines !== undefined) {
      db.prepare('DELETE FROM purchase_order_lines WHERE order_id = ?').run(id);
      insertLines(db, id, input.lines, actorUserId);
    }
  });
  return getPurchaseOrder(db, id);
}

/** Saves the order as Ordered. With sent_via it also records that it was sent (Telegram, SMS or another way). */
export function markOrdered(db: Db, id: number, sentVia: unknown): PurchaseOrderView {
  const noVia = sentVia === undefined || sentVia === null || sentVia === '';
  const via = sentVia === 'telegram' || sentVia === 'sms' || sentVia === 'other' ? sentVia : null;
  if (!noVia && !via) throw new PurchasingError(400, 'sent_via must be telegram, sms or other');
  withTxn(() => {
    const order = loadOrder(db, id);
    if (order.kind !== 'order' || !['draft', 'ordered', 'confirmed'].includes(order.status)) throw new PurchasingError(409, 'This order can no longer be sent');
    const at = now();
    if (via) {
      db.prepare(`UPDATE purchase_orders SET status = CASE WHEN status = 'draft' THEN 'ordered' ELSE status END, sent_via = ?, sent_at = ?, updated_at = ? WHERE id = ?`)
        .run(via, at, at, id);
    } else {
      db.prepare(`UPDATE purchase_orders SET status = CASE WHEN status = 'draft' THEN 'ordered' ELSE status END, updated_at = ? WHERE id = ?`).run(at, id);
    }
  });
  return getPurchaseOrder(db, id);
}

export function cancelPurchaseOrder(db: Db, id: number, actorUserId: string): PurchaseOrderView {
  withTxn(() => {
    const order = loadOrder(db, id);
    if (order.kind !== 'order' || !['draft', 'ordered', 'confirmed'].includes(order.status)) throw new PurchasingError(409, 'This order can no longer be cancelled');
    if (order.cash_movement_id) throw new PurchasingError(409, 'This order was already paid from the till at the door. Receive it instead.');
    const at = now();
    db.prepare(`UPDATE purchase_orders SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, updated_at = ? WHERE id = ?`).run(at, actorUserId, at, id);
    db.prepare(`UPDATE purchase_vendor_links SET revoked_at = ? WHERE order_id = ? AND revoked_at IS NULL`).run(at, id);
  });
  return getPurchaseOrder(db, id);
}

/* ── receiving (orders and market) ────────────────────────────────────── */

interface ReceiveLine {
  lineId: number;
  supply: SupplyRecord;
  quantity: number;
  unit: string;
  baseQty: number;
  price: number | null;
  currency: PurchaseCurrency | null;
}

export interface ReceiveInput {
  vendor_id?: unknown;
  remember_vendor?: unknown;
  lines?: unknown;
  bill_total_minor?: unknown;
  bill_currency?: unknown;
  paid_with?: unknown;
  photos?: unknown;
  note?: unknown;
  vendor_invoice_number?: unknown;
  vendor_invoice_date?: unknown;
  delivery_note_number?: unknown;
  delivered_by?: unknown;
}

/** "YYYY-MM-DD" or null. */
function isoDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) throw new PurchasingError(400, `${field} must be a date like 2026-12-02`);
  return raw;
}

/** The day a bill is due: invoice date (or today) plus the vendor's credit days. */
export function dueDateFor(invoiceDate: string | null, termsDays: number | null, today: string): string {
  const start = new Date(`${invoiceDate ?? today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() + Math.max(0, termsDays ?? 0));
  return start.toISOString().slice(0, 10);
}

function totalsFor(lines: ReceiveLine[], bill: { amount: number; currency: PurchaseCurrency } | null): { usd: number; khr: number } {
  if (bill) return { usd: bill.currency === 'USD' ? bill.amount : 0, khr: bill.currency === 'KHR' ? bill.amount : 0 };
  let usd = 0;
  let khr = 0;
  for (const line of lines) {
    if (line.price === null) continue;
    if (line.currency === 'USD') usd += line.price; else khr += line.price;
  }
  return { usd, khr };
}

/**
 * Cost in dollars for each received line. Prices typed per line are used as they are; a bill total with no
 * line prices is shared over the other lines by what they cost today (by quantity if nothing has a cost yet).
 */
export function lineCostsUsd(lines: ReceiveLine[], bill: { amount: number; currency: PurchaseCurrency } | null, rate: number): Array<number | null> {
  const costs: Array<number | null> = lines.map((l) => (l.price === null || l.currency === null ? null : toUsd(l.price, l.currency, rate)));
  if (!bill) return costs;
  const unpriced = lines.map((l, i) => (costs[i] === null ? i : -1)).filter((i) => i >= 0);
  if (unpriced.length === 0) return costs;
  const known = costs.reduce<number>((sum, c) => sum + (c ?? 0), 0);
  const remainder = toUsd(bill.amount, bill.currency, rate) - known;
  if (remainder <= 0) return costs;
  const weights = unpriced.map((i) => Number(lines[i].supply.unit_cost ?? 0) * lines[i].baseQty);
  const useWeights = weights.some((w) => w > 0) && weights.every((w) => w > 0);
  const totalWeight = useWeights ? weights.reduce((a, b) => a + b, 0) : unpriced.reduce((sum, i) => sum + lines[i].baseQty, 0);
  unpriced.forEach((i, k) => {
    const weight = useWeights ? weights[k] : lines[i].baseQty;
    costs[i] = Number(((remainder * weight) / totalWeight).toFixed(6));
  });
  return costs;
}

function payOutReason(order: { number: string; kind: OrderKind; vendor_name: string | null }, lines: ReceiveLine[]): string {
  const label = order.kind === 'market' ? 'Market' : `Order ${order.number}`;
  const items = lines.map((l) => `${l.supply.name} ${l.quantity}${l.unit === 'each' ? '' : ` ${l.unit}`}`).join(', ');
  const vendor = order.vendor_name && order.vendor_name !== MARKET_VENDOR_NAME ? ` (${order.vendor_name})` : '';
  const reason = `${label}${vendor}: ${items}`;
  return reason.length > 120 ? `${reason.slice(0, 117)}...` : reason;
}

export interface TillCheck {
  allowed: boolean; reason: string | null; session_id: number | null;
  /** The cashier who gave the cash (found by their PIN); the pay-out goes under their name. */
  cashier_id?: string;
}

export function tillCheck(db: Db, canMoveCash: boolean): TillCheck {
  if (!canMoveCash) return { allowed: false, reason: 'You are not allowed to take cash from the till', session_id: null };
  const session = getOpenSession(db);
  if (!session) return { allowed: false, reason: 'No shift is open', session_id: null };
  return { allowed: true, reason: null, session_id: session.id };
}

function payFromTill(db: Db, till: TillCheck, totals: { usd: number; khr: number }, reason: string, mediaId: number | null, userId: string): number {
  if (!till.allowed || till.session_id === null) throw new PurchasingError(409, `Cash from till is not possible: ${till.reason}`, 'till_not_allowed');
  if (totals.usd === 0 && totals.khr === 0) throw new PurchasingError(400, 'Enter how much was paid');
  return recordTillPayOut(db, { sessionId: till.session_id, usdCents: totals.usd, khrRiel: totals.khr, reason, mediaId, userId: till.cashier_id ?? userId });
}

function receiptPhotoId(list: Array<{ media_id: number; kind: PhotoKind }>): number | null {
  return (list.find((p) => p.kind === 'receipt') ?? list[0])?.media_id ?? null;
}

/** Adds what arrived to stock, remembers the vendor, records the bill and (if paid from the till) the shift pay-out. */
function receiveInTxn(db: Db, orderId: number, received: ReceiveLine[], input: ReceiveInput, till: TillCheck, actorUserId: string, vendor: { id: string; name: string } | null): void {
  const order = loadOrder(db, orderId);
  const bill = input.bill_total_minor === undefined || input.bill_total_minor === null || input.bill_total_minor === ''
    ? null
    : { amount: minor(input.bill_total_minor, 'bill total'), currency: currency(input.bill_currency, 'bill currency') };
  // Paid at the door from the till already (BackStreet): keep that payment; never take the cash twice.
  const prepaid = order.cash_movement_id
    ? db.prepare('SELECT amount_cents, amount_khr_riel FROM cash_drawer_movements WHERE id = ? AND voided_at IS NULL').get(order.cash_movement_id) as { amount_cents: number; amount_khr_riel: number } | undefined
    : undefined;
  const pay = prepaid ? 'till' : paidWith(input.paid_with);
  const photoList = photos(db, input.photos);
  const rate = exchangeRateKhrPerUsd();
  const arrived = received.filter((l) => l.baseQty > 0);
  const costs = lineCostsUsd(arrived, bill, rate);
  const totals = prepaid && bill === null ? { usd: prepaid.amount_cents, khr: prepaid.amount_khr_riel } : totalsFor(received, bill);
  const at = now();

  let deliveryId: string | null = null;
  if (arrived.length > 0) {
    const deliveryLines: DeliveryLineInput[] = arrived.map((l, i) => ({
      supplyId: l.supply.id,
      quantity: l.baseQty,
      unit: l.supply.base_unit,
      ...(costs[i] === null ? {} : { totalCost: costs[i] as number }),
    }));
    deliveryId = receiveDelivery(db, { vendorId: vendor?.id ?? null, reference: order.number, lines: deliveryLines, actorUserId, createdAt: at }).delivery_id;
  }

  if (vendor) {
    const remember = input.remember_vendor !== false;
    const link = db.prepare(`
      INSERT OR IGNORE INTO supply_vendors (id, supply_id, vendor_id, created_at, updated_at)
      VALUES ('sv_' || lower(hex(randomblob(8))), ?, ?, ?, ?)
    `);
    for (const l of arrived) {
      link.run(l.supply.id, vendor.id, at, at);
      if (remember) db.prepare('UPDATE supplies SET vendor_id = ?, updated_at = ? WHERE id = ?').run(vendor.id, at, l.supply.id);
    }
  }

  const updateLine = db.prepare('UPDATE purchase_order_lines SET received_quantity = ?, price_minor = COALESCE(?, price_minor), price_currency = COALESCE(?, price_currency) WHERE id = ?');
  for (const l of received) updateLine.run(l.quantity, l.price, l.currency, l.lineId);

  const movementId = prepaid
    ? order.cash_movement_id
    : pay === 'till'
      ? payFromTill(db, till, totals, payOutReason({ ...order, vendor_name: vendor?.name ?? order.vendor_name }, arrived), receiptPhotoId(photoList), actorUserId)
      : null;

  db.prepare(`
    UPDATE purchase_orders SET status = 'received', vendor_id = ?, vendor_name = ?, received_at = ?, received_by = ?,
      bill_total_minor = ?, bill_currency = ?, total_usd_cents = ?, total_khr_riel = ?, paid_with = ?, cash_movement_id = ?,
      delivery_id = ?, photos_json = ?, note = COALESCE(?, note), updated_at = ?
    WHERE id = ?
  `).run(
    vendor?.id ?? null, vendor?.name ?? order.vendor_name, at, actorUserId,
    bill?.amount ?? null, bill?.currency ?? null, totals.usd, totals.khr, pay, movementId,
    deliveryId, JSON.stringify(photoList), text(input.note, 'note', 500), at, orderId,
  );
  db.prepare(`UPDATE purchase_vendor_links SET revoked_at = ? WHERE order_id = ? AND revoked_at IS NULL`).run(at, orderId);

  // The vendor's own paperwork, and whether the bill is paid or still owed.
  const invoiceDate = isoDate(input.vendor_invoice_date, 'invoice date');
  const owes = pay === null && (bill !== null || totals.usd > 0 || totals.khr > 0);
  const terms = vendor
    ? (db.prepare('SELECT payment_terms_days FROM vendors WHERE id = ?').get(vendor.id) as { payment_terms_days: number | null } | undefined)?.payment_terms_days ?? null
    : null;
  db.prepare(`
    UPDATE purchase_orders SET vendor_invoice_number = ?, vendor_invoice_date = ?, delivery_note_number = ?, delivered_by = ?,
      payment_status = ?, due_date = ?, paid_at = ?, paid_by = ?
    WHERE id = ?
  `).run(
    text(input.vendor_invoice_number, 'invoice number', 60), invoiceDate,
    text(input.delivery_note_number, 'delivery note number', 60), text(input.delivered_by, 'delivered by', 120),
    pay !== null ? 'paid' : (owes ? 'unpaid' : null),
    owes ? dueDateFor(invoiceDate, terms, at.slice(0, 10)) : null,
    prepaid ? (order as PurchaseOrderRow & { paid_at?: string | null }).paid_at ?? at : pay !== null ? at : null,
    prepaid ? (order as PurchaseOrderRow & { paid_by?: string | null }).paid_by ?? actorUserId : pay !== null ? actorUserId : null,
    orderId,
  );
}

/** Pays a bill that was received on credit. Paying from the till takes the money out of the open drawer. */
export function markPurchasePaid(db: Db, id: number, input: { paid_with?: unknown; photos?: unknown }, till: TillCheck, actorUserId: string): PurchaseOrderView {
  withTxn(() => {
    const order = loadOrder(db, id);
    if (order.status !== 'received') throw new PurchasingError(409, 'Only received bills can be paid');
    const current = db.prepare('SELECT payment_status, total_usd_cents, total_khr_riel FROM purchase_orders WHERE id = ?').get(id) as { payment_status: string | null; total_usd_cents: number; total_khr_riel: number };
    if (current.payment_status === 'paid') throw new PurchasingError(409, 'This bill is already paid');
    const pay = paidWith(input.paid_with);
    if (!pay) throw new PurchasingError(400, 'Choose how it was paid: till or other');
    const photoList = photos(db, input.photos);
    const at = now();
    const movementId = pay === 'till'
      ? payFromTill(db, till, { usd: current.total_usd_cents, khr: current.total_khr_riel }, `Pay bill ${order.number}${order.vendor_name ? ` (${order.vendor_name})` : ''}`.slice(0, 120), receiptPhotoId(photoList), actorUserId)
      : null;
    db.prepare(`
      UPDATE purchase_orders SET payment_status = 'paid', paid_at = ?, paid_by = ?, paid_with = ?,
        cash_movement_id = COALESCE(?, cash_movement_id), payment_photo = COALESCE(?, payment_photo), updated_at = ?
      WHERE id = ?
    `).run(at, actorUserId, pay, movementId, photoList.length ? JSON.stringify(photoList) : null, at, id);
  });
  return getPurchaseOrder(db, id);
}

/** Bills still owed, oldest due first; optionally for one vendor. */
export function listUnpaidBills(db: Db, vendorId?: string | null): Array<Record<string, unknown>> {
  return db.prepare(`
    SELECT id, number, vendor_id, vendor_name, vendor_invoice_number, vendor_invoice_date, received_at, due_date,
      total_usd_cents, total_khr_riel, bill_total_minor, bill_currency
    FROM purchase_orders
    WHERE payment_status = 'unpaid' AND status = 'received' ${vendorId ? 'AND vendor_id = ?' : ''}
    ORDER BY due_date, id
  `).all(...(vendorId ? [vendorId] : [])) as Array<Record<string, unknown>>;
}

export function receivePurchaseOrder(db: Db, id: number, input: ReceiveInput, till: TillCheck, actorUserId: string): PurchaseOrderView {
  withTxn(() => {
    const order = loadOrder(db, id);
    if (order.kind !== 'order' || !['draft', 'ordered', 'confirmed'].includes(order.status)) throw new PurchasingError(409, 'This order is already received or cancelled');
    const vendor = input.vendor_id === undefined ? assertVendor(db, order.vendor_id) : assertVendor(db, input.vendor_id);
    const existing = db.prepare('SELECT * FROM purchase_order_lines WHERE order_id = ? ORDER BY sort_order, id').all(id) as PurchaseLineRow[];
    const given = Array.isArray(input.lines) ? input.lines as Array<LineInput & { line_id?: unknown; received_quantity?: unknown }> : null;
    if (input.lines !== undefined && !given) throw new PurchasingError(400, 'lines must be a list');
    if (given && given.length > MAX_LINES) throw new PurchasingError(400, `At most ${MAX_LINES} items`);

    const received: ReceiveLine[] = [];
    const byId = new Map(existing.map((l) => [l.id, l]));
    const seen = new Set<number>();
    for (const raw of given ?? []) {
      if (raw.line_id === undefined || raw.line_id === null) continue;
      const line = byId.get(Number(raw.line_id));
      if (!line || !line.supply_id) throw new PurchasingError(400, 'Line not found on this order');
      if (seen.has(line.id)) throw new PurchasingError(400, 'A line is listed twice');
      seen.add(line.id);
      const supply = getSupply(db, line.supply_id);
      const quantity = nonNegativeNumber(raw.received_quantity, `${supply.name} amount`);
      const unit = raw.unit === undefined ? (line.unit ?? supply.base_unit) : lineUnit(raw.unit, supply);
      const typed = optionalPrice(raw, `${supply.name} price`);
      // No price typed: the supplier's price (if they changed it on their link), else the order's.
      const lineWithVendor = line as PurchaseLineRow & { vendor_price_minor?: number | null };
      // The supplier's price is for one unit; the line's price is for what arrived.
      const vendorTotal = lineWithVendor.vendor_price_minor === null || lineWithVendor.vendor_price_minor === undefined ? null : Math.round(lineWithVendor.vendor_price_minor * quantity);
      const fallback = vendorTotal ?? line.price_minor;
      const price = typed.price ?? (fallback ?? null);
      const cur = typed.price !== null ? typed.currency : (fallback !== null && fallback !== undefined ? line.price_currency : typed.currency);
      received.push({ lineId: line.id, supply, quantity, unit, baseQty: quantity > 0 ? baseQuantity(db, supply, quantity, unit, vendor?.id ?? null) : 0, price, currency: cur });
    }
    if (!given) {
      for (const line of existing) {
        if (!line.supply_id) continue;
        const supply = getSupply(db, line.supply_id);
        const quantity = Number(line.quantity ?? 0);
        const unit = line.unit ?? supply.base_unit;
        received.push({ lineId: line.id, supply, quantity, unit, baseQty: quantity > 0 ? baseQuantity(db, supply, quantity, unit, vendor?.id ?? null) : 0, price: line.price_minor, currency: line.price_currency });
      }
    } else {
      for (const line of existing) {
        if (!seen.has(line.id)) db.prepare('UPDATE purchase_order_lines SET received_quantity = 0 WHERE id = ?').run(line.id);
      }
      const extra = given.filter((raw) => raw.line_id === undefined || raw.line_id === null);
      if (extra.length) {
        const start = existing.length;
        const insert = db.prepare(`
          INSERT INTO purchase_order_lines (order_id, supply_id, description, quantity, unit, sort_order, created_at)
          VALUES (?, ?, ?, NULL, ?, ?, ?)
        `);
        extra.forEach((raw, k) => {
          const supply = resolveSupply(db, raw, actorUserId);
          const quantity = positiveNumber(raw.received_quantity ?? raw.quantity, `${supply.name} amount`);
          const unit = lineUnit(raw.unit, supply);
          const { price, currency: cur } = optionalPrice(raw, `${supply.name} price`);
          const lineId = Number(insert.run(id, supply.id, supply.name, unit, start + k, now()).lastInsertRowid);
          received.push({ lineId, supply, quantity, unit, baseQty: baseQuantity(db, supply, quantity, unit, vendor?.id ?? null), price, currency: cur });
        });
      }
    }
    if (!received.some((l) => l.baseQty > 0)) throw new PurchasingError(400, 'Tick at least one item that arrived');
    receiveInTxn(db, id, received, input, till, actorUserId, vendor);
  });
  return getPurchaseOrder(db, id);
}

/** Bought with no order (wet market, walk-in, a drop-off): goes straight into stock. */
export function createMarketPurchase(db: Db, input: ReceiveInput, till: TillCheck, actorUserId: string): PurchaseOrderView {
  const id = withTxn(() => {
    const vendor = assertVendor(db, input.vendor_id);
    const at = now();
    const orderId = Number(db.prepare(`
      INSERT INTO purchase_orders (number, kind, status, vendor_id, vendor_name, created_by, created_at, updated_at)
      VALUES (?, 'market', 'draft', ?, ?, ?, ?, ?)
    `).run(nextNumber(db), vendor?.id ?? null, vendor?.name ?? MARKET_VENDOR_NAME, actorUserId, at, at).lastInsertRowid);
    insertLines(db, orderId, input.lines, actorUserId);
    const rows = db.prepare('SELECT * FROM purchase_order_lines WHERE order_id = ? ORDER BY sort_order, id').all(orderId) as PurchaseLineRow[];
    const received: ReceiveLine[] = rows.map((line) => {
      const supply = getSupply(db, line.supply_id as string);
      const quantity = Number(line.quantity);
      const unit = line.unit ?? supply.base_unit;
      return { lineId: line.id, supply, quantity, unit, baseQty: baseQuantity(db, supply, quantity, unit, vendor?.id ?? null), price: line.price_minor, currency: line.price_currency };
    });
    receiveInTxn(db, orderId, received, { ...input, remember_vendor: vendor ? input.remember_vendor : false }, till, actorUserId, vendor);
    return orderId;
  });
  return getPurchaseOrder(db, id);
}

/** Money spent on something that is not stock (equipment, music, repair, cleaning, transport, other). */
export function createOtherPurchase(db: Db, input: {
  description?: unknown; amount_minor?: unknown; currency?: unknown; expense_type?: unknown; paid_to?: unknown; paid_with?: unknown; photos?: unknown; note?: unknown;
}, till: TillCheck, actorUserId: string): PurchaseOrderView {
  const id = withTxn(() => {
    const description = text(input.description, 'description', 200, true) as string;
    const amount = minor(input.amount_minor, 'amount');
    if (amount === 0) throw new PurchasingError(400, 'Enter how much was paid');
    const cur = currency(input.currency);
    let type: ExpenseType = guessExpenseType(description);
    if (input.expense_type !== undefined && input.expense_type !== null && input.expense_type !== '') {
      if (!(EXPENSE_TYPES as readonly string[]).includes(String(input.expense_type))) throw new PurchasingError(400, 'Unknown type');
      type = input.expense_type as ExpenseType;
    }
    const paidTo = text(input.paid_to, 'paid to', 120);
    const pay = paidWith(input.paid_with);
    const photoList = photos(db, input.photos);
    const at = now();
    const totals = { usd: cur === 'USD' ? amount : 0, khr: cur === 'KHR' ? amount : 0 };
    const orderId = Number(db.prepare(`
      INSERT INTO purchase_orders (number, kind, status, vendor_name, note, created_by, received_at, received_by, bill_total_minor, bill_currency,
        total_usd_cents, total_khr_riel, paid_with, paid_to, photos_json, created_at, updated_at)
      VALUES (?, 'other', 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nextNumber(db), paidTo, text(input.note, 'note', 500), actorUserId, at, actorUserId, amount, cur, totals.usd, totals.khr, pay, paidTo, JSON.stringify(photoList), at, at).lastInsertRowid);
    db.prepare(`
      INSERT INTO purchase_order_lines (order_id, supply_id, description, quantity, price_minor, price_currency, expense_type, sort_order, created_at)
      VALUES (?, NULL, ?, 1, ?, ?, ?, 0, ?)
    `).run(orderId, description, amount, cur, type, at);
    if (pay === 'till') {
      const reason = `Other: ${description}${paidTo ? ` (${paidTo})` : ''}`;
      const movementId = payFromTill(db, till, totals, reason.length > 120 ? `${reason.slice(0, 117)}...` : reason, receiptPhotoId(photoList), actorUserId);
      db.prepare('UPDATE purchase_orders SET cash_movement_id = ? WHERE id = ?').run(movementId, orderId);
    }
    return orderId;
  });
  return getPurchaseOrder(db, id);
}

/* ── finding items: search plus remembered words ──────────────────────── */

export function rememberWord(db: Db, word: unknown, supplyId: unknown, userId: string): void {
  const key = normalizeName(String(word ?? ''));
  if (!key || key.length > 80) throw new PurchasingError(400, 'word is required');
  try { getSupply(db, String(supplyId)); } catch { throw new PurchasingError(400, 'Item not found'); }
  const at = now();
  const upsert = db.prepare(`
    INSERT INTO purchase_word_memory (word, user_id, supply_id, uses, updated_at) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (word, user_id) DO UPDATE SET
      uses = CASE WHEN supply_id = excluded.supply_id THEN uses + 1 ELSE 1 END,
      supply_id = excluded.supply_id, updated_at = excluded.updated_at
  `);
  withTxn(() => {
    upsert.run(key, userId, String(supplyId), at);
    upsert.run(key, '', String(supplyId), at);
  });
}

/**
 * Finds ingredients for what was said or typed. Every word must match (in any order, in the English or Khmer
 * name). If nothing has every word, items with some of the words are offered instead (partial), so
 * "hamburger beef" still shows the beef. A word someone picked before comes back as `remembered`.
 */
export function searchPurchasableItems(db: Db, query: unknown, userId: string, limit = 30) {
  const q = typeof query === 'string' ? query.normalize('NFC').trim().slice(0, 80) : '';
  const select = `
    SELECT s.id, s.name, s.name_km, s.base_unit, s.pack_size, s.pack_label, s.category, s.stock_quantity, s.unit_cost,
      COALESCE(s.needs_review, 0) AS needs_review, s.vendor_id AS usual_vendor_id, v.name AS usual_vendor_name
    FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE s.deleted_at IS NULL AND s.is_active = 1`;
  if (!q) return { remembered: null, partial: false, items: db.prepare(`${select} ORDER BY s.name COLLATE NOCASE LIMIT ?`).all(limit) };
  const key = normalizeName(q);
  const memory = db.prepare(`
    SELECT supply_id FROM purchase_word_memory WHERE word = ? AND user_id IN (?, '') ORDER BY user_id = '' , uses DESC LIMIT 1
  `).get(key, userId) as { supply_id: string } | undefined;

  const words = [...new Set(q.toLowerCase().split(/\s+/).filter((w) => w.length >= 2))].slice(0, 6);
  if (words.length === 0) words.push(q.toLowerCase());
  const one = '(s.name LIKE ? OR s.name_km LIKE ? OR s.product_number LIKE ?)';
  const likes = (w: string) => [`%${w}%`, `%${w}%`, `%${w}%`];
  const phrase = `%${q}%`;
  let partial = false;
  let items = db.prepare(`${select} AND ${words.map(() => one).join(' AND ')}
    ORDER BY (s.name LIKE ? OR s.name_km LIKE ?) DESC, s.name COLLATE NOCASE LIMIT ?`)
    .all(...words.flatMap(likes), phrase, phrase, limit) as Array<{ id: string }>;
  if (items.length === 0 && words.length > 1) {
    partial = true;
    const score = words.map(() => `(CASE WHEN ${one} THEN 1 ELSE 0 END)`).join(' + ');
    items = db.prepare(`${select} AND (${words.map(() => one).join(' OR ')})
      ORDER BY (${score}) DESC, s.name COLLATE NOCASE LIMIT ?`)
      .all(...words.flatMap(likes), ...words.flatMap(likes), limit) as Array<{ id: string }>;
  }
  let remembered: unknown = null;
  if (memory) {
    remembered = db.prepare(`${select} AND s.id = ?`).get(memory.supply_id) ?? null;
    if (remembered) {
      const rest = items.filter((i) => i.id !== memory.supply_id);
      return { remembered, partial, items: [remembered, ...rest].slice(0, limit) };
    }
  }
  return { remembered, partial, items };
}

/* ── vendors and categories ───────────────────────────────────────────── */

const VENDOR_COLUMNS = 'id, name, phone, phone_2, country_code, telegram, contact_name, address, notes, send_via, is_active, created_at, updated_at';

export function listPurchasingVendors(db: Db, search: unknown) {
  const q = typeof search === 'string' ? search.trim().slice(0, 80) : '';
  return db.prepare(`
    SELECT ${VENDOR_COLUMNS},
      (SELECT COUNT(*) FROM supply_vendors sv JOIN supplies s ON s.id = sv.supply_id AND s.deleted_at IS NULL WHERE sv.vendor_id = vendors.id) AS item_count
    FROM vendors WHERE deleted_at IS NULL AND is_active = 1 ${q ? 'AND (name LIKE ? OR phone LIKE ? OR contact_name LIKE ?)' : ''}
    ORDER BY name COLLATE NOCASE LIMIT 200
  `).all(...(q ? [`%${q}%`, `%${q}%`, `%${q}%`] : []));
}

function sendVia(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'telegram' || value === 'sms') return value;
  throw new PurchasingError(400, 'send_via must be telegram or sms');
}

export function createPurchasingVendor(db: Db, input: Record<string, unknown>) {
  const name = text(input.name, 'name', 200, true) as string;
  const others = db.prepare('SELECT id, name FROM vendors WHERE deleted_at IS NULL').all() as Array<{ id: string; name: string }>;
  const exact = others.find((v) => normalizeName(v.name) === normalizeName(name));
  if (exact) throw new PurchasingError(409, 'This vendor already exists', 'vendor_exists', { matches: [exact] });
  const similar = others.filter((v) => namesLookAlike(v.name, name)).slice(0, 5);
  if (similar.length && input.confirm_new !== true) {
    throw new PurchasingError(409, 'A vendor with a similar name exists. Use that one?', 'vendor_similar', { matches: similar });
  }
  const id = `ven_${randomBytes(8).toString('hex')}`;
  const at = now();
  db.prepare(`
    INSERT INTO vendors (id, name, phone, telegram, contact_name, address, notes, send_via, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, name, text(input.phone, 'phone', 60), text(input.telegram, 'telegram', 120), text(input.contact_name, 'contact', 120),
    text(input.address, 'place', 300), text(input.notes, 'notes', 500), sendVia(input.send_via), at, at);
  return db.prepare(`SELECT ${VENDOR_COLUMNS} FROM vendors WHERE id = ?`).get(id);
}

export function updatePurchasingVendor(db: Db, id: string, input: Record<string, unknown>) {
  const existing = db.prepare(`SELECT ${VENDOR_COLUMNS} FROM vendors WHERE id = ? AND deleted_at IS NULL`).get(id) as Record<string, unknown> | undefined;
  if (!existing) throw new PurchasingError(404, 'Vendor not found');
  const name = input.name === undefined ? String(existing.name) : text(input.name, 'name', 200, true) as string;
  const clash = db.prepare('SELECT id FROM vendors WHERE deleted_at IS NULL AND id != ? AND name = ? COLLATE NOCASE').get(id, name);
  if (clash) throw new PurchasingError(409, 'Another vendor has this name', 'vendor_exists');
  const pick = (key: string, max: number, label: string) => (input[key] === undefined ? existing[key] : text(input[key], label, max));
  db.prepare(`
    UPDATE vendors SET name = ?, phone = ?, telegram = ?, contact_name = ?, address = ?, notes = ?, send_via = ?, updated_at = ? WHERE id = ?
  `).run(name, pick('phone', 60, 'phone'), pick('telegram', 120, 'telegram'), pick('contact_name', 120, 'contact'), pick('address', 300, 'place'),
    pick('notes', 500, 'notes'), input.send_via === undefined ? existing.send_via : sendVia(input.send_via), now(), id);
  return db.prepare(`SELECT ${VENDOR_COLUMNS} FROM vendors WHERE id = ?`).get(id);
}

export function listVendorItems(db: Db, vendorId: string) {
  if (!assertVendor(db, vendorId)) throw new PurchasingError(404, 'Vendor not found');
  return db.prepare(`
    SELECT s.id, s.name, s.name_km, s.base_unit, s.category, sv.vendor_item_name, sv.pack_size, sv.pack_label, sv.unit_cost,
      (s.vendor_id = sv.vendor_id) AS is_usual
    FROM supply_vendors sv JOIN supplies s ON s.id = sv.supply_id AND s.deleted_at IS NULL
    WHERE sv.vendor_id = ? ORDER BY s.category COLLATE NOCASE, s.name COLLATE NOCASE
  `).all(vendorId);
}

/** Adds items to what a vendor sells, by ids or a whole category at once. Items already listed are left as they are. */
export function addVendorItems(db: Db, vendorId: string, input: { supply_ids?: unknown; category?: unknown }): number {
  if (!assertVendor(db, vendorId)) throw new PurchasingError(404, 'Vendor not found');
  let ids: string[];
  if (typeof input.category === 'string' && input.category.trim()) {
    ids = (db.prepare('SELECT id FROM supplies WHERE deleted_at IS NULL AND category = ? COLLATE NOCASE').all(input.category.trim()) as Array<{ id: string }>).map((r) => r.id);
  } else if (Array.isArray(input.supply_ids) && input.supply_ids.length > 0 && input.supply_ids.length <= 1000) {
    ids = input.supply_ids.map(String);
    for (const sid of ids) {
      if (!db.prepare('SELECT 1 FROM supplies WHERE id = ? AND deleted_at IS NULL').get(sid)) throw new PurchasingError(400, 'Item not found');
    }
  } else {
    throw new PurchasingError(400, 'Give supply_ids or a category');
  }
  const at = now();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO supply_vendors (id, supply_id, vendor_id, created_at, updated_at)
    VALUES ('sv_' || lower(hex(randomblob(8))), ?, ?, ?, ?)
  `);
  return withTxn(() => ids.reduce((added, sid) => added + insert.run(sid, vendorId, at, at).changes, 0));
}

export function listCategories(db: Db) {
  return db.prepare(`
    SELECT category AS name, COUNT(*) AS item_count FROM supplies
    WHERE deleted_at IS NULL AND category IS NOT NULL AND TRIM(category) != ''
    GROUP BY category COLLATE NOCASE ORDER BY category COLLATE NOCASE
  `).all();
}

export function setSupplyCategory(db: Db, supplyId: string, category: unknown): void {
  try { getSupply(db, supplyId); } catch { throw new PurchasingError(404, 'Item not found'); }
  db.prepare('UPDATE supplies SET category = ?, updated_at = ? WHERE id = ?').run(text(category, 'category', 80), now(), supplyId);
}

/* ── suggested order from sales ───────────────────────────────────────── */

/** Top menu groups that belong to the bar. Everything else is the kitchen's. */
const BAR_MENU = /(beer|drink|spirit|wine|cocktail|liquor|bar\b|coffee|tea\b|juice|shake|soft|water)/i;

export interface Suggestion {
  supply_id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null;
  usual_vendor_id: string | null; usual_vendor_name: string | null; needs_review: number;
  area: 'kitchen' | 'bar' | 'both'; order_unit: string; per_day: number; suggested: number; estimate: boolean;
}

function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/**
 * What the menu used, from sales and recipes (Draft recipes too: they are only used to estimate here and never
 * change stock). Average per day over the last `days` full business days, times `cover` days, rounded up to
 * whole pieces or half kilos/litres.
 */
export function suggestFromSales(db: Db, options: { days?: unknown; cover?: unknown; area?: unknown } = {}) {
  const days = Math.min(Math.max(Math.round(Number(options.days) || 7), 1), 60);
  const cover = Math.min(Math.max(Number(options.cover) || 1, 0.5), 30);
  const area = options.area === 'kitchen' || options.area === 'bar' ? options.area : null;
  let tz = 'Asia/Phnom_Penh';
  try {
    tz = resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone || tz;
  } catch { /* fall back to Cambodia */ }
  const startTime = tenantBusinessDayStartTime(db);
  const today = localDateInTimezone(new Date(), tz, startTime);
  const fromDate = addDays(today, -days);
  const [windowStart] = dayBoundsInTimezone(fromDate, tz, startTime);
  const [windowEnd] = dayBoundsInTimezone(today, tz, startTime);

  const rows = db.prepare(`
    SELECT ri.supply_id, ri.unit, COALESCE(pc.name, c.name, '') AS menu_group,
      SUM(oi.quantity * ri.quantity / COALESCE(NULLIF(r.yield_quantity, 0), 1)) AS used, MAX(r.is_active) AS any_active
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN products p ON p.id = oi.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    JOIN recipes r ON r.product_id = oi.product_id
    JOIN recipe_items ri ON ri.recipe_id = r.id AND ri.supply_id IS NOT NULL
    WHERE oi.created_at >= ? AND oi.created_at < ?
      AND oi.voided_at IS NULL AND COALESCE(oi.status, '') <> 'cancelled' AND COALESCE(o.status, '') <> 'cancelled'
    GROUP BY ri.supply_id, ri.unit, menu_group
  `).all(windowStart, windowEnd) as Array<{ supply_id: string; unit: string; menu_group: string; used: number; any_active: number }>;

  const supplies = new Map((db.prepare(`
    SELECT s.id, s.name, s.name_km, s.base_unit, s.pack_size, s.vendor_id, v.name AS vendor_name, COALESCE(s.needs_review, 0) AS needs_review
    FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE s.deleted_at IS NULL AND s.is_active = 1
  `).all() as Array<{ id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null; vendor_id: string | null; vendor_name: string | null; needs_review: number }>)
    .map((row) => [row.id, row]));

  const totals = new Map<string, { used: number; bar: boolean; kitchen: boolean; active: boolean }>();
  for (const row of rows) {
    const supply = supplies.get(row.supply_id);
    if (!supply) continue;
    let used: number;
    try { used = row.unit === supply.base_unit ? row.used : convertQuantity(row.used, row.unit, supply.base_unit); } catch { continue; }
    const t = totals.get(row.supply_id) ?? { used: 0, bar: false, kitchen: false, active: false };
    t.used += used;
    if (BAR_MENU.test(row.menu_group)) t.bar = true; else t.kitchen = true;
    if (row.any_active) t.active = true;
    totals.set(row.supply_id, t);
  }

  const items: Suggestion[] = [];
  for (const [id, t] of totals) {
    const supply = supplies.get(id)!;
    const where: Suggestion['area'] = t.bar && t.kitchen ? 'both' : t.bar ? 'bar' : 'kitchen';
    if (area && where !== area && where !== 'both') continue;
    const orderUnit = supply.base_unit === 'g' ? 'kg' : supply.base_unit === 'ml' ? 'l' : supply.base_unit;
    const perDayBase = t.used / days;
    const perDay = orderUnit === supply.base_unit ? perDayBase : convertQuantity(perDayBase, supply.base_unit, orderUnit);
    const step = orderUnit === 'each' ? 1 : 0.5;
    const need = perDay * cover;
    if (!(need > 0)) continue;
    items.push({
      supply_id: id, name: supply.name, name_km: supply.name_km, base_unit: supply.base_unit, pack_size: supply.pack_size,
      usual_vendor_id: supply.vendor_id, usual_vendor_name: supply.vendor_name, needs_review: supply.needs_review,
      area: where, order_unit: orderUnit, per_day: Math.round(perDay * 100) / 100,
      suggested: Math.max(step, Math.ceil(need / step - 1e-9) * step), estimate: !t.active,
    });
  }
  const areaOrder = { kitchen: 0, bar: 1, both: 2 } as const;
  items.sort((a, b) => (areaOrder[a.area] - areaOrder[b.area])
    || (b.per_day * (b.order_unit === 'each' ? 0.1 : 1)) - (a.per_day * (a.order_unit === 'each' ? 0.1 : 1)));

  const sold = db.prepare(`
    SELECT COALESCE(SUM(oi.quantity), 0) AS units,
      COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM recipes r WHERE r.product_id = oi.product_id) THEN oi.quantity ELSE 0 END), 0) AS covered
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE oi.created_at >= ? AND oi.created_at < ? AND oi.voided_at IS NULL AND COALESCE(oi.status, '') <> 'cancelled' AND COALESCE(o.status, '') <> 'cancelled'
  `).get(windowStart, windowEnd) as { units: number; covered: number };
  return {
    days, cover, from: fromDate, to: addDays(today, -1), window_start: windowStart, window_end: windowEnd,
    units_sold: sold.units, units_with_recipe: sold.covered,
    coverage_percent: sold.units > 0 ? Math.round((100 * sold.covered) / sold.units) : null,
    items,
  };
}
