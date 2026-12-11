import { pinClientKey } from '../middleware/security';
import { createHash } from 'crypto';
import { requireOpenSessionForSale } from '../services/shift-session-gate';
import { Router, Request, Response } from 'express';
import { getDatabase, generateOrderNumber, now, parseItemJson, parseRowJson, withTxn, verifyPin, getSettingValue, insertOrderItemAddons, attachEffectiveAddons, utcDayBounds, utcTodayDate, recordOrderAudit, dayBoundsInTimezone, localDateInTimezone, tenantBusinessDayStartTime } from '../db';
import { resolveRegionalSnapshot } from '../countries';
import {
  calculateConfiguredChargeTaxes,
  calculateItemTax,
  combineItemAndChargeTaxes,
  getActiveCountryPack,
  getConfiguredChargeTaxCategories,
  invertTaxBreakdown,
  invertTaxSnapshot,
  normalizeChargeAmount,
} from '../services/tax';
import { applyPayableRounding } from '../services/tax-engine';
import { calculateOrderTotals, recomputeOrderTotals } from '../services/orders';
import { adjustProductStock, resolveInventoryDeduction } from '../services/inventory';
import { applyRecipeSnapshot, buildRecipeSnapshot, parseRecipeSnapshot } from '../services/recipes';
import { notifyKdsUpdate, notifyOrderUpdated } from '../services/kds';
import { cloudSync } from '../services/cloud-sync';
import { validateOrderNotes, validateItemNotes, validateProductQuantity } from './orders-validation';
import { hasPermission, requirePermission } from '../services/authorization';
import { COMP_REASONS, removalRequiresApproval, resolveApproval, withinChangeWindow, type Approval } from '../services/item-approvals';
import { activeSpecialPrices, readSpecialPriceEvents } from '../services/special-prices';
import { orderHasCoupon } from '../services/coupons';
import { findDiscountApprover } from '../services/discount-approval';
import { SPECIAL_ITEM_PERMISSION, specialItemOverride } from '../services/special-items';
import { ROLE_ACCESS, hasRole } from '../../shared/role-permissions';
import { getCurrencyFractionDigits, getCurrencyMinorUnitFactor } from '../countries';
import { getTenantCurrency, syncUnpaidBillsForOrder } from './bills';
import expressRateLimit from 'express-rate-limit';
import { randomUUID } from 'crypto';

const router = Router();

/** Reasons offered by the Void ticket button on the ticket screen. */
export const VOID_TICKET_REASONS = ['Rung in twice', 'Customer left', 'Wrong table', 'Other'];
const orderReadRateLimit = expressRateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false });
const orderWriteRateLimit = expressRateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
// Kept as its own bucket rather than folded into orderWriteRateLimit: this limit
// had its own counter when the route lived in the registrar, and sharing a
// counter would let unrelated order writes exhaust the item-void budget.
const orderItemCancelRateLimit = expressRateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
const MAX_ORDER_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_ORDER_ITEMS = 200;

function reportOrderCreateFailure(status: number, itemCount: number, stage: 'inventory_validation' | 'order_insert'): void {
  try {
    cloudSync.reportDiagnostic({
      event_id: randomUUID(),
      event_code: 'order.create.failed',
      severity: 'error',
      message: 'Order creation failed',
      metadata: { stage, status, item_count: itemCount },
      occurred_at: new Date().toISOString(),
    });
  } catch { /* diagnostics must never mask the original failure */ }
}

function orderIdempotencyKey(req: Request): string | null {
  const raw = req.get('Idempotency-Key');
  if (raw === undefined) return null;
  const supplied = raw.trim();
  if (!supplied) return null;
  if (supplied.length > MAX_ORDER_IDEMPOTENCY_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(supplied)) {
    throw Object.assign(new Error('Idempotency-Key is invalid or too long'), { statusCode: 400 });
  }
  return supplied;
}

function getStoredOrderReplay(
  db: ReturnType<typeof getDatabase>,
  userId: string,
  idempotencyKey: string,
  requestHash: string,
): unknown | null {
  const prior = db.prepare(`
    SELECT request_hash, response_json
    FROM order_idempotency
    WHERE (user_id = ? OR user_id = 'legacy') AND idempotency_key = ?
    ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
    LIMIT 1
  `).get(userId, idempotencyKey, userId) as { request_hash: string; response_json: string } | undefined;
  if (!prior) return null;
  if (prior.request_hash !== requestHash) {
    throw Object.assign(new Error('Idempotency-Key was already used for a different order request'), { statusCode: 409 });
  }
  try {
    return JSON.parse(prior.response_json);
  } catch {
    throw Object.assign(new Error('Stored order response is invalid'), { statusCode: 500 });
  }
}

// Rate limiting for PIN validation (simple in-memory)
const pinAttempts = new Map<string, { count: number; resetAt: number }>();
const PIN_MAX_ATTEMPTS = 5;
const PIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export function checkPinRateLimit(key: string): boolean {
  const now = Date.now();
  // Sweep expired rate limit entries when map grows beyond threshold.
  if (pinAttempts.size > 500) {
    for (const [k, v] of pinAttempts.entries()) {
      if (now > v.resetAt) pinAttempts.delete(k);
    }
  }
  const entry = pinAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    pinAttempts.set(key, { count: 1, resetAt: now + PIN_WINDOW_MS });
    return true;
  }
  if (entry.count >= PIN_MAX_ATTEMPTS) return false;
  entry.count++;
  return true;
}

export function resetPinRateLimitForTests(): void {
  pinAttempts.clear();
}

/** A correct PIN clears that key's count, so only wrong PINs lead to a lockout. */
export function clearPinAttempts(key: string): void {
  pinAttempts.delete(key);
}

function syncCustomerTagCounts(db: any, customerId: string, items: { product_id: string; quantity: number }[]) {
  const row = db.prepare('SELECT tag_counts FROM customers WHERE id = ?').get(customerId) as any;
  if (!row) return;
  let counts: Record<string, number> = {};
  try { counts = row.tag_counts ? JSON.parse(row.tag_counts) : {}; } catch { counts = {}; }
  for (const item of items) {
    const product = db.prepare('SELECT tags FROM products WHERE id = ?').get(item.product_id) as any;
    if (!product?.tags) continue;
    let tags: string[] = [];
    try { tags = JSON.parse(product.tags); } catch { continue; }
    for (const tag of tags) {
      if (tag && typeof tag === 'string') counts[tag] = (counts[tag] || 0) + (item.quantity || 1);
    }
  }
  db.prepare('UPDATE customers SET tag_counts = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(counts), now(), customerId);
}

/** Resolves and validates item add-ons against catalog to enforce authoritative pricing. */
function getSellableProduct(db: ReturnType<typeof getDatabase>, productId: unknown): any {
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId) as any;
  if (!product) {
    throw Object.assign(new Error(`Product ${productId} not found`), { statusCode: 400 });
  }
  if (product.deleted_at || product.is_active === 0) {
    throw Object.assign(new Error(`${product.name} is not available`), { statusCode: 400 });
  }
  return product;
}

function resolveItemAddons(
  db: ReturnType<typeof getDatabase>,
  productId: string,
  addons: any[] | null | undefined,
): { id: string; name: string; price: number; quantity: number }[] {
  const addonInputs = Array.isArray(addons) ? addons : [];

  const linkedGroupIds = new Set(
    (db.prepare('SELECT addon_group_id FROM addon_group_product WHERE product_id = ?').all(productId) as { addon_group_id: string }[])
      .map((row) => row.addon_group_id),
  );

  const resolved: { id: string; name: string; price: number; quantity: number }[] = [];
  const groupSelections = new Map<string, { totalQty: number; hasMultiQty: boolean }>();

  for (const addon of addonInputs) {
    if (!addon) continue;
    if (!addon.id || typeof addon.id !== 'string') {
      throw new Error('Each add-on must reference a valid catalog add-on ID');
    }
    const catalog = db.prepare('SELECT * FROM addons WHERE id = ?').get(addon.id) as
      | { id: string; addon_group_id: string; name: string; price: number; is_active: number }
      | undefined;
    if (!catalog) {
      throw new Error(`Add-on "${addon.id}" was not found`);
    }
    if (catalog.is_active !== 1) {
      throw new Error(`Add-on "${catalog.name}" is not available`);
    }
    if (!linkedGroupIds.has(catalog.addon_group_id)) {
      throw new Error(`Add-on "${catalog.name}" is not available for this product`);
    }

    const quantity = addon.quantity ?? 1;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(`Invalid add-on quantity for "${catalog.name}": must be a positive integer`);
    }

    resolved.push({ id: catalog.id, name: catalog.name, price: Number(catalog.price) || 0, quantity });

    const qty = Math.max(1, Math.floor(quantity));
    const current = groupSelections.get(catalog.addon_group_id) || { totalQty: 0, hasMultiQty: false };
    groupSelections.set(catalog.addon_group_id, {
      totalQty: current.totalQty + qty,
      hasMultiQty: current.hasMultiQty || qty > 1,
    });
  }

  // Validate every group linked to the product, not just ones with a selection —
  // otherwise a required group (e.g. Size) can be silently skipped by omitting `addons`.
  for (const groupId of linkedGroupIds) {
    const group = db.prepare('SELECT * FROM addon_groups WHERE id = ? AND is_active = 1').get(groupId) as any;
    if (!group) continue;
    const selection = groupSelections.get(groupId) || { totalQty: 0, hasMultiQty: false };

    if (!group.allow_multiple_quantities && selection.hasMultiQty) {
      throw new Error(`Add-on group "${group.name}" does not allow multiple quantities`);
    }

    // 0 or empty means "no limit", the same as the till (AddonModal) and the menu screens.
    if (Number(group.max_selection) > 0 && selection.totalQty > Number(group.max_selection)) {
      throw new Error(`Total add-on quantity for group "${group.name}" exceeds maximum allowed (${group.max_selection})`);
    }

    const requiredMin = group.is_required ? Math.max(1, group.min_selection || 1) : (group.min_selection || 0);
    if (requiredMin > 0 && selection.totalQty < requiredMin) {
      throw new Error(`Selection for group "${group.name}" requires at least ${requiredMin} item(s)`);
    }
  }

  return resolved;
}

function addDaysToDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Resolves ?range=today|yesterday|week or ?business_date=YYYY-MM-DD to a UTC range in the tenant timezone and business day. */
function resolveBusinessRange(query: Request['query']): [string, string] | null {
  const range = typeof query.range === 'string' ? query.range : '';
  const customDate = typeof query.business_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.business_date) ? query.business_date : null;
  if (!customDate && !['today', 'yesterday', 'week'].includes(range)) return null;
  let timezone: string;
  try {
    timezone = resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone;
  } catch {
    timezone = getSettingValue('timezone') || 'UTC';
  }
  const startTime = tenantBusinessDayStartTime();
  const today = localDateInTimezone(new Date(), timezone, startTime);
  const [from, to] = customDate
    ? [customDate, customDate]
    : range === 'yesterday' ? [addDaysToDate(today, -1), addDaysToDate(today, -1)]
      : range === 'week' ? [addDaysToDate(today, -6), today]
        : [today, today];
  return [dayBoundsInTimezone(from, timezone, startTime)[0], dayBoundsInTimezone(to, timezone, startTime)[1]];
}

/** "Cash", "ACLEDA", "Cash + Card"… from the order's paid bills, for the list view. */
/** Names of the staff who took payments on these bills (from payment_details.taken_by_name), in order. */
function paidByNames(bills: Array<{ payment_details?: unknown }>): string | null {
  const names: string[] = [];
  for (const bill of bills) {
    let lines: unknown = bill.payment_details;
    if (typeof lines === 'string') { try { lines = JSON.parse(lines); } catch { lines = []; } }
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      const name = (line as { taken_by_name?: unknown })?.taken_by_name;
      if (typeof name === 'string' && name && !names.includes(name)) names.push(name);
    }
  }
  return names.length ? names.join(', ') : null;
}

function paidWith(bills: { payment_status?: string; payment_details?: unknown }[], names: Map<number, string>): string | null {
  const labels = new Set<string>();
  for (const bill of bills) {
    if (bill.payment_status !== 'paid' && bill.payment_status !== 'partially_refunded') continue;
    const lines: { method?: string; payment_method_id?: number }[] = Array.isArray(bill.payment_details) ? bill.payment_details : [];
    for (const line of lines) {
      const method = String(line?.method || '').toLowerCase();
      labels.add(method === 'cash' ? 'Cash' : method === 'card' ? 'Card' : names.get(Number(line?.payment_method_id)) || (method ? method[0].toUpperCase() + method.slice(1) : 'Other'));
    }
  }
  return labels.size ? Array.from(labels).join(' + ') : null;
}

