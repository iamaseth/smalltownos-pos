import { createHash, randomBytes } from 'crypto';
import { now, withTxn, type getDatabase } from '../db';
import { PurchasingError } from './purchasing';
import { photoUrl, photoVersions } from './item-photos';
import { convertQuantity } from './units';
import { addInvoice, invoicesOf } from './purchase-delivery';

/**
 * Live order link for a vendor. We post the link in the vendor's Telegram group; the
 * vendor opens it without a login, ticks what they can deliver, changes amounts or
 * prices, adds their invoice number and presses Ready to deliver.
 *
 * The link is the only credential: a random 32-byte token, stored only as a SHA-256
 * hash, valid for 7 days, for one order. It stops working when the order is received
 * or cancelled, or when a new link is made for the same order.
 */

type Db = ReturnType<typeof getDatabase>;

export const VENDOR_LINK_DAYS = 7;
const MAX_INVOICE = 60;
const MAX_NOTE = 500;

export type VendorLanguage = 'km' | 'en';

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Full ISO time (with Z) so the expiry compares the same in every timezone. */
function daysFromNowIso(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export function vendorLanguage(value: unknown): VendorLanguage | null {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'km' || value === 'en') return value;
  throw new PurchasingError(400, 'language must be km or en');
}

interface OrderRow {
  id: number;
  number: string;
  kind: string;
  status: string;
  vendor_id: string | null;
  vendor_name: string | null;
  vendor_invoice_number: string | null;
  created_at: string;
  sent_at: string | null;
}

function loadOrder(db: Db, id: number): OrderRow {
  const row = db.prepare(`
    SELECT id, number, kind, status, vendor_id, vendor_name, vendor_invoice_number, created_at, sent_at
    FROM purchase_orders WHERE id = ?
  `).get(id) as OrderRow | undefined;
  if (!row) throw new PurchasingError(404, 'Order not found');
  return row;
}

/** Makes a new 7-day link for the order (older links for it stop working) and marks the order as sent. */
export function createVendorLink(db: Db, orderId: number): { token: string; expires_at: string } {
  // 16 characters (96 random bits): short enough for a tidy Telegram message, far too many to guess.
  const token = randomBytes(12).toString('base64url');
  const createdAt = now();
  const expiresAt = daysFromNowIso(VENDOR_LINK_DAYS);
  withTxn(() => {
    const order = loadOrder(db, orderId);
    if (order.kind !== 'order') throw new PurchasingError(409, 'Only a vendor order can be sent as a link');
    if (!['draft', 'ordered', 'confirmed'].includes(order.status)) throw new PurchasingError(409, 'This order is closed');
    if (!order.vendor_id) throw new PurchasingError(400, 'Choose the vendor first');
    const lines = (db.prepare('SELECT COUNT(*) AS n FROM purchase_order_lines WHERE order_id = ?').get(orderId) as { n: number }).n;
    if (!lines) throw new PurchasingError(400, 'Add at least one item');
    db.prepare('UPDATE purchase_vendor_links SET revoked_at = ? WHERE order_id = ? AND revoked_at IS NULL').run(createdAt, orderId);
    db.prepare(`
      INSERT INTO purchase_vendor_links (order_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)
    `).run(orderId, hashToken(token), expiresAt, createdAt);
    db.prepare(`
      UPDATE purchase_orders
      SET status = CASE WHEN status = 'draft' THEN 'ordered' ELSE status END,
          sent_via = 'telegram', sent_at = COALESCE(sent_at, ?), updated_at = ?
      WHERE id = ?
    `).run(createdAt, createdAt, orderId);
  });
  return { token, expires_at: expiresAt };
}

interface LinkRow {
  id: number;
  order_id: number;
  expires_at: string;
  opened_at: string | null;
  confirmed_at: string | null;
  vendor_note: string | null;
  revoked_at: string | null;
}

/** Finds the live link for a token, or explains in plain words why it cannot be used. */
function liveLink(db: Db, token: unknown): { link: LinkRow; order: OrderRow } {
  const raw = typeof token === 'string' ? token.trim() : '';
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(raw)) throw new PurchasingError(404, 'This link is not valid');
  const link = db.prepare(`
    SELECT id, order_id, expires_at, opened_at, confirmed_at, vendor_note, revoked_at
    FROM purchase_vendor_links WHERE token_hash = ?
  `).get(hashToken(raw)) as LinkRow | undefined;
  if (!link) throw new PurchasingError(404, 'This link is not valid');
  const order = loadOrder(db, link.order_id);
  if (order.status === 'received') throw new PurchasingError(410, 'This order has been received. Thank you!');
  if (order.status === 'cancelled') throw new PurchasingError(410, 'This order was cancelled');
  if (link.revoked_at) throw new PurchasingError(410, 'This link was replaced by a newer one. Use the latest link in the group.');
  if (Date.parse(link.expires_at) <= Date.now()) throw new PurchasingError(410, 'This link has expired. Ask BackStreet for a new one.');
  return { link, order };
}

