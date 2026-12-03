/**
 * Read-only views for the Purchasing pages: the vendor list with what we owe,
 * one vendor's profile (contact, catalogue, orders, payments), and every
 * vendor's catalogue in one list. Nothing here writes to the database.
 */
import type Database from 'better-sqlite3';
import { listCatalog } from './vendor-catalog';
import { photoVersions } from './item-photos';

type Db = Database.Database;

export interface VendorOverviewRow {
  id: string;
  name: string;
  contact_name: string | null;
  phone: string | null;
  phone_2: string | null;
  country_code: string | null;
  telegram: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  payment_terms_days: number | null;
  price_tier: string | null;
  is_active: number;
  listing_count: number;
  linked_count: number;
  order_count: number;
  last_order_at: string | null;
  owed_usd_cents: number;
  owed_khr_riel: number;
  unpaid_count: number;
  overdue_count: number;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function vendorsOverview(db: Db, includeInactive = true): VendorOverviewRow[] {
  return db.prepare(`
    SELECT v.id, v.name, v.contact_name, v.phone, v.phone_2, v.country_code, v.telegram, v.email, v.address, v.notes,
      v.payment_terms_days, v.price_tier, v.is_active,
      (SELECT COUNT(*) FROM vendor_catalog_items c WHERE c.vendor_id = v.id AND c.is_active = 1) AS listing_count,
      (SELECT COUNT(*) FROM vendor_catalog_items c WHERE c.vendor_id = v.id AND c.is_active = 1 AND c.supply_id IS NOT NULL) AS linked_count,
      (SELECT COUNT(*) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status != 'cancelled') AS order_count,
      (SELECT MAX(COALESCE(o.received_at, o.created_at)) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status != 'cancelled') AS last_order_at,
      COALESCE((SELECT SUM(o.total_usd_cents) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status = 'received' AND o.payment_status = 'unpaid'), 0) AS owed_usd_cents,
      COALESCE((SELECT SUM(o.total_khr_riel) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status = 'received' AND o.payment_status = 'unpaid'), 0) AS owed_khr_riel,
      (SELECT COUNT(*) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status = 'received' AND o.payment_status = 'unpaid') AS unpaid_count,
      (SELECT COUNT(*) FROM purchase_orders o WHERE o.vendor_id = v.id AND o.status = 'received' AND o.payment_status = 'unpaid' AND o.due_date < ?) AS overdue_count
    FROM vendors v
    WHERE v.deleted_at IS NULL ${includeInactive ? '' : 'AND v.is_active = 1'}
    ORDER BY v.is_active DESC, v.name COLLATE NOCASE
  `).all(today()) as VendorOverviewRow[];
}

export function vendorProfile(db: Db, vendorId: string) {
  const vendor = vendorsOverview(db).find((row) => row.id === vendorId);
  if (!vendor) throw Object.assign(new Error('Vendor not found'), { statusCode: 404 });
  const orders = db.prepare(`
    SELECT id, number, kind, status, created_at, sent_at, received_at, total_usd_cents, total_khr_riel,
      bill_total_minor, bill_currency, paid_with, payment_status, due_date, paid_at,
      vendor_invoice_number, vendor_invoice_date, delivery_note_number,
      (SELECT COUNT(*) FROM purchase_order_lines l WHERE l.order_id = purchase_orders.id) AS line_count
    FROM purchase_orders
    WHERE vendor_id = ? AND kind != 'other'
    ORDER BY id DESC LIMIT 200
  `).all(vendorId);
  const payments = db.prepare(`
    SELECT o.id, o.number, o.paid_at, o.paid_with, o.total_usd_cents, o.total_khr_riel, o.vendor_invoice_number, u.name AS paid_by_name
    FROM purchase_orders o LEFT JOIN users u ON u.id = o.paid_by
    WHERE o.vendor_id = ? AND o.payment_status = 'paid'
    ORDER BY COALESCE(o.paid_at, o.received_at) DESC, o.id DESC LIMIT 200
  `).all(vendorId);
  return { vendor, listings: listCatalog(db, vendorId), orders, payments, today: today() };
}

export type MatchStatus = 'linked' | 'not_linked';

export function allCatalog(db: Db, filters: { vendor_id?: unknown; q?: unknown; status?: unknown } = {}) {
  const where = ['c.is_active = 1', 'v.deleted_at IS NULL'];
  const params: string[] = [];
  if (typeof filters.vendor_id === 'string' && filters.vendor_id) { where.push('c.vendor_id = ?'); params.push(filters.vendor_id); }
  if (typeof filters.q === 'string' && filters.q.trim()) {
    const term = `%${filters.q.trim()}%`;
    where.push('(c.name LIKE ? OR c.name_km LIKE ? OR c.code LIKE ? OR c.barcode LIKE ? OR s.name LIKE ?)');
    params.push(term, term, term, term, term);
  }
  if (filters.status === 'linked') where.push('c.supply_id IS NOT NULL AND s.id IS NOT NULL');
  if (filters.status === 'not_linked') where.push('(c.supply_id IS NULL OR s.id IS NULL)');
  const rows = db.prepare(`
    SELECT c.id, c.vendor_id, v.name AS vendor_name, c.code, c.barcode, c.name, c.name_km, c.category, c.packing, c.pack_size,
      c.holds_quantity, c.box_price, c.retail_price, c.supply_id, s.name AS supply_name, s.base_unit AS supply_unit, c.updated_at
    FROM vendor_catalog_items c
    JOIN vendors v ON v.id = c.vendor_id
    LEFT JOIN supplies s ON s.id = c.supply_id AND s.deleted_at IS NULL
    WHERE ${where.join(' AND ')}
    ORDER BY c.name COLLATE NOCASE, v.name COLLATE NOCASE
    LIMIT 5000
  `).all(...params) as Array<{
    id: string; vendor_id: string; vendor_name: string; code: string | null; barcode: string | null; name: string; name_km: string | null; category: string | null;
    packing: string | null; pack_size: number | null; holds_quantity: number | null; box_price: number | null; retail_price: number | null;
    supply_id: string | null; supply_name: string | null; supply_unit: string | null; updated_at: string;
  }>;
  const photos = photoVersions(db, 'catalog');
  const supplyPhotos = photoVersions(db, 'supply');
  return rows.map((row) => {
    const linked = Boolean(row.supply_id && row.supply_name);
    const perBase = linked && row.box_price !== null && row.holds_quantity ? row.box_price / row.holds_quantity : null;
    return {
      ...row,
      match_status: (linked ? 'linked' : 'not_linked') as MatchStatus,
      price_per_base_unit: perBase === null ? null : Math.round(perBase * 1000000) / 1000000,
      photo_v: photos.get(row.id) ?? null,
      supply_photo_v: row.supply_id ? supplyPhotos.get(row.supply_id) ?? null : null,
    };
  });
}