router.get('/', orderReadRateLimit, requirePermission('orders.read'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const wheres: string[] = [];
    const params: any[] = [];

    if (req.query.status) {
      const statuses = (req.query.status as string).split(',');
      if (statuses.length === 1) {
        wheres.push('status = ?');
        params.push(statuses[0]);
      } else {
        wheres.push(`status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }
    if (req.query.type) {
      wheres.push('type = ?');
      params.push(req.query.type);
    }
    // Filter by UTC day or date range across indexed created_at column.
    const businessRange = resolveBusinessRange(req.query);
    if (businessRange) {
      const includeOpen = req.query.include_open === '1' || req.query.include_open === 'true';
      wheres.push(includeOpen
        ? "((created_at >= ? AND created_at < ?) OR status IN ('pending', 'preparing', 'ready', 'served'))"
        : '(created_at >= ? AND created_at < ?)');
      params.push(businessRange[0], businessRange[1]);
    } else if (req.query.today && req.query.today !== '0' && req.query.today !== 'false') {
      const [s, e] = utcDayBounds(utcTodayDate());
      wheres.push('created_at >= ? AND created_at < ?');
      params.push(s, e);
    } else {
      const startDate = typeof req.query.start_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.start_date) ? req.query.start_date : null;
      const endDate = typeof req.query.end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.end_date) ? req.query.end_date : null;
      if (startDate) {
        wheres.push('created_at >= ?');
        params.push(utcDayBounds(startDate)[0]);
      }
      if (endDate) {
        wheres.push('created_at < ?');
        params.push(utcDayBounds(endDate)[1]);
      }
    }
    if (req.query.table_id) {
      wheres.push('table_id = ?');
      params.push(req.query.table_id);
    }
    // Cursor pagination: `before` / `after` are ORDER BY keys (created_at),
    // composed with `id` to break ties when many orders share a second.
    if (typeof req.query.before_id === 'string' && /^\d+$/.test(req.query.before_id)) {
      const oid = parseInt(req.query.before_id, 10);
      const ref = db.prepare('SELECT created_at FROM orders WHERE id = ?').get(oid) as { created_at: string } | undefined;
      if (ref) {
        wheres.push('(created_at, id) < (?, ?)');
        params.push(ref.created_at, oid);
      }
    }

    const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : '';
    // Limit per-page items with default 50 and maximum 500.
    const requestedPerPage = req.query.per_page ? parseInt(req.query.per_page as string, 10) : NaN;
    const perPage = Number.isInteger(requestedPerPage) && requestedPerPage > 0
      ? Math.min(requestedPerPage, 500)
      : 50;
    const perPagePlusOne = perPage + 1;

    const orders = db.prepare(`
      SELECT * FROM orders
      ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, perPagePlusOne) as any[];

    const hasMore = orders.length > perPage;
    const pageOrders = hasMore ? orders.slice(0, perPage) : orders;
    const nextCursor = hasMore ? pageOrders[pageOrders.length - 1].id : null;

    // Batch hydrate relations for page orders.
    const ordersWithRelations = batchHydrateOrders(db, pageOrders);

    res.json({
      orders: ordersWithRelations,
      ...(nextCursor !== null && { nextCursor }),
    });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

/** Batches order relations and WhatsApp receipt status into IN queries. */
type WhatsAppReceiptStatus = 'sent' | 'partial' | 'pending' | 'failed' | null;

function summarizeWhatsAppReceiptStatuses(statuses: (string | null)[]): WhatsAppReceiptStatus {
  const positiveStatuses = statuses.filter((status) => status === 'sent' || status === 'delivered' || status === 'read');
  if (positiveStatuses.length === statuses.length && statuses.length > 0) return 'sent';
  if (positiveStatuses.length > 0) return 'partial';
  if (statuses.some((status) => status === 'queued' || status === 'typing')) return 'pending';
  if (statuses.some((status) => status === 'failed')) return 'failed';
  return null;
}

function batchHydrateOrders(db: ReturnType<typeof getDatabase>, orders: any[]) {
  if (orders.length === 0) return [];
  // Normalize JSON text columns on orders and items.
  const parsedOrders = orders.map(parseRowJson);
  const ids = parsedOrders.map((o) => o.id);
  const tableIds = Array.from(new Set(parsedOrders.map((o: any) => o.table_id).filter(Boolean)));
  const customerIds = Array.from(new Set(parsedOrders.map((o: any) => o.customer_id).filter(Boolean)));

  const orderIdsCsv = `(${ids.map(() => '?').join(',')})`;
  const itemsRows = db.prepare(`SELECT * FROM order_items WHERE order_id IN ${orderIdsCsv} ORDER BY order_id, id`).all(...ids).map(parseItemJson);
  // Attach resolved addons and regroup by order_id.
  const itemsWithAddons = attachEffectiveAddons(db, itemsRows as any[]);
  const itemsByOrder = new Map<number, any[]>();
  for (const it of itemsWithAddons) {
    const list = itemsByOrder.get(it.order_id) || [];
    list.push(it);
    itemsByOrder.set(it.order_id, list);
  }

  const tablesById = new Map<string, any>();
  if (tableIds.length > 0) {
    const ph = tableIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM tables WHERE id IN (${ph})`).all(...tableIds) as any[];
    for (const t of rows) tablesById.set(t.id, t);
  }
  const customersById = new Map<string, any>();
  if (customerIds.length > 0) {
    const ph = customerIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM customers WHERE id IN (${ph})`).all(...customerIds);
    for (const c of rows as any[]) customersById.set(c.id, parseRowJson(c));
  }
  const billsByOrderId = new Map<number, any[]>();
  const billsById = new Map<number, any>();
  const billRows = db.prepare(`SELECT * FROM bills WHERE order_id IN ${orderIdsCsv}`).all(...ids) as any[];
  for (const b of billRows) {
    const parsed = parseRowJson(b);
    const siblings = billsByOrderId.get(parsed.order_id) || [];
    siblings.push(parsed);
    billsByOrderId.set(parsed.order_id, siblings);
    billsById.set(parsed.id, parsed);
  }
  const loyaltyByBillId = new Map<number, { earned: number; redeemed: number }>();
  if (billsById.size > 0) {
    const billIds = Array.from(billsById.keys());
    const ph = billIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT bill_id, type, COALESCE(SUM(amount),0) as total FROM loyalty_ledger WHERE bill_id IN (${ph}) AND type IN ('credit', 'debit') GROUP BY bill_id, type`).all(...billIds) as { bill_id: number; type: 'credit' | 'debit'; total: number }[];
    for (const r of rows) {
      const current = loyaltyByBillId.get(r.bill_id) || { earned: 0, redeemed: 0 };
      if (r.type === 'credit') current.earned = Number(r.total) || 0;
      if (r.type === 'debit') current.redeemed = Number(r.total) || 0;
      loyaltyByBillId.set(r.bill_id, current);
    }
  }
  const whatsappReceiptStatusByBillId = new Map<number, string>();
  const paidBillIdsByOrderId = new Map<number, number[]>();
  const receiptBillIds = Array.from(billsByOrderId.entries()).flatMap(([orderId, bills]) => {
    const paidBillIds = bills.filter((bill) => bill.payment_status === 'paid').map((bill) => bill.id);
    paidBillIdsByOrderId.set(orderId, paidBillIds);
    return paidBillIds;
  });
  if (receiptBillIds.length > 0) {
    const ph = receiptBillIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT bill_id, status
      FROM whatsapp_messages
      WHERE direction = 'outbound'
        AND kind = 'bill_receipt'
        AND bill_id IN (${ph})
      ORDER BY id DESC
    `).all(...receiptBillIds) as { bill_id: number; status: string }[];
    for (const row of rows) {
      if (!whatsappReceiptStatusByBillId.has(row.bill_id)) {
        whatsappReceiptStatusByBillId.set(row.bill_id, row.status);
      }
    }
  }
  const whatsappReceiptStatusByOrderId = new Map<number, WhatsAppReceiptStatus>();
  for (const [orderId, billIds] of paidBillIdsByOrderId) {
    whatsappReceiptStatusByOrderId.set(
      orderId,
      summarizeWhatsAppReceiptStatuses(
        billIds.map((billId) => whatsappReceiptStatusByBillId.get(billId) ?? null),
      ),
    );
  }
  const methodNameById = new Map<number, string>((db.prepare('SELECT id, name FROM payment_methods').all() as { id: number; name: string }[])
    .map((m) => [m.id, m.name.replace(/\s*\(manual\)\s*$/i, '').trim()]));
  const staffNameById = new Map<string, string>();
  const staffIds = Array.from(new Set(parsedOrders.map((o: { user_id?: string | null }) => o.user_id).filter(Boolean)));
  if (staffIds.length > 0) {
    const rows = db.prepare(`SELECT id, name FROM users WHERE id IN (${staffIds.map(() => '?').join(',')})`).all(...staffIds) as { id: string; name: string }[];
    for (const u of rows) staffNameById.set(u.id, u.name);
  }
  const loyaltyEnabled = ['true', '1'].includes(getSettingValue('loyalty_enabled') || '');
  const loyaltyByCustomerId = new Map<string, { credits: number; debits: number }>();
  const billCustomerIds = Array.from(new Set(Array.from(billsById.values()).map((bill) => bill.customer_id).filter(Boolean)));
  if (loyaltyEnabled && billCustomerIds.length > 0) {
    const ph = billCustomerIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT customer_id, type, COALESCE(SUM(amount), 0) as total
      FROM loyalty_ledger
      WHERE customer_id IN (${ph})
        AND type IN ('credit', 'debit')
      GROUP BY customer_id, type
    `).all(...billCustomerIds) as { customer_id: string | number; type: 'credit' | 'debit'; total: number }[];
    for (const r of rows) {
      const key = String(r.customer_id);
      const current = loyaltyByCustomerId.get(key) || { credits: 0, debits: 0 };
      if (r.type === 'credit') current.credits = Number(r.total) || 0;
      if (r.type === 'debit') current.debits = Number(r.total) || 0;
      loyaltyByCustomerId.set(key, current);
    }
  }

  return parsedOrders.map((order) => {
    const itemList = itemsByOrder.get(order.id) || [];
    const tableRow = order.table_id ? tablesById.get(order.table_id) : null;
    const table = tableRow ? { ...tableRow, name: tableRow.number } : null;
    const customer = order.customer_id ? customersById.get(order.customer_id) : null;
    const bills = billsByOrderId.get(order.id) || [];
    for (const billRow of bills) {
      if (billRow.customer_id) {
        const billLoyalty = loyaltyByBillId.get(billRow.id) || { earned: 0, redeemed: 0 };
        const customerLoyalty = loyaltyByCustomerId.get(String(billRow.customer_id));
        billRow.points_earned = billLoyalty.earned;
        billRow.points_redeemed = billLoyalty.redeemed;
        billRow.points_balance = loyaltyEnabled && customerLoyalty
          ? Math.max(0, customerLoyalty.credits - customerLoyalty.debits)
          : null;
      }
    }
    const bill = bills.find((row) => row.payment_status !== 'paid') || bills[0] || null;
    return {
      ...order,
      staff_name: order.user_id ? staffNameById.get(order.user_id) ?? null : null,
      paid_by_name: paidByNames(bills),
      paid_with: paidWith(bills, methodNameById),
      items: itemList,
      table,
      customer,
      bill,
      bills,
      whatsapp_receipt_status: whatsappReceiptStatusByOrderId.get(order.id) ?? null,
    };
  });
}

router.get('/:id', orderReadRateLimit, requirePermission('orders.read'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const order = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id));
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Hydrate relations using batchHydrateOrders.
    const [hydrated] = batchHydrateOrders(db, [order]);
    res.json({ order: hydrated });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

/** No floating tickets: 409 with code no_open_shift when a shift is required and none is open. */
function blockedWithoutShift(res: Response): boolean {
  try {
    requireOpenSessionForSale(getDatabase(), 'orders');
    return false;
  } catch (error: unknown) {
    const gateError = error as { statusCode?: number; message?: string; code?: string };
    res.status(gateError.statusCode || 409).json({ error: gateError.message, code: gateError.code });
    return true;
  }
}

router.post('/', orderWriteRateLimit, requirePermission('orders.create'), (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const { table_id, customer_id, type, guest_count, special_instructions, packaging_charge, delivery_charge, service_charge, items, online_platform, external_order_id, tab_name } = body;
    // Orders from an online platform come from the integration, not a staff till.
    if (!online_platform && blockedWithoutShift(res)) return;
    // Carries optional service charge without automatic calculation policy.
    const idempotencyKey = orderIdempotencyKey(req);
    const idempotencyUserId = String((req as any).user.userId);
    const requestHash = idempotencyKey
      ? createHash('sha256').update(JSON.stringify(body)).digest('hex')
      : null;
    // Always use authenticated user ID to ensure correct server visibility and attribution.
    const authenticatedUserId = (req as any).user.userId;

    if (!Array.isArray(items) || items.length === 0) {
      reportOrderCreateFailure(400, 0, 'order_insert');
      return res.status(400).json({ error: 'At least one item is required' });
    }
    if (items.length > MAX_ORDER_ITEMS) {
      return res.status(400).json({ error: `A maximum of ${MAX_ORDER_ITEMS} items is allowed per request` });
    }

    if (!type || !['dine_in', 'takeaway', 'delivery', 'online'].includes(type)) {
      return res.status(400).json({ error: 'Valid type is required (dine_in, takeaway, delivery, online)' });
    }
    if (guest_count !== undefined && guest_count !== null && (!Number.isSafeInteger(guest_count) || guest_count < 1 || guest_count > 99)) {
      return res.status(400).json({ error: 'guest_count must be a whole number between 1 and 99' });
    }

    let pkgCharge: number;
    let delCharge: number;
    let serviceCharge: number;
    try {
      pkgCharge = normalizeChargeAmount(packaging_charge, 'packaging');
      delCharge = normalizeChargeAmount(delivery_charge, 'delivery');
      serviceCharge = normalizeChargeAmount(service_charge, 'service_charge');
    } catch (error: unknown) {
      const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error && typeof error.statusCode === 'number'
        ? error.statusCode
        : 400;
      const message = error instanceof Error ? error.message : 'Invalid charge amount';
      return res.status(statusCode).json({ error: message });
    }

    if (online_platform !== undefined && online_platform !== null && typeof online_platform !== 'string') {
      return res.status(400).json({ error: 'online_platform must be a string' });
    }
    if (tab_name !== undefined && tab_name !== null && typeof tab_name !== 'string') {
      return res.status(400).json({ error: 'tab_name must be a string' });
    }
    if (external_order_id !== undefined && external_order_id !== null && typeof external_order_id !== 'string') {
      return res.status(400).json({ error: 'external_order_id must be a string' });
    }
    const onlinePlatform = typeof online_platform === 'string' ? online_platform.trim().slice(0, 100) : null;
    const externalOrderId = typeof external_order_id === 'string' ? external_order_id.trim().slice(0, 100) : null;
    const tabName = typeof tab_name === 'string' ? tab_name.trim().slice(0, 60) || null : null;

    const db = getDatabase();

    try {
      validateOrderNotes(db, special_instructions);
      for (const item of items) {
        validateItemNotes(db, item.special_instructions);
        item.addons = resolveItemAddons(db, item.product_id, item.addons);
      }
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
    const result = withTxn(() => {
      if (idempotencyKey) {
        // Preserve exact replay for pre-user-scoped records whose creator is
        // unavailable. New records never use the `legacy` compatibility owner.
        const prior = db.prepare(`
          SELECT request_hash, response_json
          FROM order_idempotency
          WHERE (user_id = ? OR user_id = 'legacy') AND idempotency_key = ?
          ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
          LIMIT 1
        `).get(idempotencyUserId, idempotencyKey, idempotencyUserId) as { request_hash: string; response_json: string } | undefined;
        if (prior) {
          if (prior.request_hash !== requestHash) {
            throw Object.assign(new Error('Idempotency-Key was already used for a different order request'), { statusCode: 409 });
          }
          try {
            const response = JSON.parse(prior.response_json);
            return { order: response.order, orderItems: response.order?.items || [], idempotentReplay: true };
          } catch {
            throw Object.assign(new Error('Stored order response is invalid'), { statusCode: 500 });
          }
        }
      }
      // BackStreet: one open order per table. A second order on a busy table (two devices at
      // once, or a table list that had not refreshed) used to open quietly and hide the first
      // bill. Checked inside the transaction so two devices can't both get through.
      if (table_id && type === 'dine_in') {
        const busy = db.prepare(`
          SELECT o.id, o.order_number, t.number AS table_number FROM orders o JOIN tables t ON t.id = o.table_id
          WHERE o.table_id = ? AND o.status NOT IN ('completed', 'cancelled') ORDER BY o.created_at LIMIT 1
        `).get(table_id) as { id: number; order_number: string; table_number: string } | undefined;
        if (busy) {
          throw Object.assign(new Error(`Table ${busy.table_number} already has an open order (#${String(busy.order_number).split('-').pop()}). Add the items to that order instead.`), {
            statusCode: 409, code: 'table_has_open_order', orderId: busy.id, orderNumber: busy.order_number, tableNumber: busy.table_number,
          });
        }
      }
      // Generate order number inside transaction to prevent race conditions
      const orderNumber = generateOrderNumber();

      // Get settings for tax calculation
      const settings: Record<string, string> = {};
      db.prepare('SELECT key, value FROM settings').all().forEach((row: any) => {
        settings[row.key] = row.value;
      });

      const tenantInfo = {
        country: settings.country || '',
        business_type: settings.business_type || 'restaurant',
        state_code: settings.state_code || '',
        currency: getTenantCurrency(),
        taxes_enabled: settings.taxes_enabled === 'true',
      };
      const chargeCategories = getConfiguredChargeTaxCategories(tenantInfo.country);
      const chargeContext = {
        packaging_charge: pkgCharge,
        delivery_charge: delCharge,
        service_charge: serviceCharge,
        packaging_tax_category_id: chargeCategories.packaging?.categoryId || null,
        delivery_tax_category_id: chargeCategories.delivery?.categoryId || null,
        service_charge_tax_category_id: chargeCategories.service_charge?.categoryId || null,
      };

      const reservedCustomerId = type === 'dine_in' && table_id
        ? (db.prepare("SELECT reservation_customer_id FROM tables WHERE id = ? AND status = 'reserved'").get(table_id) as { reservation_customer_id: string | null } | undefined)?.reservation_customer_id || null
        : null;
      const orderCustomerId = customer_id || reservedCustomerId || null;

      const orderResult = db.prepare(`
        INSERT INTO orders (order_number, table_id, customer_id, user_id, type, guest_count, special_instructions,
          packaging_charge, delivery_charge, packaging_tax_category_id, delivery_tax_category_id,
          service_charge, service_charge_tax_category_id, online_platform, external_order_id, tab_name, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(orderNumber, table_id || null, orderCustomerId, authenticatedUserId, type, guest_count || null,
        special_instructions || null, pkgCharge, delCharge,
        chargeContext.packaging_tax_category_id, chargeContext.delivery_tax_category_id,
        serviceCharge, chargeContext.service_charge_tax_category_id,
        onlinePlatform || null, externalOrderId || null, tabName, now(), now());

      const orderId = orderResult.lastInsertRowid;

      let subtotal = 0;
      let totalTax = 0;
      let exclusiveTax = 0;
      const allTaxBreakdowns: any[] = [];
      const allTaxSnapshots: (string | null)[] = [];
      const customer = orderCustomerId ? db.prepare('SELECT * FROM customers WHERE id = ?').get(orderCustomerId) as any : null;

      const insertItem = db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, product_sku, unit_price, quantity, inventory_deducted_quantity, inventory_product_id,
          subtotal, tax_amount, tax_breakdown, tax_snapshot, tax_type, discount_amount, total, variant_selection,
          modifier_selection, special_instructions, recipe_snapshot, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `);

      const specials = currentSpecialPrices(db);
      const specialItemsAdded: { name: string; price: number }[] = [];
      for (const item of items) {
        const product = getSellableProduct(db, item.product_id);

        // BackStreet: a Special item carries the name and price the cashier typed.
        const custom = specialItemOverride(product, item, () => hasPermission(authenticatedUserId, SPECIAL_ITEM_PERMISSION));
        if (custom) specialItemsAdded.push(custom);
        const special = custom ? undefined : specials.get(String(product.id));
        const unitPrice = custom ? custom.price : special ? special.price : parseFloat(product.price);
        const itemName = custom ? custom.name : special ? `${product.name} · ${special.eventName}` : product.name;
        const quantity = item.quantity;
        // Item discounts are applied via dedicated discount routes, not creation.
        const itemDiscount = 0;

        // Validate quantity and price
        validateProductQuantity(product, quantity);
        const deduction = resolveInventoryDeduction(product, quantity);
        if (unitPrice < 0 || !Number.isFinite(unitPrice)) {
          throw new Error(`Invalid price for ${product.name}: must be a non-negative number`);
        }

        let itemSubtotal = unitPrice * quantity;
        if (item.addons && Array.isArray(item.addons)) {
          for (const addon of item.addons) {
            if (!addon) continue;
            if (addon.quantity !== undefined) {
              if (typeof addon.quantity !== 'number' || !Number.isInteger(addon.quantity) || addon.quantity <= 0) {
                throw new Error(`Invalid add-on quantity for ${addon.name || 'addon'}: must be a positive integer`);
              }
            }
            const addonQty = addon.quantity || 1;
            itemSubtotal += (addon.price || 0) * addonQty * quantity;
          }
        }
        itemSubtotal = Math.max(0, itemSubtotal - itemDiscount);

        const taxResult = calculateItemTax(tenantInfo, product, itemSubtotal, customer);

        totalTax += taxResult.tax_amount;
        if (taxResult.tax_type !== 'inclusive') {
          exclusiveTax += taxResult.tax_amount;
        }
        if (taxResult.tax_breakdown) {
          allTaxBreakdowns.push(taxResult.tax_breakdown);
        }
        const itemTaxSnapshotJson = taxResult.tax_snapshot ? JSON.stringify(taxResult.tax_snapshot) : null;
        allTaxSnapshots.push(itemTaxSnapshotJson);

        const itemTotal = itemSubtotal + (taxResult.tax_type === 'inclusive' ? 0 : taxResult.tax_amount);
        subtotal += itemSubtotal;

        const itemCreatedAt = now();
        const recipeSnapshot = buildRecipeSnapshot(db, product.id, quantity);
        const insertItemResult = insertItem.run(
          orderId, product.id, itemName, product.sku, unitPrice, quantity,
          deduction ? deduction.deductedQuantity : 0, deduction ? deduction.productId : null,
          itemSubtotal, taxResult.tax_amount, JSON.stringify(taxResult.tax_breakdown), itemTaxSnapshotJson,
          taxResult.tax_type, itemDiscount, itemTotal,
          JSON.stringify(item.variant_selection || null),
          JSON.stringify(item.modifier_selection || null),
          item.special_instructions || null,
          recipeSnapshot ? JSON.stringify(recipeSnapshot) : null,
          itemCreatedAt, itemCreatedAt
        );
        insertOrderItemAddons(db, insertItemResult.lastInsertRowid, item.addons, itemCreatedAt);

        if (deduction) {
          adjustProductStock(db, {
            productId: deduction.productId,
            quantityDelta: -deduction.deductedQuantity,
            movementType: 'sale',
            referenceType: 'order_item',
            referenceId: String(insertItemResult.lastInsertRowid),
            actorUserId: authenticatedUserId,
            createdAt: itemCreatedAt,
          });
        }

        if (recipeSnapshot) {
          applyRecipeSnapshot(db, recipeSnapshot, {
            direction: 'deplete',
            actorUserId: authenticatedUserId,
            referenceId: String(insertItemResult.lastInsertRowid),
            createdAt: itemCreatedAt,
          });
        }
      }

      const chargeTaxes = calculateConfiguredChargeTaxes(tenantInfo, chargeContext, customer);
      const currency = getTenantCurrency();
      const decimals = getCurrencyFractionDigits(currency);
      const minorFactor = getCurrencyMinorUnitFactor(currency);
      const taxRollup = combineItemAndChargeTaxes({
        itemTaxAmount: totalTax,
        itemExclusiveTaxAmount: exclusiveTax,
        itemBreakdowns: allTaxBreakdowns,
        itemSnapshots: allTaxSnapshots,
        itemTaxRatio: 1,
        chargeTaxes,
        minorFactor,
      });
      const preRoundTotal = subtotal + taxRollup.exclusiveTaxAmount
        + delCharge + pkgCharge + serviceCharge;
      const total = Number(preRoundTotal.toFixed(decimals));
      const roundOff = 0;

      db.prepare(`
        UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, total = ?,
          round_off = ?, updated_at = ? WHERE id = ?
      `).run(
        subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns),
        taxRollup.snapshotJson, total, roundOff, now(), orderId,
      );

      if (table_id && type === 'dine_in') {
        db.prepare("UPDATE tables SET status = 'occupied', updated_at = ? WHERE id = ?").run(now(), table_id);
      }

      if (specialItemsAdded.length) {
        recordOrderAudit(db, { orderId: String(orderId), actorUserId: authenticatedUserId, action: 'special_items_added', details: { special_items: specialItemsAdded } });
      }
      const order = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId)) as any;
      const orderItems = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId).map(parseItemJson) as any[]);
      const response = { order: Object.assign({}, order, { items: orderItems }) };
      if (idempotencyKey && requestHash) {
        db.prepare('INSERT INTO order_idempotency (user_id, idempotency_key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(idempotencyUserId, idempotencyKey, requestHash, JSON.stringify(response), now());
      }
      return { order, orderItems, idempotentReplay: false };
    });

    if (!result.idempotentReplay) {
      notifyKdsUpdate();
      cloudSync.recordOrderChanged(result.order.id, 'order.created');

      if (result.order.customer_id) {
        try {
          syncCustomerTagCounts(db, result.order.customer_id, items);
        } catch (err) {
          console.error('[Orders] Tag sync failed:', err);
        }
      }
    }

    res.status(result.idempotentReplay ? 200 : 201).json({ order: Object.assign({}, result.order, { items: result.orderItems }) });
  } catch (error: any) {
    console.error('[Orders] Create error:', error);
    console.error("[API] Internal error:", error);
    const statusCode = error.statusCode || 500;
    reportOrderCreateFailure(
      statusCode,
      Array.isArray(req.body?.items) ? req.body.items.length : 0,
      error.message === 'Insufficient stock' ? 'inventory_validation' : 'order_insert',
    );
    res.status(statusCode).json({
      error: error.statusCode ? error.message : "Internal server error",
      ...(error.code === 'table_has_open_order' ? { code: error.code, order_id: error.orderId, order_number: error.orderNumber, table_number: error.tableNumber } : {}),
    });
  }
});

