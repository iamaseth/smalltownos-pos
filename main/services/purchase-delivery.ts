/**
 * BackStreet deliveries.
 *
 * - Invoice: the supplier (on their order link) or the kitchen (at the door) adds a photo of the invoice,
 *   or a link to it. A link is only stored as text: we never open or fetch it; the manager taps it.
 * - Door check: when a delivery arrives, kitchen staff tick what came (− for anything short). This only
 *   records amounts. Stock and money change when the manager receives the order, which starts from
 *   what the kitchen counted.
 */
import { getDatabase, now, withTxn } from '../db';
import { photoUrl, photoVersions } from './item-photos';
import { PurchasingError } from './purchasing';
import { roundQuantity } from './units';

type Db = ReturnType<typeof getDatabase>;
export type InvoiceSource = 'vendor' | 'door';

const MAX_INVOICES = 12;
const MAX_GOODS_PHOTOS = 3;
const MAX_PHOTO_CHARS = 2_000_000; // a phone photo shrunk to ~1400 px is well under this
const MAX_URL = 500;
const OPEN = ['ordered', 'confirmed'];

/** A photo as a data URL (jpeg/png/webp) from our own shrink step; anything else is refused. */
function cleanPhoto(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
    throw new PurchasingError(400, 'The photo could not be read. Take it again.');
  }
  if (value.length > MAX_PHOTO_CHARS) throw new PurchasingError(400, 'The photo is too big. Take it again.');
  return value;
}