export interface VendorOrderLine {
  id: number;
  name: string;
  name_km: string | null;
  quantity: number | null;
  unit: string | null;
  price_minor: number | null;
  currency: string | null;
  vendor_answer: string | null;
  vendor_quantity: number | null;
  vendor_price_minor: number | null;
  photo_url: string | null;
  /** The supplier's own product code or barcode, and their pack ("1x500G"), when we have them. */
  code: string | null;
  packing: string | null;
  /** Our own product number and name, so both sides can check the line. */
  our_number: string | null;
  our_name: string | null;
  /** How many of their packs the amount is (5 kg of bacon = 10 packs of 500 g), when we know their pack. */
  packs: number | null;
}

export interface VendorOrderView {
  restaurant: string;
  vendor_name: string | null;
  number: string;
  date: string;
  language: VendorLanguage;
  terms_days: number | null;
  invoice_number: string | null;
  note: string | null;
  ready_at: string | null;
  expires_at: string;
  lines: VendorOrderLine[];
  /** What they already sent: photos and links (the link host only). */
  invoices: Array<{ kind: 'photo' | 'link'; host: string | null }>;
}

/** Last price paid per unit of this line (US cents), from the item's cost: same unit, or a pack of it. */
function lastPrice(unitCost: number | null, baseUnit: string | null, packSize: number | null, unit: string | null): { price_minor: number | null; currency: string | null } {
  if (unitCost === null || unitCost === undefined || !(Number(unitCost) > 0)) return { price_minor: null, currency: null };
  const per = !unit || unit === baseUnit ? Number(unitCost) : unit === 'pack' && packSize ? Number(unitCost) * Number(packSize) : null;
  return per === null ? { price_minor: null, currency: null } : { price_minor: Math.round(per * 100), currency: 'USD' };
}

/** The amount in the supplier's packs: whole or half packs only, else null (then only our amount is shown). */
function packsOf(quantity: number | null, unit: string | null, baseUnit: string | null, holds: number | null): number | null {
  if (quantity === null || !holds || holds <= 0 || !baseUnit) return null;
  let base: number;
  try { base = unit && unit !== baseUnit ? convertQuantity(Number(quantity), unit, baseUnit) : Number(quantity); } catch { return null; }
  const packs = Math.round((base / holds) * 1000) / 1000;
  return packs > 0 && Number.isInteger(packs * 2) ? packs : null;
}