router.post('/:id/items', orderWriteRateLimit, requirePermission('orders.create'), (req: Request, res: Response) => {
  if (blockedWithoutShift(res)) return;
  try {
    const db = getDatabase();
    const body = req.body || {};
    const { items, special_instructions } = body;
    const idempotencyKey = orderIdempotencyKey(req);
    const idempotencyUserId = String((req as any).user.userId);
    const requestHash = idempotencyKey
      ? createHash('sha256').update(JSON.stringify({ order_id: req.params.id, items, special_instructions })).digest('hex')
      : null;

    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Return stored idempotent replay if already processed.
    if (idempotencyKey && requestHash) {
      const replayResponse = getStoredOrderReplay(db, idempotencyUserId, idempotencyKey, requestHash);
      if (replayResponse) return res.json(replayResponse);
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }
    if (items.length > MAX_ORDER_ITEMS) {
      return res.status(400).json({ error: `A maximum of ${MAX_ORDER_ITEMS} items is allowed per request` });
    }

    // Get settings
    const settings: Record<string, string> = {};
    db.prepare('SELECT key, value FROM settings').all().forEach((row: any) => {
      settings[row.key] = row.value;
    });

    const tenantInfo = {
      country: settings.country || '',
      business_type: settings.business_type || 'restaurant',
      state_code: settings.state_code || '',
      currency: getTenantCurrency(),
      taxes_enabled: settings.taxes_enabled === 'true',
    };

    const result = withTxn(() => {
      // Re-fetch and re-validate order state inside transaction to prevent concurrency races.
      const currentOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
      if (!currentOrder) {
        throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      }

      // Re-check idempotency under transaction lock.
      if (idempotencyKey && requestHash) {
        const replayResponse = getStoredOrderReplay(db, idempotencyUserId, idempotencyKey, requestHash);
        if (replayResponse) return { replayResponse };
      }

      if (db.prepare('SELECT 1 FROM bills WHERE order_id = ? AND split_group_id IS NOT NULL LIMIT 1').get(req.params.id)) {
        throw Object.assign(new Error('Items cannot be changed after a check has been split'), { statusCode: 409 });
      }
      if (['completed', 'cancelled'].includes(currentOrder.status)) {
        throw Object.assign(new Error('Cannot add items to a completed or cancelled order'), { statusCode: 400 });
      }
      const refundedBill = db.prepare(
        `SELECT 1 FROM bills WHERE order_id = ? AND payment_status IN ('refunded', 'partially_refunded') LIMIT 1`,
      ).get(req.params.id);
      if (refundedBill) {
        throw Object.assign(new Error('Cannot add items to a refunded order'), { statusCode: 409 });
      }

      try {
        for (const item of items) {
          validateItemNotes(db, item.special_instructions);
          item.addons = resolveItemAddons(db, item.product_id, item.addons);
        }
        if (special_instructions !== undefined) {
          validateOrderNotes(db, special_instructions);
        }
      } catch (err: unknown) {
        throw Object.assign(new Error(err instanceof Error ? err.message : 'Invalid order item'), { statusCode: 400 });
      }

      const customer = currentOrder.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(currentOrder.customer_id) as any : null;

      const insertItem = db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, product_sku, unit_price, quantity, inventory_deducted_quantity, inventory_product_id,
          subtotal, tax_amount, tax_breakdown, tax_snapshot, tax_type, discount_amount, total, variant_selection,
          modifier_selection, special_instructions, recipe_snapshot, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `);

      const insertedItemIds: (number | bigint)[] = [];
      const specials = currentSpecialPrices(db);
      const specialItemsAdded: { name: string; price: number }[] = [];
      for (const item of items) {
        const product = getSellableProduct(db, item.product_id);
        // BackStreet: a Special item carries the name and price the cashier typed.
        const custom = specialItemOverride(product, item, () => hasPermission(idempotencyUserId, SPECIAL_ITEM_PERMISSION));
        if (custom) specialItemsAdded.push(custom);
        const special = custom ? undefined : specials.get(String(product.id));
        const unitPrice = custom ? custom.price : special ? special.price : parseFloat(product.price);
        const itemName = custom ? custom.name : special ? `${product.name} · ${special.eventName}` : product.name;
        const quantity = item.quantity;
        // Item discounts are applied via dedicated discount routes, not creation.
        const itemDiscount = 0;

        // Validate quantity and price
        validateProductQuantity(product, quantity);
        const deduction = resolveInventoryDeduction(product, quantity);
        if (unitPrice < 0 || !Number.isFinite(unitPrice)) {
          throw new Error(`Invalid price for ${product.name}: must be a non-negative number`);
        }

        let itemSubtotal = unitPrice * quantity;
        if (item.addons && Array.isArray(item.addons)) {
          for (const addon of item.addons) {
            if (!addon) continue;
            if (addon.quantity !== undefined) {
              if (typeof addon.quantity !== 'number' || !Number.isInteger(addon.quantity) || addon.quantity <= 0) {
                throw new Error(`Invalid add-on quantity for ${addon.name || 'addon'}: must be a positive integer`);
              }
            }
            const addonQty = addon.quantity || 1;
            itemSubtotal += (addon.price || 0) * addonQty * quantity;
          }
        }
        itemSubtotal = Math.max(0, itemSubtotal - itemDiscount);

        const taxResult = calculateItemTax(tenantInfo, product, itemSubtotal, customer);
        const itemTotal = itemSubtotal + (taxResult.tax_type === 'inclusive' ? 0 : taxResult.tax_amount);
        const itemTaxSnapshotJson = taxResult.tax_snapshot ? JSON.stringify(taxResult.tax_snapshot) : null;

        const itemCreatedAt = now();
        const recipeSnapshot = buildRecipeSnapshot(db, product.id, quantity);
        const insertItemResult = insertItem.run(
          req.params.id, product.id, itemName, product.sku, unitPrice, quantity,
          deduction ? deduction.deductedQuantity : 0, deduction ? deduction.productId : null,
          itemSubtotal, taxResult.tax_amount, JSON.stringify(taxResult.tax_breakdown), itemTaxSnapshotJson,
          taxResult.tax_type, itemDiscount, itemTotal,
          JSON.stringify(item.variant_selection || null),
          JSON.stringify(item.modifier_selection || null),
          item.special_instructions || null,
          recipeSnapshot ? JSON.stringify(recipeSnapshot) : null,
          itemCreatedAt, itemCreatedAt
        );
        insertOrderItemAddons(db, insertItemResult.lastInsertRowid, item.addons, itemCreatedAt);
        insertedItemIds.push(insertItemResult.lastInsertRowid);

        if (deduction) {
          adjustProductStock(db, {
            productId: deduction.productId,
            quantityDelta: -deduction.deductedQuantity,
            movementType: 'sale',
            referenceType: 'order_item',
            referenceId: String(insertItemResult.lastInsertRowid),
            actorUserId: idempotencyUserId,
            createdAt: itemCreatedAt,
          });
        }

        if (recipeSnapshot) {
          applyRecipeSnapshot(db, recipeSnapshot, {
            direction: 'deplete',
            actorUserId: idempotencyUserId,
            referenceId: String(insertItemResult.lastInsertRowid),
            createdAt: itemCreatedAt,
          });
        }
      }

      // BUG #3 FIX: Filter out terminal items from total recalculation.
      const totals = calculateOrderTotals(db, req.params.id as string);
      const { subtotal } = totals;

      // BUG #12 FIX: Preserve order-level discount (scale percentage proportionally)
      const currency = getTenantCurrency();
      const decimals = getCurrencyFractionDigits(currency);
      const existingDiscountAmount = currentOrder.discount_amount || 0;
      let newDiscountAmount = existingDiscountAmount;
      if (existingDiscountAmount > 0 && currentOrder.subtotal > 0) {
        if (currentOrder.discount_type === 'percentage') {
          const pct = currentOrder.discount_value || 0;
          newDiscountAmount = Number((subtotal * pct / 100).toFixed(decimals));
        }
        // amount type: keep same value
      }

      const { taxRollup, total, roundOff } = recomputeOrderTotals({
        tenantInfo,
        chargeContext: currentOrder,
        customer,
        totals,
        discountAmount: newDiscountAmount,
        taxScaling: 'when-discounted',
      });

      // Update order totals and optionally update order-level notes
      if (special_instructions !== undefined) {
        db.prepare(`
          UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?, special_instructions = ?, updated_at = ? WHERE id = ?
        `).run(subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, total, roundOff, special_instructions || null, now(), req.params.id);
      } else {
        db.prepare(`
          UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?, updated_at = ? WHERE id = ?
        `).run(subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, total, roundOff, now(), req.params.id);
      }

      // BUG #4 FIX: Sync bill if it exists (add-items didn't update the bill)
      const existingBill = db.prepare("SELECT * FROM bills WHERE order_id = ? AND payment_status != 'paid'").get(req.params.id) as any;
      if (existingBill) {
        const pack = getActiveCountryPack(tenantInfo.country);
        const { total: billTotal, adjustment: billRoundOff } = applyPayableRounding(total, pack, currency);
        const newBillBalance = Math.max(0, billTotal - (existingBill.paid_amount || 0));
        db.prepare(`UPDATE bills SET subtotal = ?, total = ?, balance = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, service_charge = ?, round_off = ?, updated_at = ? WHERE id = ?`)
          .run(subtotal, billTotal, newBillBalance, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, currentOrder.service_charge || 0, billRoundOff, now(), existingBill.id);
      }

      recordOrderAudit(db, { orderId: req.params.id as string, actorUserId: idempotencyUserId, action: 'items_added', details: { item_ids: insertedItemIds, ...(specialItemsAdded.length ? { special_items: specialItemsAdded } : {}) } });

      const updatedOrder = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id)) as any;
      const updatedItems = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(req.params.id).map(parseItemJson) as any[]);
      const response = { order: Object.assign({}, updatedOrder, { items: updatedItems }) };
      if (idempotencyKey && requestHash) {
        db.prepare('INSERT INTO order_idempotency (user_id, idempotency_key, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(idempotencyUserId, idempotencyKey, requestHash, JSON.stringify(response), now());
      }
      return { updatedOrder, updatedItems, replayResponse: null };
    });

    if (result.replayResponse) return res.json(result.replayResponse);
    cloudSync.recordOrderChanged(req.params.id as string, 'order.updated');
    notifyKdsUpdate();

    res.json({ order: Object.assign({}, result.updatedOrder, { items: result.updatedItems }) });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.patch('/:id/status', orderWriteRateLimit, requirePermission('orders.status.update'), (req: Request, res: Response) => {
  try {
    const { status, reason, override_pin, free_table } = req.body;

    if (!status) {
      return res.status(400).json({ error: 'Status is required' });
    }

    const validStatuses = ['preparing', 'ready', 'served', 'completed', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Use: ${validStatuses.join(', ')}` });
    }

    // reason is optional for cancellation

    const db = getDatabase();
    // Validate order existence before beginning authoritative transaction.
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const nowStr = now();

    const { updatedOrder, orderItems, table, changed } = withTxn(() => {
      const currentOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
      if (!currentOrder) {
        throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      }

      const authUser = (req as any).user;
      if (!authUser?.userId || !hasPermission(authUser.userId, 'orders.status.update')) {
        throw Object.assign(new Error('Insufficient permissions'), { statusCode: 403 });
      }

      if (currentOrder.status === status) {
        // Idempotent same-state request for order
        const items = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(req.params.id).map(parseItemJson) as any[]);
        const tableRow = currentOrder.table_id ? db.prepare('SELECT * FROM tables WHERE id = ?').get(currentOrder.table_id) as any : null;
        const tableObj = tableRow ? { ...tableRow, name: tableRow.number } : null;
        return { updatedOrder: parseRowJson(currentOrder), orderItems: items, table: tableObj, changed: false };
      }

      const VALID_TRANSITIONS: Record<string, string[]> = {
        pending: ['preparing', 'ready', 'served', 'completed', 'cancelled'],
        preparing: ['ready', 'served', 'completed', 'cancelled'],
        ready: ['served', 'completed', 'cancelled'],
        served: ['completed', 'cancelled'],
        completed: ['cancelled'],
        cancelled: [],
      };

      const allowedTargets = VALID_TRANSITIONS[currentOrder.status] || [];
      if (!allowedTargets.includes(status)) {
        throw Object.assign(new Error(`Cannot transition order status from '${currentOrder.status}' to '${status}'`), { statusCode: 400 });
      }

      // Cancellation authorization is based on the same transaction-local
      // order and item snapshot that will be mutated below.
      const hasItemsInProgress = db.prepare(`
        SELECT 1 FROM order_items
        WHERE order_id = ? AND status IN ('preparing', 'ready', 'served', 'completed')
        LIMIT 1
      `).get(req.params.id) !== undefined;
      const statusOrder = ['pending', 'preparing', 'ready', 'served', 'completed'];
      const currentStatusIndex = statusOrder.indexOf(currentOrder.status);
      const billRows = db.prepare('SELECT payment_status, paid_amount, balance FROM bills WHERE order_id = ?').all(req.params.id) as any[];
      if (currentOrder.status === 'completed' && status === 'cancelled') {
        const fullyReversed = billRows.every((bill) => (
          bill.payment_status === 'refunded'
          || (bill.payment_status === 'unpaid' && Number(bill.paid_amount || 0) === 0)
        ));
        if (!fullyReversed) {
          throw Object.assign(new Error('Refund or reverse the payment before voiding a completed order'), { statusCode: 409 });
        }
      }
      const hasCollectedFunds = billRows.some((bill) => Number(bill.paid_amount || 0) > 0 && bill.payment_status !== 'refunded');
      const settledStatuses = ['paid', 'refunded', 'partially_refunded'];
      // BackStreet: a $0 bill that was never settled also needs a manager PIN to complete,
      // so nobody can zero a bill and close it without the Free button or Close shift.
      const hasActiveItems = db.prepare(
        "SELECT 1 FROM order_items WHERE order_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded') LIMIT 1",
      ).get(req.params.id) !== undefined;
      const hasUnsettledBalance = billRows.length === 0
        ? Number(currentOrder.total || 0) > 0 || hasActiveItems
        : billRows.some((bill) => !settledStatuses.includes(bill.payment_status)
          && (Number(bill.balance || 0) > 0 || (hasActiveItems && Number(bill.paid_amount || 0) <= 0)));
      const cancelInProgress = (currentStatusIndex > 0 || hasItemsInProgress) && status === 'cancelled';
      const cancelWithFunds = status === 'cancelled' && hasCollectedFunds;
      const completeUnsettled = status === 'completed' && hasUnsettledBalance;
      // BackStreet: "Void ticket" on the ticket screen takes a whole unpaid ticket off with a
      // set reason and always a manager PIN. Anything already paid needs a refund instead.
      const voidTicket = req.body?.void_ticket === true;
      if (voidTicket) {
        if (status !== 'cancelled') {
          throw Object.assign(new Error('Void ticket can only cancel the order'), { statusCode: 400 });
        }
        if (!VOID_TICKET_REASONS.includes(String(reason))) {
          throw Object.assign(new Error('Choose a reason for voiding the ticket'), { statusCode: 400 });
        }
        const anyPaid = hasCollectedFunds || billRows.some((bill) => ['paid', 'partially_refunded', 'refunded'].includes(bill.payment_status));
        if (anyPaid) {
          throw Object.assign(new Error('Part of this bill is already paid. Use a refund instead.'), { statusCode: 409 });
        }
      }
      const requiresOverride = voidTicket || cancelInProgress || cancelWithFunds || completeUnsettled;

      let approvedByUserId: string | undefined;
      if (requiresOverride) {
        if (!override_pin) {
          const message = completeUnsettled
            ? 'Manager PIN required to complete an unpaid order'
            : voidTicket
            ? 'Manager PIN required to void a ticket'
            : cancelWithFunds && !cancelInProgress
              ? 'Manager PIN required to cancel an order with collected payment'
              : 'Manager PIN required to cancel order in progress';
          throw Object.assign(new Error(message), { statusCode: 400 });
        }

        const clientIp = pinClientKey(req);
        // Rate-limit override attempts per client.
        const rateLimitKey = `pin:${clientIp}:${status === 'completed' ? 'order-complete' : 'order-cancel'}`;
        if (!checkPinRateLimit(rateLimitKey)) {
          throw Object.assign(new Error('Too many PIN attempts. Try again in 15 minutes.'), { statusCode: 429 });
        }

        const user = (db.prepare('SELECT * FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL').all() as any[])
          .find((candidate) => hasRole(candidate.role, ROLE_ACCESS.ownerManager) && hasPermission(candidate.id, status === 'completed' ? 'orders.status.update' : 'orders.item.cancel') && verifyPin(candidate.pin_hash, override_pin));

        if (!user) {
          throw Object.assign(new Error('Invalid manager PIN'), { statusCode: 403 });
        }
        approvedByUserId = user.id;
      }

      switch (status) {
        case 'preparing':
          db.prepare('UPDATE orders SET status = ?, cooking_started_at = ?, updated_at = ? WHERE id = ?')
            .run(status, nowStr, nowStr, req.params.id);
          break;

        case 'ready':
          db.prepare('UPDATE orders SET status = ?, ready_at = ?, updated_at = ? WHERE id = ?')
            .run(status, nowStr, nowStr, req.params.id);
          break;

        case 'served':
          db.prepare('UPDATE orders SET status = ?, served_at = ?, updated_at = ? WHERE id = ?')
            .run(status, nowStr, nowStr, req.params.id);
          break;

        case 'completed':
          db.prepare('UPDATE orders SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?')
            .run(status, nowStr, nowStr, req.params.id);
          db.prepare(`
            UPDATE order_items SET status = 'served', updated_at = ?
            WHERE order_id = ? AND status IN ('pending', 'preparing', 'ready')
          `).run(nowStr, req.params.id);
          if (currentOrder.table_id) {
            db.prepare("UPDATE tables SET status = 'available', updated_at = ? WHERE id = ?")
              .run(nowStr, currentOrder.table_id);
          }
          break;

        case 'cancelled': {
          // Select only items eligible for restocking (exclude already cancelled, voided, or accounting adjustments)
          const eligibleItems = db.prepare(`
            SELECT * FROM order_items
            WHERE order_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded')
          `).all(req.params.id) as any[];

          for (const item of eligibleItems) {
            const restoreProductId = item.inventory_product_id || item.product_id;
            const product = db.prepare('SELECT * FROM products WHERE id = ?').get(restoreProductId) as any;
            if (product && item.inventory_deducted_quantity > 0) {
              adjustProductStock(db, {
                productId: product.id,
                quantityDelta: item.inventory_deducted_quantity,
                movementType: 'cancel_restore',
                referenceType: 'order_item',
                referenceId: `${item.id}:${item.updated_at}`,
                reason: reason || 'Order cancelled',
                actorUserId: authUser.userId,
              });
            }
            const recipeSnapshot = parseRecipeSnapshot(item.recipe_snapshot);
            if (recipeSnapshot) {
              applyRecipeSnapshot(db, recipeSnapshot, {
                direction: 'restore',
                actorUserId: authUser.userId,
                referenceId: `${item.id}:${item.updated_at}`,
              });
            }
          }

          db.prepare(`
            UPDATE order_items SET status = 'cancelled', updated_at = ?
            WHERE order_id = ? AND status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded')
          `).run(nowStr, req.params.id);

          db.prepare('UPDATE orders SET status = ?, cancelled_at = ?, cancellation_reason = ?, updated_at = ? WHERE id = ?')
            .run(status, nowStr, reason, nowStr, req.params.id);
          // Only free table if explicitly requested (default: true for backward compatibility)
          if (currentOrder.table_id && free_table !== false) {
            db.prepare("UPDATE tables SET status = 'available', updated_at = ? WHERE id = ?")
              .run(nowStr, currentOrder.table_id);
          }
          break;
        }
      }

      recordOrderAudit(db, {
        orderId: req.params.id as string,
        actorUserId: authUser.userId,
        action: 'status_changed',
        details: { from: currentOrder.status, to: status, ...(approvedByUserId && { approved_by: approvedByUserId }), ...(cancelWithFunds && { collected_funds: true }), ...(completeUnsettled && { unsettled_payment: true }), ...(voidTicket && { void_ticket: true, reason }) },
      });

      const updatedOrder = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id)) as any;
      const orderItems = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(req.params.id).map(parseItemJson) as any[]);
      const tableRow2 = updatedOrder.table_id ? db.prepare('SELECT * FROM tables WHERE id = ?').get(updatedOrder.table_id) as any : null;
      const table = tableRow2 ? { ...tableRow2, name: tableRow2.number } : null;
      return { updatedOrder, orderItems, table, changed: true };
    });

    if (changed) {
      cloudSync.recordOrderChanged(req.params.id as string, `order.${status}`);
      notifyKdsUpdate();
    }

    res.json({ order: Object.assign({}, updatedOrder, { items: orderItems, table }) });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.patch('/:id/customer', orderWriteRateLimit, requirePermission('orders.customer.update'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const { customer_id } = req.body;

    // Validate customer exists if providing one
    if (customer_id) {
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customer_id);
      if (!customer) {
        return res.status(404).json({ error: 'Customer not found' });
      }
    }

    const nowStr = now();
    const updatedOrder = withTxn(() => {
      db.prepare('UPDATE orders SET customer_id = ?, updated_at = ? WHERE id = ?')
        .run(customer_id || null, nowStr, req.params.id);

      // Keep every unpaid guest check attached to the same customer.
      db.prepare("UPDATE bills SET customer_id = ?, updated_at = ? WHERE order_id = ? AND payment_status != 'paid'")
        .run(customer_id || null, nowStr, req.params.id);

      return parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id)) as any;
    });

    const customer = updatedOrder.customer_id
      ? db.prepare('SELECT * FROM customers WHERE id = ?').get(updatedOrder.customer_id)
      : null;

    cloudSync.recordOrderChanged(req.params.id as string, 'order.updated');
    notifyOrderUpdated();

    res.json({ order: { ...updatedOrder, customer } });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch('/:id/convert-to-takeaway', orderWriteRateLimit, requirePermission('orders.create'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const nowStr = now();

    withTxn(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
      if (!order) {
        throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      }
      if (order.type !== 'dine_in') {
        throw Object.assign(new Error('Only dine-in orders can be converted to takeaway'), { statusCode: 400 });
      }
      if (['completed', 'cancelled'].includes(order.status)) {
        throw Object.assign(new Error('Cannot convert a completed or cancelled order'), { statusCode: 400 });
      }
      if (db.prepare('SELECT 1 FROM bills WHERE order_id = ? AND split_group_id IS NOT NULL LIMIT 1').get(req.params.id)) {
        throw Object.assign(new Error('A split dine-in check cannot be converted to takeaway'), { statusCode: 409 });
      }

      db.prepare("UPDATE orders SET type = 'takeaway', table_id = NULL, updated_at = ? WHERE id = ?")
        .run(nowStr, req.params.id);

      if (order.table_id) {
        db.prepare("UPDATE tables SET status = 'available', updated_at = ? WHERE id = ?")
          .run(nowStr, order.table_id);
      }
      return order.table_id;
    });

    const updatedOrder = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id)) as any;
    const orderItems = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(req.params.id).map(parseItemJson) as any[]);

    cloudSync.recordOrderChanged(req.params.id as string, 'order.type_changed');
    notifyKdsUpdate();

    res.json({ order: Object.assign({}, updatedOrder, { items: orderItems, table: null }) });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