/** Only http(s) links, kept as text. Never fetched by us. */
export function cleanInvoiceUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > MAX_URL) throw new PurchasingError(400, 'That link is too long');
  let url: URL;
  try { url = new URL(text); } catch { throw new PurchasingError(400, 'That is not a link. It should start with https://'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new PurchasingError(400, 'That is not a link. It should start with https://');
  if (url.username || url.password) throw new PurchasingError(400, 'That link is not allowed');
  return url.toString();
}

export function addInvoice(db: Db, orderId: number, input: { photo?: unknown; url?: unknown }, source: InvoiceSource, actorUserId: string | null): void {
  const photo = cleanPhoto(input.photo);
  const url = cleanInvoiceUrl(input.url);
  if (!photo && !url) return;
  // A photo and a link are kept as two entries; the same link is kept once.
  const newLink = url && !db.prepare('SELECT id FROM purchase_order_invoices WHERE order_id = ? AND url = ? AND photo IS NULL').get(orderId, url) ? url : null;
  const adding = (photo ? 1 : 0) + (newLink ? 1 : 0);
  if (adding === 0) return;
  const count = Number((db.prepare('SELECT COUNT(*) AS n FROM purchase_order_invoices WHERE order_id = ?').get(orderId) as { n: number }).n);
  if (count + adding > MAX_INVOICES) throw new PurchasingError(400, `At most ${MAX_INVOICES} invoice photos or links per order`);
  const insert = db.prepare('INSERT INTO purchase_order_invoices (order_id, source, photo, url, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  if (photo) insert.run(orderId, source, photo, null, actorUserId, now());
  if (newLink) insert.run(orderId, source, null, newLink, actorUserId, now());
}

export interface InvoiceRow { id: number; source: InvoiceSource; kind: 'invoice' | 'goods'; has_photo: boolean; url: string | null; host: string | null; created_at: string; by_name: string | null }

/** Photos of what arrived (proof, e.g. a crate of vegetables), taken at the door. Up to 3 per count. */
export function addGoodsPhotos(db: Db, orderId: number, raw: unknown, actorUserId: string): void {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) throw new PurchasingError(400, 'photos must be a list');
  if (raw.length > MAX_GOODS_PHOTOS) throw new PurchasingError(400, `At most ${MAX_GOODS_PHOTOS} photos of what arrived`);
  const photos = raw.map(cleanPhoto).filter((p): p is string => !!p);
  if (photos.length === 0) return;
  const count = Number((db.prepare('SELECT COUNT(*) AS n FROM purchase_order_invoices WHERE order_id = ?').get(orderId) as { n: number }).n);
  if (count + photos.length > MAX_INVOICES) throw new PurchasingError(400, 'Too many photos on this order');
  const insert = db.prepare("INSERT INTO purchase_order_invoices (order_id, source, kind, photo, url, created_by, created_at) VALUES (?, 'door', 'goods', ?, NULL, ?, ?)");
  for (const photo of photos) insert.run(orderId, photo, actorUserId, now());
}

export function invoicesOf(db: Db, orderId: number): InvoiceRow[] {
  const rows = db.prepare(`
    SELECT i.id, i.source, i.kind, i.photo IS NOT NULL AS has_photo, i.url, i.created_at, u.name AS by_name
    FROM purchase_order_invoices i LEFT JOIN users u ON u.id = i.created_by WHERE i.order_id = ? ORDER BY i.id
  `).all(orderId) as Array<{ id: number; source: InvoiceSource; kind: 'invoice' | 'goods'; has_photo: number; url: string | null; created_at: string; by_name: string | null }>;
  return rows.map((r) => {
    let host: string | null = null;
    if (r.url) { try { host = new URL(r.url).host; } catch { host = null; } }
    return { id: r.id, source: r.source, kind: r.kind === 'goods' ? 'goods' : 'invoice', has_photo: r.has_photo === 1, url: r.url, host, created_at: r.created_at, by_name: r.by_name };
  });
}

export function invoicePhoto(db: Db, orderId: number, invoiceId: unknown): string {
  const row = db.prepare('SELECT photo FROM purchase_order_invoices WHERE id = ? AND order_id = ?').get(Number(invoiceId), orderId) as { photo: string | null } | undefined;
  if (!row?.photo) throw new PurchasingError(404, 'Photo not found');
  return row.photo;
}

/* ── at the door ──────────────────────────────────────────────────────── */

export interface ArrivingLine {
  id: number; name: string; name_km: string | null; photo: string | null; unit: string | null;
  expected: number; not_available: boolean; counted: number | null;
}
export interface ArrivingOrder {
  id: number; number: string; vendor_name: string; sent_at: string | null; ready_at: string | null;
  door_checked_at: string | null; door_checked_by_name: string | null; invoices: number; lines: ArrivingLine[];
}

/** What the supplier said they bring (their amount if they changed it; 0 if not available). */
function expectedOf(line: { quantity: number | null; vendor_answer: string | null; vendor_quantity: number | null }): number {
  if (line.vendor_answer === 'unavailable') return 0;
  return Number(line.vendor_quantity ?? line.quantity ?? 0);
}

function arrivingLines(db: Db, orderId: number): ArrivingLine[] {
  const rows = db.prepare(`
    SELECT l.id, l.supply_id, COALESCE(s.name, l.description) AS name, s.name_km, l.unit, l.quantity, l.vendor_answer, l.vendor_quantity, l.door_quantity
    FROM purchase_order_lines l LEFT JOIN supplies s ON s.id = l.supply_id
    WHERE l.order_id = ? AND l.supply_id IS NOT NULL ORDER BY l.sort_order, l.id
  `).all(orderId) as Array<{ id: number; supply_id: string; name: string; name_km: string | null; unit: string | null; quantity: number | null; vendor_answer: string | null; vendor_quantity: number | null; door_quantity: number | null }>;
  const photos = photoVersions(db, 'supply');
  return rows.map((r) => ({
    id: r.id, name: r.name, name_km: r.name_km, photo: photoUrl('supply', r.supply_id, photos.get(r.supply_id)), unit: r.unit,
    expected: expectedOf(r), not_available: r.vendor_answer === 'unavailable', counted: r.door_quantity,
  }));
}

/** Deliveries we are waiting for: sent orders not yet received (last 14 days). */
export function arrivingOrders(db: Db): ArrivingOrder[] {
  const orders = db.prepare(`
    SELECT o.id, o.number, COALESCE(o.vendor_name, 'Market') AS vendor_name, o.sent_at, o.door_checked_at, u.name AS door_checked_by_name,
      (SELECT MAX(confirmed_at) FROM purchase_vendor_links k WHERE k.order_id = o.id AND k.revoked_at IS NULL) AS ready_at,
      (SELECT COUNT(*) FROM purchase_order_invoices i WHERE i.order_id = o.id AND i.kind = 'invoice') AS invoices
    FROM purchase_orders o LEFT JOIN users u ON u.id = o.door_checked_by
    WHERE o.kind = 'order' AND o.status IN ('ordered', 'confirmed') AND o.created_at >= datetime('now', '-14 days')
    ORDER BY o.door_checked_at IS NOT NULL, o.id
  `).all() as Array<Omit<ArrivingOrder, 'lines'>>;
  return orders.map((o) => ({ ...o, lines: arrivingLines(db, o.id) }));
}

/**
 * The kitchen's count at the door. Amounts only (and an optional invoice photo). Can be done again until
 * the manager receives the order.
 */
export function doorCheck(db: Db, orderId: number, input: { lines?: unknown; photo?: unknown; url?: unknown; goods_photos?: unknown }, actorUserId: string): ArrivingOrder {
  withTxn(() => {
    const order = db.prepare('SELECT id, kind, status FROM purchase_orders WHERE id = ?').get(orderId) as { id: number; kind: string; status: string } | undefined;
    if (!order || order.kind !== 'order') throw new PurchasingError(404, 'Order not found');
    if (!OPEN.includes(order.status)) throw new PurchasingError(409, order.status === 'received' ? 'Already received by the manager' : 'This order is not waiting for a delivery');
    const lines = arrivingLines(db, orderId);
    const byId = new Map(lines.map((l) => [l.id, l]));
    if (!Array.isArray(input.lines) || input.lines.length === 0) throw new PurchasingError(400, 'Count what arrived');
    if (input.lines.length > lines.length) throw new PurchasingError(400, 'Too many lines');
    const seen = new Set<number>();
    const set = db.prepare('UPDATE purchase_order_lines SET door_quantity = ? WHERE id = ? AND order_id = ?');
    for (const raw of input.lines as Array<{ id?: unknown; quantity?: unknown }>) {
      const id = Number(raw?.id);
      if (!byId.has(id) || seen.has(id)) throw new PurchasingError(400, 'A line does not belong to this delivery');
      seen.add(id);
      const quantity = Number(raw.quantity);
      if (!Number.isFinite(quantity) || quantity < 0 || quantity > 100_000) throw new PurchasingError(400, 'Amount must be 0 or more');
      set.run(roundQuantity(quantity), id, orderId);
    }
    for (const line of lines) if (!seen.has(line.id)) set.run(0, line.id, orderId);
    addInvoice(db, orderId, { photo: input.photo, url: input.url }, 'door', actorUserId);
    addGoodsPhotos(db, orderId, input.goods_photos, actorUserId);
    db.prepare('UPDATE purchase_orders SET door_checked_at = ?, door_checked_by = ?, updated_at = ? WHERE id = ?').run(now(), actorUserId, now(), orderId);
  });
  const found = arrivingOrders(db).find((o) => o.id === orderId);
  if (!found) throw new PurchasingError(404, 'Order not found');
  return found;
}