function readLines(db: Db, orderId: number): VendorOrderLine[] {
  const rows = db.prepare(`
    SELECT l.id, l.supply_id AS _supply_id, COALESCE(c.id, mc.id) AS _catalog_id,
      COALESCE(c.name, mc.name, sv.vendor_item_name, l.description) AS name, COALESCE(c.name_km, mc.name_km, s.name_km) AS name_km,
      l.quantity, l.unit, l.price_minor, l.price_currency AS currency,
      l.vendor_answer, l.vendor_quantity, l.vendor_price_minor,
      NULLIF(COALESCE(NULLIF(c.code, ''), NULLIF(c.barcode, ''), NULLIF(mc.code, ''), NULLIF(mc.barcode, ''), NULLIF(l.vendor_code, ''), NULLIF(sv.vendor_sku, '')), '') AS code,
      COALESCE(c.packing, mc.packing, sv.pack_label) AS packing,
      s.product_number AS our_number, COALESCE(s.name, l.description) AS our_name,
      COALESCE(c.holds_quantity, mc.holds_quantity) AS _holds,
      s.unit_cost AS _unit_cost, s.base_unit AS _base_unit, s.pack_size AS _pack_size
    FROM purchase_order_lines l
    JOIN purchase_orders o ON o.id = l.order_id
    LEFT JOIN supplies s ON s.id = l.supply_id
    LEFT JOIN vendor_catalog_items c ON c.id = l.catalog_item_id
    -- No catalogue item on the line: this supplier's listing for the ingredient (their main one first).
    LEFT JOIN vendor_catalog_items mc ON l.catalog_item_id IS NULL AND mc.id = (
      SELECT x.id FROM vendor_catalog_items x WHERE x.vendor_id = o.vendor_id AND x.supply_id = l.supply_id AND COALESCE(x.is_active, 1) = 1
      ORDER BY COALESCE(x.is_main, 0) DESC, x.updated_at DESC LIMIT 1)
    LEFT JOIN supply_vendors sv ON sv.supply_id = l.supply_id AND sv.vendor_id = o.vendor_id
    WHERE l.order_id = ? ORDER BY l.sort_order, l.id
  `).all(orderId) as Array<Omit<VendorOrderLine, 'photo_url' | 'packs'> & { _supply_id: string | null; _catalog_id: string | null; _unit_cost: number | null; _base_unit: string | null; _pack_size: number | null; _holds: number | null }>;
  const catalogPhotos = photoVersions(db, 'catalog');
  const supplyPhotos = photoVersions(db, 'supply');
  return rows.map(({ _supply_id: supplyId, _catalog_id: catalogId, _unit_cost: unitCost, _base_unit: baseUnit, _pack_size: packSize, _holds: holds, ...line }) => ({
    ...line,
    packs: packsOf(line.quantity, line.unit, baseUnit, holds),
    // No price on the order: what we last paid for one unit (the supplier confirms it or types theirs).
    ...(line.price_minor === null ? lastPrice(unitCost, baseUnit, packSize, line.unit) : {}),
    photo_url: (catalogId ? photoUrl('catalog', catalogId, catalogPhotos.get(catalogId)) : null)
      ?? (supplyId ? photoUrl('supply', supplyId, supplyPhotos.get(supplyId)) : null),
  }));
}

/** For the Telegram message: each item with its amount and price for that amount (ours, or what we last paid). */
export function messageLines(db: Db, orderId: number): Array<{ name: string; name_km: string | null; quantity: number | null; unit: string | null; total_minor: number | null; currency: string | null; code: string | null; packing: string | null; our_number: string | null; our_name: string | null; packs: number | null }> {
  return readLines(db, orderId).map((l) => ({
    name: l.name, name_km: l.name_km, quantity: l.quantity, unit: l.unit, currency: l.currency,
    code: l.code, packing: l.packing, our_number: l.our_number, our_name: l.our_name, packs: l.packs,
    total_minor: l.price_minor === null || l.quantity === null ? null : Math.round(l.price_minor * l.quantity),
  }));
}

function restaurantName(db: Db): string {
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key IN ('business_name', 'restaurant_name', 'store_name') AND value != '' LIMIT 1").get() as { value?: string } | undefined;
    if (row?.value) return String(row.value).slice(0, 80);
  } catch { /* settings table shape differs: use the default */ }
  return 'BackStreet';
}

/** What the vendor sees. The first open is recorded so we can show "seen" on our side. */
export function vendorOrderView(db: Db, token: unknown): VendorOrderView {
  const { link, order } = liveLink(db, token);
  if (!link.opened_at) db.prepare('UPDATE purchase_vendor_links SET opened_at = ? WHERE id = ?').run(now(), link.id);
  const vendor = order.vendor_id
    ? db.prepare('SELECT language, payment_terms_days FROM vendors WHERE id = ?').get(order.vendor_id) as { language: string | null; payment_terms_days: number | null } | undefined
    : undefined;
  return {
    restaurant: restaurantName(db),
    vendor_name: order.vendor_name,
    number: order.number,
    date: (order.sent_at ?? order.created_at).slice(0, 10),
    language: vendor?.language === 'en' ? 'en' : 'km',
    terms_days: vendor?.payment_terms_days ?? null,
    invoice_number: order.vendor_invoice_number,
    note: link.vendor_note,
    ready_at: link.confirmed_at,
    expires_at: link.expires_at,
    lines: readLines(db, order.id),
    invoices: invoicesOf(db, order.id).filter((i) => i.source === 'vendor' && i.kind === 'invoice').map((i) => ({ kind: i.has_photo ? 'photo' as const : 'link' as const, host: i.host })),
  };
}

export interface VendorAnswerLine { id?: unknown; ok?: unknown; quantity?: unknown; price_minor?: unknown }
export interface VendorAnswerInput { lines?: unknown; invoice_number?: unknown; note?: unknown; ready?: unknown; invoice_photo?: unknown; invoice_url?: unknown }

function cleanText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const textValue = String(value).replace(/\s+/g, ' ').trim();
  return textValue ? textValue.slice(0, max) : null;
}