router.patch('/:id/discount', orderWriteRateLimit, requirePermission('orders.discount.apply'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    if (db.prepare('SELECT 1 FROM bills WHERE order_id = ? AND split_group_id IS NOT NULL LIMIT 1').get(req.params.id)) {
      return res.status(409).json({ error: 'Discounts cannot be changed after a check has been split' });
    }
    // One discount per bill: a coupon must be removed first.
    if (Number(req.body?.discount_value) > 0 && orderHasCoupon(db, req.params.id as string)) {
      return res.status(409).json({ error: 'This bill already has a coupon. Remove the coupon first.' });
    }

    // Cannot apply discount to completed or cancelled orders
    if (['completed', 'cancelled'].includes(order.status)) {
      return res.status(400).json({ error: 'Cannot apply discount to a completed or cancelled order' });
    }

    const { discount_type, discount_value, discount_reason } = req.body || {};

    // Validate discount_type
    if (discount_value !== 0 && (!discount_type || !['percentage', 'amount'].includes(discount_type))) {
      return res.status(400).json({ error: 'discount_type must be "percentage" or "amount"' });
    }

    // Validate discount_value is a non-negative finite number
    if (discount_value === undefined || discount_value === null || typeof discount_value !== 'number' || discount_value < 0 || !Number.isFinite(discount_value)) {
      return res.status(400).json({ error: 'discount_value must be a non-negative number' });
    }

    // Check if approval is required
    let approvedByUserId: string | undefined;
    if (discount_value > 0) {
      const requiresApproval = getSettingValue('discount_requires_approval') === 'true';
      if (requiresApproval) {
        const { override_pin } = req.body || {};
        if (!override_pin) {
          return res.status(403).json({ error: 'Manager PIN required for discounts', requiresApproval: true });
        }
        const clientIp = pinClientKey(req);
        const rateLimitKey = `pin:${clientIp}:discount`;
        if (!checkPinRateLimit(rateLimitKey)) {
          return res.status(429).json({ error: 'Too many PIN attempts. Try again in 15 minutes.' });
        }
        const user = findDiscountApprover(db, override_pin);
        if (!user) {
          return res.status(403).json({ error: 'Invalid manager PIN' });
        }
        clearPinAttempts(rateLimitKey);
        approvedByUserId = user.id;
      }
    }

    // Check discount mode
    if (discount_value > 0) {
      const discountMode = getSettingValue('discount_mode') || 'percentage';
      if (discountMode === 'none') {
        return res.status(400).json({ error: 'Discounts are disabled' });
      }
      if (discountMode === 'flat' && discount_type === 'percentage') {
        return res.status(400).json({ error: 'Percentage discounts are disabled' });
      }
      if (discountMode === 'percentage' && discount_type === 'amount') {
        return res.status(400).json({ error: 'Flat amount discounts are disabled' });
      }
    }

    // Check against limits from settings (0 = no limit)
    if (discount_value > 0) {
      if (discount_type === 'percentage') {
        const maxPercentage = parseFloat(getSettingValue('discount_max_percentage') || '25');
        if (maxPercentage > 0 && discount_value > maxPercentage) {
          return res.status(400).json({ error: `discount_value exceeds maximum percentage of ${maxPercentage}` });
        }
      } else if (discount_type === 'amount') {
        const maxAmount = parseFloat(getSettingValue('discount_max_amount') || '0');
        if (maxAmount > 0 && discount_value > maxAmount) {
          return res.status(400).json({ error: `discount_value exceeds maximum amount of ${maxAmount}` });
        }
      }
    }
    const tenantInfo = {
      country: getSettingValue('country') || '',
      business_type: getSettingValue('business_type') || 'restaurant',
      state_code: getSettingValue('state_code') || '',
      currency: getTenantCurrency(),
      taxes_enabled: getSettingValue('taxes_enabled') === 'true',
    };
    // Wrap discount, tax recalculation, and bill sync in transaction.
    const result = withTxn(() => {
      // Re-fetch and re-validate under transaction lock to prevent races with concurrent edits.
      const currentOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
      if (!currentOrder) {
        throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      }
      if (['completed', 'cancelled'].includes(currentOrder.status)) {
        throw Object.assign(new Error('Cannot apply discount to a completed or cancelled order'), { statusCode: 400 });
      }
      const refundedBill = db.prepare(
        `SELECT 1 FROM bills WHERE order_id = ? AND payment_status IN ('refunded', 'partially_refunded') LIMIT 1`,
      ).get(req.params.id);
      if (refundedBill) {
        throw Object.assign(new Error('Cannot apply discount to a refunded bill'), { statusCode: 409 });
      }

      const customer = currentOrder.customer_id
        ? db.prepare('SELECT * FROM customers WHERE id = ?').get(currentOrder.customer_id) as any
        : null;
      const currency = getTenantCurrency();
      const decimals = getCurrencyFractionDigits(currency);

      // Calculate discount amount
      let discountAmount = 0;
      if (discount_value > 0) {
        if (discount_type === 'percentage') {
          discountAmount = (currentOrder.subtotal * discount_value) / 100;
        } else {
          discountAmount = Math.min(discount_value, currentOrder.subtotal);
        }
        discountAmount = Number(discountAmount.toFixed(decimals));
      }

      // Recalculate tax from item-level data to avoid compounding on repeated discount edits.
      // This site has always scaled tax against the STORED orders.subtotal rather
      // than a freshly summed one, and unlike every other site it does not rewrite
      // that column. The shared recomputation keeps that denominator; changing it
      // is a money-formula decision, not a refactor.
      const { taxRollup, total: newTotal, roundOff } = recomputeOrderTotals({
        tenantInfo,
        chargeContext: currentOrder,
        customer,
        totals: calculateOrderTotals(db, req.params.id as string),
        subtotalBasis: 'stored-order',
        storedSubtotal: currentOrder.subtotal,
        discountAmount,
        taxScaling: 'when-discounted',
      });

      db.prepare(`
        UPDATE orders SET discount_amount = ?, discount_type = ?, discount_value = ?,
          discount_reason = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, total = ?, round_off = ?, updated_at = ? WHERE id = ?
      `).run(
        discountAmount,
        discount_value > 0 ? discount_type : null,
        discount_value > 0 ? discount_value : null,
        discount_value > 0 ? (discount_reason || null) : null,
        taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newTotal, roundOff, now(), req.params.id
      );

      // Sync discount to bill if it exists and is unpaid
      const existingBill = db.prepare('SELECT * FROM bills WHERE order_id = ? AND payment_status != ?')
        .get(req.params.id, 'paid') as any;
      if (existingBill) {
        const pack = getActiveCountryPack(tenantInfo.country);
        const { total: billTotal, adjustment: billRoundOff } = applyPayableRounding(newTotal, pack, currency);
        const newBillBalance = Math.max(0, billTotal - (existingBill.paid_amount || 0));
        db.prepare(`
          UPDATE bills SET discount_amount = ?, discount_type = ?, discount_value = ?,
            discount_reason = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, total = ?, balance = ?, service_charge = ?, round_off = ?, updated_at = ?
          WHERE id = ?
        `).run(
          discountAmount,
          discount_value > 0 ? discount_type : null,
          discount_value > 0 ? discount_value : null,
          discount_value > 0 ? (discount_reason || null) : null,
          taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, billTotal, newBillBalance, currentOrder.service_charge || 0, billRoundOff, now(), existingBill.id
        );
      }

      recordOrderAudit(db, {
        orderId: req.params.id as string,
        actorUserId: (req as any).user.userId,
        action: 'order_discount_applied',
        details: { discount_type, discount_value, ...(approvedByUserId && { approved_by: approvedByUserId }) },
      });

      const updatedOrder = parseRowJson(db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id)) as any;
      return updatedOrder;
    });

    notifyOrderUpdated();
    res.json({ order: result });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

/** Applies an item-level discount amount, recomputes item tax, order totals and the unpaid bill. */
interface DiscountOrder { id: number | string; customer_id?: string | number | null; discount_amount?: number | null; subtotal: number; service_charge?: number | null }
interface DiscountItem { id: number | string; unit_price: number; quantity: number; product_id: string | null }

function applyItemDiscountAmount(
  db: ReturnType<typeof getDatabase>, order: DiscountOrder, item: DiscountItem, computeDiscount: (itemBaseTotal: number) => number,
  audit: { actorUserId: string; action: string; details: Record<string, unknown> }, afterItemUpdate?: () => void,
): unknown {
  // Calculate item discount amount (include addon prices)
  const addonRows = db.prepare('SELECT price, quantity FROM order_item_addons WHERE order_item_id = ?').all(item.id) as { price: number; quantity?: number }[];
  const addonTotal = addonRows.reduce((sum, addon) => sum + (addon.price || 0) * (addon.quantity || 1) * item.quantity, 0);
  const itemBaseTotal = item.unit_price * item.quantity + addonTotal;
  const currency = getTenantCurrency();
  const decimals = getCurrencyFractionDigits(currency);

  const discountAmount = Number(Math.min(computeDiscount(itemBaseTotal), itemBaseTotal).toFixed(decimals));

  // Recalculate item subtotal after discount
  const newSubtotal = Math.max(0, itemBaseTotal - discountAmount);

  // Recalculate tax on discounted subtotal
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(item.product_id) as any;
  const customer = order.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customer_id) as any : null;
  const settings = db.prepare("SELECT * FROM settings WHERE key IN ('country', 'business_type', 'state_code', 'taxes_enabled')").all() as { key: string; value: string }[];
  const settingsMap = Object.fromEntries(settings.map((row) => [row.key, row.value]));
  const tenantInfo = {
    country: settingsMap.country || '',
    business_type: settingsMap.business_type || 'restaurant',
    state_code: settingsMap.state_code || '',
    currency: getTenantCurrency(),
    taxes_enabled: settingsMap.taxes_enabled === 'true',
  };
  const taxResult = calculateItemTax(tenantInfo, product, newSubtotal, customer);
  const newTaxAmount = taxResult.tax_amount;
  const newTaxBreakdown = taxResult.tax_breakdown;
  const newTaxSnapshotJson = taxResult.tax_snapshot ? JSON.stringify(taxResult.tax_snapshot) : null;

  const newTotal = newSubtotal + (taxResult.tax_type === 'inclusive' ? 0 : newTaxAmount);

  const updatedItem = withTxn(() => {
    // Update item with recalculated tax
    db.prepare(`
      UPDATE order_items SET discount_amount = ?,
        subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, tax_type = ?,
        total = ?, updated_at = ? WHERE id = ?
    `).run(
      discountAmount, newSubtotal, newTaxAmount, JSON.stringify(newTaxBreakdown),
      newTaxSnapshotJson, taxResult.tax_type, newTotal, now(), item.id,
    );
    afterItemUpdate?.();

    // Update order totals excluding terminal items.
    const orderTotals = calculateOrderTotals(db, String(order.id));

    // Recalculate order-level discount proportionally on new subtotal
    const existingDiscountAmount = order.discount_amount || 0;
    let newOrderDiscount = existingDiscountAmount;
    if (existingDiscountAmount > 0 && order.subtotal > 0) {
      // Scale discount proportionally to new subtotal
      newOrderDiscount = Number((existingDiscountAmount * (orderTotals.subtotal / order.subtotal)).toFixed(decimals));
    }

    // Recalculate tax on discounted subtotal
    const { taxRollup, total: orderTotal, roundOff } = recomputeOrderTotals({
      tenantInfo,
      chargeContext: order,
      customer,
      totals: orderTotals,
      discountAmount: newOrderDiscount,
      taxScaling: 'when-discounted',
    });

    db.prepare(`
      UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?, updated_at = ? WHERE id = ?
    `).run(orderTotals.subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newOrderDiscount, orderTotal, roundOff, now(), order.id);

    // BUG #15 FIX: Sync item-level discount to bill
    const existingBill = db.prepare("SELECT * FROM bills WHERE order_id = ? AND payment_status != 'paid'").get(order.id) as any;
    if (existingBill) {
      const pack = getActiveCountryPack(tenantInfo.country);
      const { total: billTotal, adjustment: billRoundOff } = applyPayableRounding(orderTotal, pack, currency);
      const newBillBalance = Math.max(0, billTotal - (existingBill.paid_amount || 0));
      db.prepare(`UPDATE bills SET subtotal = ?, total = ?, balance = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, service_charge = ?, round_off = ?, updated_at = ? WHERE id = ?`)
        .run(orderTotals.subtotal, billTotal, newBillBalance, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newOrderDiscount, order.service_charge || 0, billRoundOff, now(), existingBill.id);
    }

    recordOrderAudit(db, { orderId: String(order.id), orderItemId: String(item.id), ...audit });

    return db.prepare('SELECT * FROM order_items WHERE id = ?').get(item.id) as Record<string, unknown>;
  });
  return updatedItem;
}

router.patch('/:id/items/:itemId/discount', orderWriteRateLimit, requirePermission('orders.discount.apply'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    if (db.prepare('SELECT 1 FROM bills WHERE order_id = ? AND split_group_id IS NOT NULL LIMIT 1').get(req.params.id)) {
      return res.status(409).json({ error: 'Discounts cannot be changed after a check has been split' });
    }

    const refundedBill = db.prepare(
      `SELECT 1 FROM bills WHERE order_id = ? AND payment_status IN ('refunded', 'partially_refunded') LIMIT 1`,
    ).get(req.params.id);
    if (refundedBill) {
      return res.status(409).json({ error: 'Cannot apply discount to a refunded bill' });
    }
    if (Number(req.body?.discount_value) > 0 && orderHasCoupon(db, req.params.id as string)) {
      return res.status(409).json({ error: 'This bill already has a coupon. Remove the coupon first.' });
    }
    // Cannot apply discount to completed or cancelled orders
    if (['completed', 'cancelled'].includes(order.status)) {
      return res.status(400).json({ error: 'Cannot apply discount to a completed or cancelled order' });
    }

    const item = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(req.params.itemId, req.params.id) as any;
    if (!item) {
      return res.status(404).json({ error: 'Item not found' });
    }
    if (['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(item.status)) {
      return res.status(400).json({ error: 'Cannot apply discount to a cancelled, voided, or refunded item' });
    }

    const { discount_type, discount_value } = req.body;

    // Validate discount_type
    if (!discount_type || !['percentage', 'amount'].includes(discount_type)) {
      return res.status(400).json({ error: 'discount_type must be "percentage" or "amount"' });
    }

    // Validate discount_value is a positive number
    if (discount_value === undefined || discount_value === null || typeof discount_value !== 'number' || discount_value <= 0) {
      return res.status(400).json({ error: 'discount_value must be a positive number' });
    }

    // Check if approval is required
    let approvedByUserId: string | undefined;
    const requiresApproval = getSettingValue('discount_requires_approval') === 'true';
    if (requiresApproval) {
      const { override_pin } = req.body;
      if (!override_pin) {
        return res.status(403).json({ error: 'Manager PIN required for discounts', requiresApproval: true });
      }
      const clientIp = pinClientKey(req);
      const rateLimitKey = `pin:${clientIp}:item-discount`;
      if (!checkPinRateLimit(rateLimitKey)) {
        return res.status(429).json({ error: 'Too many PIN attempts. Try again in 15 minutes.' });
      }
      const user = findDiscountApprover(db, override_pin);
      if (!user) {
        return res.status(403).json({ error: 'Invalid manager PIN' });
      }
      clearPinAttempts(rateLimitKey);
      approvedByUserId = user.id;
    }

    // Check discount mode
    const discountMode = getSettingValue('discount_mode') || 'percentage';
    if (discountMode === 'none') {
      return res.status(400).json({ error: 'Discounts are disabled' });
    }
    if (discountMode === 'flat' && discount_type === 'percentage') {
      return res.status(400).json({ error: 'Percentage discounts are disabled' });
    }
    if (discountMode === 'percentage' && discount_type === 'amount') {
      return res.status(400).json({ error: 'Flat amount discounts are disabled' });
    }

    // BUG #14 FIX: Check item-level discount against max settings (0 = no limit)
    if (discount_type === 'percentage') {
      const maxPercentage = parseFloat(getSettingValue('discount_max_percentage') || '25');
      if (maxPercentage > 0 && discount_value > maxPercentage) {
        return res.status(400).json({ error: `discount_value exceeds maximum percentage of ${maxPercentage}` });
      }
    } else if (discount_type === 'amount') {
      const maxAmount = parseFloat(getSettingValue('discount_max_amount') || '0');
      if (maxAmount > 0 && discount_value > maxAmount) {
        return res.status(400).json({ error: `discount_value exceeds maximum amount of ${maxAmount}` });
      }
    }

    const updatedItem = applyItemDiscountAmount(
      db, order, item,
      (itemBaseTotal) => (discount_type === 'percentage' ? (itemBaseTotal * discount_value) / 100 : discount_value),
      { actorUserId: (req as any).user.userId, action: 'item_discount_applied', details: { discount_type, discount_value, ...(typeof req.body?.discount_reason === 'string' && req.body.discount_reason.trim() && { reason: req.body.discount_reason.trim().slice(0, 200) }), ...(approvedByUserId && { approved_by: approvedByUserId }) } },
    );

    res.json({ item: updatedItem });
  } catch (error: any) {
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

// Cancel or void an order item (frontend calls this)
router.patch('/:orderId/items/:itemId/cancel', orderItemCancelRateLimit, (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.orderId);
    const itemId = String(req.params.itemId);
    const { override_pin, reason, note, approval_request_id } = req.body;

    // requireAuth (main/server.ts) already verified the token and attached
    // the user's current DB role to req.user — use that, not the JWT claim.
    const actorId = String((req as any).user?.userId || '');
    if (!actorId) return res.status(403).json({ error: 'Authentication required' });
    const strictRemoval = removalRequiresApproval();
    if (strictRemoval && !(typeof reason === 'string' && reason.trim())) {
      return res.status(400).json({ error: 'A reason is required to remove an item that was already sent' });
    }

    const db = getDatabase();
    // Look up pre-transaction rows for initial 404 validation.
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const item = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as any;
    if (!item) {
      return res.status(404).json({ error: 'Item not found in this order' });
    }

    // Wrap item cancel and total recalculation in transaction.
    const result = withTxn(() => {
      const currentOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
      const currentItem = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as any;
      if (!currentItem || !currentOrder) {
        throw Object.assign(new Error('Item or order not found'), { statusCode: 404 });
      }
      const actor = db.prepare('SELECT id FROM users WHERE id = ? AND is_active = 1').get(actorId) as { id: string } | undefined;
      if (!actor) {
        throw Object.assign(new Error('Authentication required'), { statusCode: 403 });
      }
      // Idempotent no-op for already-terminal items.
      if (['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(currentItem.status)) {
        const terminalPermission = currentItem.status === 'cancelled' ? 'orders.item.cancel' : 'orders.item.void';
        if (!hasPermission(actorId, terminalPermission)) {
          throw Object.assign(new Error('Only owner or manager can cancel this item'), { statusCode: 403 });
        }
        const items = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId).map(parseItemJson) as any[]);
        return {
          updatedOrder: currentOrder,
          items,
          orderCancelled: currentOrder.status === 'cancelled',
          eventType: null,
        };
      }

      if (db.prepare(`
        SELECT 1
        FROM bills
        WHERE order_id = ?
          AND NOT (COALESCE(payment_status, '') = 'paid' AND COALESCE(paid_amount, 0) = 0)
          AND (
            COALESCE(payment_status, 'unpaid') <> 'unpaid'
            OR COALESCE(paid_amount, 0) > 0
            OR (payment_details IS NOT NULL AND TRIM(payment_details) NOT IN ('', '[]', '{}', 'null'))
          )
        LIMIT 1
      `).get(orderId)) {
        throw Object.assign(new Error('Cannot cancel items on a paid or partially paid order'), { statusCode: 409 });
      }

      // Completed and cancelled orders are terminal.
      if (['completed', 'cancelled'].includes(currentOrder.status)) {
        throw Object.assign(new Error('Cannot cancel items on completed or cancelled orders'), { statusCode: 400 });
      }

      // Voiding items in preparation requires manager PIN and records a void adjustment line.
      // With strict removal, every sent item (served included) needs approval, whoever is signed in.
      const isItemVoid = ['preparing', 'ready'].includes(currentItem.status) || (strictRemoval && currentItem.status === 'served');
      let approvedByUserId: string | undefined;
      let approval: Approval | undefined;
      if (strictRemoval && req.body?.changing === true && withinChangeWindow(currentItem.created_at)) {
        approval = { approvedBy: actorId, channel: 'change_window' };
        approvedByUserId = actorId;
      } else if (strictRemoval) {
        approval = resolveApproval(db, req, {
          orderId: Number(orderId), itemId: Number(itemId), action: 'void',
          overridePin: override_pin, approvalRequestId: approval_request_id,
        });
        approvedByUserId = approval.approvedBy;
      } else if (!hasPermission(actorId, isItemVoid ? 'orders.item.void' : 'orders.item.cancel')) {
        throw Object.assign(new Error('Only owner or manager can cancel this item'), { statusCode: 403 });
      }
      if (isItemVoid && !strictRemoval) {
        if (!override_pin) {
          throw Object.assign(new Error('Manager PIN required to void an item already in progress'), { statusCode: 400 });
        }

        const clientIp = pinClientKey(req);
        // Rate-limit attempts per client rather than per item to prevent brute force attacks.
        const rateLimitKey = `pin:${clientIp}:item-void`;
        if (!checkPinRateLimit(rateLimitKey)) {
          throw Object.assign(new Error('Too many PIN attempts. Try again in 15 minutes.'), { statusCode: 429 });
        }

        const managerId = req.body.manager_id || req.body.user_id;
        let pinUser: any = null;
        if (managerId) {
          const candidate = db.prepare('SELECT * FROM users WHERE id = ? AND pin_hash IS NOT NULL AND is_active = 1').get(managerId) as any;
          if (candidate && hasRole(candidate.role, ROLE_ACCESS.ownerManager) && hasPermission(candidate.id, 'orders.item.void') && verifyPin(candidate.pin_hash, override_pin)) {
            pinUser = candidate;
          }
        }
        if (!pinUser) {
          const managers = db.prepare('SELECT * FROM users WHERE pin_hash IS NOT NULL AND is_active = 1').all() as any[];
          for (const u of managers) {
            if (hasRole(u.role, ROLE_ACCESS.ownerManager) && hasPermission(u.id, 'orders.item.void') && verifyPin(u.pin_hash, override_pin)) {
              pinUser = u;
              break;
            }
          }
        }
        if (!pinUser) {
          throw Object.assign(new Error('Invalid manager PIN'), { statusCode: 403 });
        }
        approvedByUserId = pinUser.id;
      }

      if (isItemVoid) {
        // Record mirrored negative line to adjust bill total while preserving original item line.
        db.prepare(`
          INSERT INTO order_items (
            order_id, product_id, product_name, product_sku, unit_price, quantity,
            subtotal, tax_amount, tax_breakdown, tax_snapshot, tax_type, discount_amount, total,
            variant_selection, modifier_selection, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'void_adjustment', ?, ?)
        `).run(
          orderId, currentItem.product_id, `Void: ${currentItem.product_name}`, currentItem.product_sku,
          -currentItem.unit_price, currentItem.quantity, -currentItem.subtotal, -(currentItem.tax_amount || 0),
          invertTaxBreakdown(currentItem.tax_breakdown), invertTaxSnapshot(currentItem.tax_snapshot), currentItem.tax_type,
          -(currentItem.discount_amount || 0), -currentItem.total,
          currentItem.variant_selection, currentItem.modifier_selection, now(), now(),
        );
        // Mark item voided without restoring deducted inventory.
        db.prepare("UPDATE order_items SET status = 'voided', voided_at = ?, updated_at = ? WHERE id = ?")
          .run(now(), now(), itemId);
      } else {
        // Cancel the item and restore the inventory quantity recorded when it was added.
        db.prepare("UPDATE order_items SET status = 'cancelled', updated_at = ? WHERE id = ?")
          .run(now(), itemId);

        const restoreProductId = currentItem.inventory_product_id || currentItem.product_id;
        const product = db.prepare('SELECT * FROM products WHERE id = ?').get(restoreProductId) as any;
        if (product && currentItem.inventory_deducted_quantity > 0) {
          adjustProductStock(db, {
            productId: product.id,
            quantityDelta: currentItem.inventory_deducted_quantity,
            movementType: 'cancel_restore',
            referenceType: 'order_item',
            referenceId: `${currentItem.id}:${currentItem.updated_at}`,
            reason: reason || 'Item cancelled',
            actorUserId: actorId,
          });
        }
        const recipeSnapshot = parseRecipeSnapshot(currentItem.recipe_snapshot);
        if (recipeSnapshot) {
          applyRecipeSnapshot(db, recipeSnapshot, {
            direction: 'restore',
            actorUserId: actorId,
            referenceId: `${currentItem.id}:${currentItem.updated_at}`,
          });
        }
      }

      // Recalculate order totals excluding terminal items.
      const orderTotals = calculateOrderTotals(db, orderId);
      const { activeItems, subtotal } = orderTotals;
      // BUG #13 FIX: Preserve order-level discount (scale percentage proportionally)
      const currency = getTenantCurrency();
      const decimals = getCurrencyFractionDigits(currency);
      const existingDiscountAmount = currentOrder.discount_amount || 0;
      let newDiscountAmount = existingDiscountAmount;
      if (existingDiscountAmount > 0 && currentOrder.subtotal > 0) {
        if (currentOrder.discount_type === 'percentage') {
          const pct = currentOrder.discount_value || 0;
          newDiscountAmount = Number((subtotal * pct / 100).toFixed(decimals));
        }
        // amount type: keep same value
      }

      const tenantInfo = {
        country: getSettingValue('country') || '',
        business_type: getSettingValue('business_type') || 'restaurant',
        state_code: getSettingValue('state_code') || '',
        currency: getTenantCurrency(),
        taxes_enabled: getSettingValue('taxes_enabled') === 'true',
      };
      const customer = currentOrder.customer_id
        ? db.prepare('SELECT * FROM customers WHERE id = ?').get(currentOrder.customer_id) as any
        : null;
      // BUG #5 FIX: Correct round-off formula; BUG #24 FIX: include delivery_charge (was missing, causing total mismatch with bill generation)
      const { taxRollup, total, roundOff } = recomputeOrderTotals({
        tenantInfo,
        chargeContext: currentOrder,
        customer,
        totals: orderTotals,
        discountAmount: newDiscountAmount,
        taxScaling: 'when-discounted',
      });

      // Cancelling the last active item marks the entire order cancelled and frees table.
      const orderCancelled = activeItems.length === 0 && currentOrder.status !== 'cancelled';

      if (orderCancelled) {
        db.prepare(`
          UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?,
            status = 'cancelled', cancelled_at = ?, cancellation_reason = ?, updated_at = ? WHERE id = ?
        `).run(subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, total, roundOff, now(), 'All items cancelled', now(), orderId);
        if (currentOrder.table_id) {
          db.prepare("UPDATE tables SET status = 'available', updated_at = ? WHERE id = ?")
            .run(now(), currentOrder.table_id);
        }
      } else {
        db.prepare(`
          UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?, updated_at = ? WHERE id = ?
        `).run(subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, total, roundOff, now(), orderId);
      }

      syncUnpaidBillsForOrder(db, orderId, {
        subtotal,
        taxAmount: taxRollup.taxAmount,
        taxBreakdown: JSON.stringify(taxRollup.breakdowns),
        taxSnapshot: taxRollup.snapshotJson,
        discountAmount: newDiscountAmount,
        deliveryCharge: order.delivery_charge || 0,
        packagingCharge: order.packaging_charge || 0,
        serviceCharge: order.service_charge || 0,
        total,
      }, tenantInfo.country);

      recordOrderAudit(db, {
        orderId,
        orderItemId: itemId,
        actorUserId: actorId,
        action: isItemVoid ? 'item_voided' : 'item_cancelled',
        details: {
          ...(approvedByUserId && { approved_by: approvedByUserId }),
          ...(approval && { approval_channel: approval.channel, ...(approval.requestId && { approval_request_id: approval.requestId }) }),
          ...(typeof reason === 'string' && reason.trim() && { reason: reason.trim().slice(0, 120) }),
          ...(typeof note === 'string' && note.trim() && { note: note.trim().slice(0, 200) }),
        },
      });

      const updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
      const items = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId).map(parseItemJson) as any[]);
      return {
        updatedOrder,
        items,
        orderCancelled,
        eventType: orderCancelled ? 'order.cancelled' : (isItemVoid ? 'order.item_voided' : 'order.item_cancelled'),
      };
    });

    if (result.eventType) {
      cloudSync.recordOrderChanged(orderId, result.eventType);
      notifyKdsUpdate();
    }
    res.json({ order: { ...result.updatedOrder, items: result.items } });
  } catch (error: any) {
    if (!error.statusCode) console.error('[Orders] Cancel item error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error", ...(error.approvalRequired && { approvalRequired: true }) });
  }
});