/**
 * Saves the vendor's answer. Each line keeps our amount and price as they were; the
 * vendor's amount and price are stored beside them, so both sides can show the old
 * value crossed out. With ready = true the order becomes Confirmed (ready to deliver).
 */
export function saveVendorAnswer(db: Db, token: unknown, input: VendorAnswerInput): VendorOrderView {
  withTxn(() => {
    const { link, order } = liveLink(db, token);
    const lines = readLines(db, order.id);
    const byId = new Map(lines.map((line) => [line.id, line]));
    if (!Array.isArray(input.lines)) throw new PurchasingError(400, 'Send the order lines');
    if (input.lines.length > byId.size) throw new PurchasingError(400, 'Too many lines');
    const update = db.prepare(`
      UPDATE purchase_order_lines SET vendor_answer = ?, vendor_quantity = ?, vendor_price_minor = ? WHERE id = ? AND order_id = ?
    `);
    const seen = new Set<number>();
    for (const raw of input.lines as VendorAnswerLine[]) {
      const id = Number(raw?.id);
      const line = byId.get(id);
      if (!line || seen.has(id)) throw new PurchasingError(400, 'A line does not belong to this order');
      seen.add(id);
      const ok = raw.ok !== false;
      let quantity: number | null = null;
      let price: number | null = null;
      if (ok) {
        quantity = Number(raw.quantity ?? line.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) throw new PurchasingError(400, `${line.name}: amount must be more than 0`);
        quantity = Math.round(quantity * 1000) / 1000;
        if (raw.price_minor !== undefined && raw.price_minor !== null && raw.price_minor !== '') {
          price = Number(raw.price_minor);
          if (!Number.isInteger(price) || price < 0 || price > 1_000_000_000) throw new PurchasingError(400, `${line.name}: price is not valid`);
        }
      }
      if (ok && input.ready === true && price === null && line.price_minor === null) throw new PurchasingError(400, `${line.name}: confirm the price`);
      const sameQty = quantity === null || quantity === line.quantity;
      const samePrice = price === null || price === line.price_minor;
      const answer = !ok ? 'unavailable' : sameQty && samePrice ? 'have' : 'changed';
      // The price the supplier confirmed (per unit) is kept even when it is the one we showed.
      update.run(answer, ok && !sameQty ? quantity : null, ok ? price : null, id, order.id);
      if (ok && price !== null) db.prepare("UPDATE purchase_order_lines SET price_currency = COALESCE(price_currency, ?) WHERE id = ?").run(line.currency ?? 'USD', id);
    }
    const at = now();
    const invoice = cleanText(input.invoice_number, MAX_INVOICE);
    const note = cleanText(input.note, MAX_NOTE);
    db.prepare('UPDATE purchase_orders SET vendor_invoice_number = COALESCE(?, vendor_invoice_number), updated_at = ? WHERE id = ?').run(invoice, at, order.id);
    db.prepare('UPDATE purchase_vendor_links SET vendor_note = ? WHERE id = ?').run(note, link.id);
    addInvoice(db, order.id, { photo: input.invoice_photo, url: input.invoice_url }, 'vendor', null);
    if (input.ready === true) {
      db.prepare('UPDATE purchase_vendor_links SET confirmed_at = ? WHERE id = ?').run(at, link.id);
      db.prepare(`UPDATE purchase_orders SET status = 'confirmed', updated_at = ? WHERE id = ? AND status IN ('draft', 'ordered', 'confirmed')`).run(at, order.id);
    }
  });
  return vendorOrderView(db, token);
}

/** For our own order screen: the newest link's state (no token: it is never shown again). */
export function vendorLinkStatus(db: Db, orderId: number): { expires_at: string; opened_at: string | null; ready_at: string | null; note: string | null; live: boolean } | null {
  const row = db.prepare(`
    SELECT expires_at, opened_at, confirmed_at, vendor_note, revoked_at FROM purchase_vendor_links
    WHERE order_id = ? ORDER BY id DESC LIMIT 1
  `).get(orderId) as { expires_at: string; opened_at: string | null; confirmed_at: string | null; vendor_note: string | null; revoked_at: string | null } | undefined;
  if (!row) return null;
  return {
    expires_at: row.expires_at,
    opened_at: row.opened_at,
    ready_at: row.confirmed_at,
    note: row.vendor_note,
    live: !row.revoked_at && Date.parse(row.expires_at) > Date.now(),
  };
}