// Comp an item: it was made and is given free. Stock stays used; the bill line becomes $0.
router.patch('/:orderId/items/:itemId/comp', orderItemCancelRateLimit, (req: Request, res: Response) => {
  try {
    const orderId = Number(req.params.orderId);
    const itemId = Number(req.params.itemId);
    const actorId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
    if (!actorId) return res.status(403).json({ error: 'Authentication required' });
    const { reason, note, override_pin, approval_request_id } = req.body || {};
    if (!COMP_REASONS.includes(reason)) return res.status(400).json({ error: 'Choose a comp reason' });
    const db = getDatabase();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as (DiscountOrder & { status: string }) | undefined;
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (['completed', 'cancelled'].includes(order.status)) return res.status(400).json({ error: 'Cannot comp items on a completed or cancelled order' });
    if (db.prepare(`SELECT 1 FROM bills WHERE order_id = ? AND (split_group_id IS NOT NULL OR payment_status <> 'unpaid' OR COALESCE(paid_amount, 0) > 0) LIMIT 1`).get(orderId)) {
      return res.status(409).json({ error: 'Cannot comp items after payment has started or the check was split' });
    }
    const item = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as (DiscountItem & { status: string; comped_at: string | null }) | undefined;
    if (!item) return res.status(404).json({ error: 'Item not found in this order' });
    if (['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(item.status)) return res.status(400).json({ error: 'Item is already removed' });
    if (item.comped_at) return res.status(409).json({ error: 'Item is already comped' });

    const approval = withTxn(() => resolveApproval(db, req, {
      orderId, itemId, action: 'comp', reason, quantity: Number(item.quantity) || 1,
      overridePin: override_pin, approvalRequestId: approval_request_id,
    }));
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim().slice(0, 200) : null;
    const updatedItem = applyItemDiscountAmount(
      db, order, item, (itemBaseTotal) => itemBaseTotal,
      {
        actorUserId: actorId, action: 'item_comped',
        details: { reason, ...(cleanNote && { note: cleanNote }), approved_by: approval.approvedBy, approval_channel: approval.channel, ...(approval.requestId && { approval_request_id: approval.requestId }) },
      },
      () => db.prepare('UPDATE order_items SET comp_reason = ?, comped_at = ?, comped_by = ?, comp_approved_by = ? WHERE id = ?')
        .run(reason, now(), actorId, approval.approvedBy, itemId),
    );
    cloudSync.recordOrderChanged(String(orderId), 'order.item_comped');
    notifyKdsUpdate();
    res.json({ item: updatedItem });
  } catch (caught) {
    const error = caught as { statusCode?: number; message?: string; approvalRequired?: boolean };
    if (!error.statusCode) console.error('[Orders] Comp item error:', caught);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Internal server error', ...(error.approvalRequired && { approvalRequired: true }) });
  }
});

function currentSpecialPrices(db: ReturnType<typeof getDatabase>) {
  const priceOf = db.prepare('SELECT price FROM products WHERE id = ?');
  const { tenantTimezone } = require('./cash-closures') as typeof import('./cash-closures');
  return activeSpecialPrices(readSpecialPriceEvents(), new Date(), tenantTimezone(), (id) => {
    const row = priceOf.get(id) as { price: number } | undefined;
    return row ? Number(row.price) : null;
  });
}

const MOVE_LOCKED_ITEM_STATUSES = ['cancelled', 'voided', 'void_adjustment', 'refunded'];
type MoveOrderRow = {
  id: number; status: string; table_id: string | null; customer_id: string | null; subtotal: number;
  discount_amount: number | null; discount_type: string | null; discount_value: number | null;
  delivery_charge: number | null; packaging_charge: number | null; service_charge: number | null;
} & Record<string, unknown>;
type MoveTableRow = { id: string; number: string; status: string };
type MoveItemRow = { id: number; status: string };

function recalcOrderTotalsAfterItemMove(db: ReturnType<typeof getDatabase>, orderId: number, reason: string) {
  const current = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as MoveOrderRow;
  const orderTotals = calculateOrderTotals(db, orderId);
  const decimals = getCurrencyFractionDigits(getTenantCurrency());
  let discountAmount = Number(current.discount_amount || 0);
  if (discountAmount > 0 && current.discount_type === 'percentage') {
    discountAmount = Number((orderTotals.subtotal * Number(current.discount_value || 0) / 100).toFixed(decimals));
  }
  discountAmount = Math.min(discountAmount, orderTotals.subtotal);
  const tenantInfo = {
    country: getSettingValue('country') || '',
    business_type: getSettingValue('business_type') || 'restaurant',
    state_code: getSettingValue('state_code') || '',
    currency: getTenantCurrency(),
    taxes_enabled: getSettingValue('taxes_enabled') === 'true',
  };
  const customer = current.customer_id ? (db.prepare('SELECT * FROM customers WHERE id = ?').get(current.customer_id) as Parameters<typeof recomputeOrderTotals>[0]['customer'] | undefined) ?? null : null;
  const { taxRollup, total, roundOff } = recomputeOrderTotals({
    tenantInfo, chargeContext: current, customer, totals: orderTotals, discountAmount, taxScaling: 'when-discounted',
  });
  const emptied = orderTotals.activeItems.length === 0;
  db.prepare(`UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?,
      status = CASE WHEN ? THEN 'cancelled' ELSE status END, cancelled_at = CASE WHEN ? THEN ? ELSE cancelled_at END,
      cancellation_reason = CASE WHEN ? THEN ? ELSE cancellation_reason END, updated_at = ? WHERE id = ?`)
    .run(orderTotals.subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, discountAmount, total, roundOff,
      emptied ? 1 : 0, emptied ? 1 : 0, now(), emptied ? 1 : 0, reason, now(), orderId);
  if (emptied && current.table_id) db.prepare("UPDATE tables SET status = 'available', updated_at = ? WHERE id = ?").run(now(), current.table_id);
  syncUnpaidBillsForOrder(db, orderId, {
    subtotal: orderTotals.subtotal, taxAmount: taxRollup.taxAmount, taxBreakdown: JSON.stringify(taxRollup.breakdowns), taxSnapshot: taxRollup.snapshotJson,
    discountAmount, deliveryCharge: current.delivery_charge || 0, packagingCharge: current.packaging_charge || 0, serviceCharge: current.service_charge || 0, total,
  }, tenantInfo.country);
}

router.post('/:id/move-items', orderWriteRateLimit, requirePermission('tables.orders.move'), (req: Request, res: Response) => {
  try {
    const sourceOrderId = Number(req.params.id);
    const actorId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
    if (!actorId) return res.status(403).json({ error: 'Authentication required' });
    const { target_table_id } = req.body || {};
    const itemIds: number[] = Array.isArray(req.body?.item_ids) ? [...new Set((req.body.item_ids as unknown[]).map(Number))] : [];
    if (typeof target_table_id !== 'string' || !target_table_id) return res.status(400).json({ error: 'Choose a table to move to' });
    if (itemIds.length === 0 || itemIds.some((id) => !Number.isInteger(id) || id <= 0)) return res.status(400).json({ error: 'Choose at least one item to move' });
    const db = getDatabase();
    const paymentStarted = (orderId: number) => db.prepare(`SELECT 1 FROM bills WHERE order_id = ? AND (split_group_id IS NOT NULL OR payment_status <> 'unpaid' OR COALESCE(paid_amount, 0) > 0) LIMIT 1`).get(orderId);
    const result = withTxn(() => {
      const source = db.prepare('SELECT * FROM orders WHERE id = ?').get(sourceOrderId) as MoveOrderRow | undefined;
      if (!source) throw Object.assign(new Error('Order not found'), { statusCode: 404 });
      if (['completed', 'cancelled'].includes(source.status)) throw Object.assign(new Error('This order is already closed'), { statusCode: 400 });
      if (paymentStarted(sourceOrderId)) throw Object.assign(new Error('Items cannot be moved after payment has started or the check was split'), { statusCode: 409 });
      const target = db.prepare('SELECT * FROM tables WHERE id = ?').get(target_table_id) as MoveTableRow | undefined;
      if (!target) throw Object.assign(new Error('Table not found'), { statusCode: 404 });
      if (target.id === source.table_id) throw Object.assign(new Error('Those items are already on this table'), { statusCode: 400 });
      const found = itemIds.map((id) => db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(id, sourceOrderId) as MoveItemRow | undefined);
      const items = found.filter((item): item is MoveItemRow => Boolean(item));
      if (items.length !== found.length) throw Object.assign(new Error('Item not found in this order'), { statusCode: 404 });
      if (items.some((item) => MOVE_LOCKED_ITEM_STATUSES.includes(item.status))) throw Object.assign(new Error('Removed items cannot be moved'), { statusCode: 400 });

      let targetOrder = db.prepare(`SELECT * FROM orders WHERE table_id = ? AND status NOT IN ('completed', 'cancelled') ORDER BY created_at DESC LIMIT 1`).get(target.id) as MoveOrderRow | undefined;
      if (targetOrder && paymentStarted(Number(targetOrder.id))) throw Object.assign(new Error('That table has started paying. Choose another table.'), { statusCode: 409 });
      const createdTarget = !targetOrder;
      if (!targetOrder) {
        const inserted = db.prepare(`INSERT INTO orders (order_number, table_id, customer_id, user_id, type, guest_count, special_instructions,
            packaging_charge, delivery_charge, service_charge, status, created_at, updated_at)
          VALUES (?, ?, NULL, ?, 'dine_in', NULL, NULL, 0, 0, 0, ?, ?, ?)`)
          .run(generateOrderNumber(), target.id, actorId, source.status, now(), now());
        targetOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(inserted.lastInsertRowid) as MoveOrderRow;
      }
      const moveItem = db.prepare('UPDATE order_items SET order_id = ?, updated_at = ? WHERE id = ? AND order_id = ?');
      for (const item of items) moveItem.run(targetOrder.id, now(), item.id, sourceOrderId);
      db.prepare("UPDATE tables SET status = 'occupied', updated_at = ? WHERE id = ?").run(now(), target.id);
      recalcOrderTotalsAfterItemMove(db, Number(targetOrder.id), 'All items moved');
      recalcOrderTotalsAfterItemMove(db, sourceOrderId, `All items moved to ${target.number}`);
      const sourceTable = source.table_id ? db.prepare('SELECT number FROM tables WHERE id = ?').get(source.table_id) as { number: string } | undefined : undefined;
      const details = { item_ids: itemIds, from_order_id: sourceOrderId, to_order_id: Number(targetOrder.id), from_table: sourceTable?.number ?? null, to_table: target.number, new_order: createdTarget };
      recordOrderAudit(db, { orderId: sourceOrderId, actorUserId: actorId, action: 'items_moved_out', details });
      recordOrderAudit(db, { orderId: Number(targetOrder.id), actorUserId: actorId, action: 'items_moved_in', details });
      return { sourceOrderId, targetOrderId: Number(targetOrder.id), targetTable: target.number as string };
    });
    cloudSync.recordOrderChanged(String(result.sourceOrderId), 'order.items_moved');
    cloudSync.recordOrderChanged(String(result.targetOrderId), 'order.items_moved');
    notifyKdsUpdate();
    res.json(result);
  } catch (caught) {
    const error = caught as { statusCode?: number; message?: string };
    if (!error.statusCode) console.error('[Orders] Move items error:', caught);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Could not move the items' });
  }
});

router.patch('/:orderId/items/:itemId/note', orderWriteRateLimit, requirePermission('orders.create'), (req: Request, res: Response) => {
  try {
    const orderId = Number(req.params.orderId);
    const itemId = Number(req.params.itemId);
    const actorId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
    if (!actorId) return res.status(403).json({ error: 'Authentication required' });
    const raw = req.body?.note;
    if (raw !== null && raw !== undefined && typeof raw !== 'string') return res.status(400).json({ error: 'Note must be text' });
    const note = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : null;
    const db = getDatabase();
    const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string } | undefined;
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (['completed', 'cancelled'].includes(order.status)) return res.status(400).json({ error: 'Cannot change notes on a completed or cancelled order' });
    const item = db.prepare('SELECT id, status, special_instructions FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as { id: number; status: string; special_instructions: string | null } | undefined;
    if (!item) return res.status(404).json({ error: 'Item not found in this order' });
    if (['cancelled', 'voided', 'void_adjustment', 'refunded'].includes(item.status)) return res.status(400).json({ error: 'Item is already removed' });
    withTxn(() => {
      db.prepare('UPDATE order_items SET special_instructions = ?, updated_at = ? WHERE id = ?').run(note, now(), itemId);
      recordOrderAudit(db, { orderId, orderItemId: itemId, actorUserId: actorId, action: 'item_note_changed', details: { from: item.special_instructions ?? null, to: note } });
    });
    cloudSync.recordOrderChanged(String(orderId), 'order.item_note_changed');
    notifyKdsUpdate();
    res.json({ item: db.prepare('SELECT * FROM order_items WHERE id = ?').get(itemId) });
  } catch (caught) {
    console.error('[Orders] Item note error:', caught);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Restore cancelled order item (frontend calls this)
router.patch('/:orderId/items/:itemId/restore', (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.orderId);
    const itemId = String(req.params.itemId);

    // requireAuth (main/server.ts) already verified the token and attached
    // the user's current DB role to req.user — use that, not the JWT claim.
    const actorId = String((req as any).user?.userId || '');
    if (!actorId) return res.status(403).json({ error: 'Authentication required' });

    const db = getDatabase();
    // Keep these lookups only for the inexpensive not-found response. The
    // transaction repeats all mutable state and policy checks authoritatively.
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const item = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as any;
    if (!item) {
      return res.status(404).json({ error: 'Item not found in this order' });
    }

    // BUG #17 FIX: Wrap restore + total recalc in transaction
    const result = withTxn(() => {
      const currentOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
      const currentItem = db.prepare('SELECT * FROM order_items WHERE id = ? AND order_id = ?').get(itemId, orderId) as any;
      if (!currentItem || !currentOrder) {
        throw Object.assign(new Error('Item or order not found'), { statusCode: 404 });
      }
      const actor = db.prepare('SELECT id FROM users WHERE id = ? AND is_active = 1').get(actorId) as { id: string } | undefined;
      if (!actor || !hasPermission(actorId, 'orders.item.restore')) {
        throw Object.assign(new Error('Only owner or manager can restore items'), { statusCode: 403 });
      }

      if (['completed', 'cancelled'].includes(currentOrder.status)) {
        throw Object.assign(new Error('Cannot restore items on completed or cancelled orders'), { statusCode: 400 });
      }
      if (db.prepare("SELECT id FROM bills WHERE order_id = ? AND payment_status IN ('paid', 'partial') AND COALESCE(paid_amount, 0) > 0").get(orderId)) {
        throw Object.assign(new Error('Cannot restore items on a paid order'), { statusCode: 400 });
      }

      // Only cancelled items can be restored; ignore if already active or voided
      if (currentItem.status !== 'cancelled') {
        const items = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId).map(parseItemJson) as any[]);
        return { updatedOrder: currentOrder, items, changed: false };
      }

      // Re-deduct the inventory quantity originally consumed by the item
      const restoreProductId = currentItem.inventory_product_id || currentItem.product_id;
      const product = db.prepare('SELECT * FROM products WHERE id = ?').get(restoreProductId) as any;
      if (product && currentItem.inventory_deducted_quantity > 0) {
        adjustProductStock(db, {
          productId: product.id,
          quantityDelta: -currentItem.inventory_deducted_quantity,
          movementType: 'cancel_restore',
          referenceType: 'order_item',
          referenceId: `${currentItem.id}:${currentItem.updated_at}`,
          reason: 'Cancelled item restored',
          actorUserId: actorId,
        });
      }
      const recipeSnapshot = parseRecipeSnapshot(currentItem.recipe_snapshot);
      if (recipeSnapshot) {
        applyRecipeSnapshot(db, recipeSnapshot, {
          direction: 'deplete',
          actorUserId: actorId,
          referenceId: `${currentItem.id}:${currentItem.updated_at}`,
        });
      }

      // Restore - mark as pending
      db.prepare("UPDATE order_items SET status = 'pending', updated_at = ? WHERE id = ?")
        .run(now(), itemId);

      // Recalculate order totals
      const orderTotals = calculateOrderTotals(db, orderId);
      const { subtotal } = orderTotals;
      // BUG #13 FIX: Preserve order-level discount (scale percentage proportionally)
      const currency = getTenantCurrency();
      const decimals = getCurrencyFractionDigits(currency);
      const existingDiscountAmount = currentOrder.discount_amount || 0;
      let newDiscountAmount = existingDiscountAmount;
      if (existingDiscountAmount > 0 && currentOrder.subtotal > 0) {
        if (currentOrder.discount_type === 'percentage') {
          const pct = currentOrder.discount_value || 0;
          newDiscountAmount = Number((subtotal * pct / 100).toFixed(decimals));
        }
        // amount type: keep same value
      }

      const tenantInfo = {
        country: getSettingValue('country') || '',
        business_type: getSettingValue('business_type') || 'restaurant',
        state_code: getSettingValue('state_code') || '',
        currency: getTenantCurrency(),
        taxes_enabled: getSettingValue('taxes_enabled') === 'true',
      };
      const customer = currentOrder.customer_id
        ? db.prepare('SELECT * FROM customers WHERE id = ?').get(currentOrder.customer_id) as any
        : null;
      // BUG #5 FIX: Correct round-off formula; BUG #24 FIX: include delivery_charge (was missing, causing total mismatch with bill generation)
      const { taxRollup, total, roundOff } = recomputeOrderTotals({
        tenantInfo,
        chargeContext: currentOrder,
        customer,
        totals: orderTotals,
        discountAmount: newDiscountAmount,
        taxScaling: 'when-discounted',
      });

      db.prepare(`
        UPDATE orders SET subtotal = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, discount_amount = ?, total = ?, round_off = ?, updated_at = ? WHERE id = ?
      `).run(subtotal, taxRollup.taxAmount, JSON.stringify(taxRollup.breakdowns), taxRollup.snapshotJson, newDiscountAmount, total, roundOff, now(), orderId);

      syncUnpaidBillsForOrder(db, orderId, {
        subtotal,
        taxAmount: taxRollup.taxAmount,
        taxBreakdown: JSON.stringify(taxRollup.breakdowns),
        taxSnapshot: taxRollup.snapshotJson,
        discountAmount: newDiscountAmount,
        deliveryCharge: order.delivery_charge || 0,
        packagingCharge: order.packaging_charge || 0,
        serviceCharge: order.service_charge || 0,
        total,
      }, tenantInfo.country);

      recordOrderAudit(db, { orderId, orderItemId: itemId, actorUserId: actorId, action: 'item_restored' });

      const updatedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
      const items = attachEffectiveAddons(db, db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId).map(parseItemJson) as any[]);
      return { updatedOrder, items, changed: true };
    });

    if (result.changed) {
      cloudSync.recordOrderChanged(orderId, 'order.item_restored');
      notifyKdsUpdate();
    }
    res.json({ order: { ...result.updatedOrder, items: result.items } });
  } catch (error: any) {
    console.error('[Orders] Restore item error:', error);
    console.error("[API] Internal error:", error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Internal server error" });
  }
});

export const orderRoutes = router;
