import { randomBytes } from 'crypto';
import { getDatabase, now, withTxn } from '../db';
import { createSupply, getSupply } from './supplies';
import { photoVersions, shareCatalogPhotoWithSupply } from './item-photos';
import type { SupplyUnit } from './units';

type Db = ReturnType<typeof getDatabase>;

export class VendorCatalogError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'VendorCatalogError';
    this.statusCode = statusCode;
  }
}

export interface CatalogItem {
  id: string;
  vendor_id: string;
  code: string | null;
  barcode: string | null;
  name: string;
  name_km?: string | null;
  category: string | null;
  packing: string | null;
  pack_size: number | null;
  box_price: number | null;
  retail_price: number | null;
  supply_id: string | null;
  supply_name?: string | null;
  supply_unit?: SupplyUnit | null;
  unit_price?: number | null;
  holds_quantity?: number | null;
  is_main?: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface CatalogRow {
  code: string | null;
  barcode: string | null;
  name: string;
  name_km: string | null;
  category: string | null;
  packing: string | null;
  pack_size: number | null;
  box_price: number | null;
  retail_price: number | null;
}

export interface ImportResult {
  added: number;
  updated: number;
  unchanged: number;
  skipped: Array<{ row: number; reason: string }>;
  dry_run: boolean;
}

const MAX_CATALOG_ROWS = 5000;

const HEADER_ALIASES: Record<keyof CatalogRow, string[]> = {
  code: ['code', 'sku', 'item code', 'product code', 'item no', 'item number', 'ref'],
  barcode: ['barcode', 'bar code', 'ean', 'upc'],
  name: ['name', 'description', 'item', 'product', 'item name', 'product name', 'english name', 'name english', 'name en'],
  name_km: ['khmer name', 'name khmer', 'khmer', 'name km', 'product name khmer', 'ឈ្មោះខ្មែរ', 'ឈ្មោះ'],
  category: ['category', 'group', 'type'],
  packing: ['packing', 'pack', 'packaging'],
  pack_size: ['pack size', 'packs per box', 'units per box', 'qty per box', 'per box', 'box qty', 'units'],
  box_price: ['box price', 'case price', 'your price', 'retailer price usd', 'retailer price', 'wholesale price', 'price', 'cost', 'unit price', 'offer price usd', 'offer price'],
  retail_price: ['retail price usd', 'retail price', 'sell price', 'rrp'],
};

function headerKey(header: string): string {
  return header.toLowerCase().replace(/[_\-()$]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function text(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const out = String(value).trim();
  return out ? out.slice(0, max) : null;
}

function money(value: unknown): number | null {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 10000) / 10000 : null;
}

/** "10 x 20" → 10, "24x330ml" → 24, "12" → 12; a single size like "75cl" or "5kg" is one item (null). */
export function packSizeFromPacking(packing: string | null): number | null {
  if (!packing) return null;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:[x×*]|$)/i.exec(packing);
  if (!match) return null;
  const size = Number(match[1]);
  return size > 0 ? size : null;
}

/** Price of one item: the box price split over the items in it, or the price itself when it is sold singly. */
export function itemPrice(boxPrice: number | null, packSize: number | null): number | null {
  if (boxPrice === null) return null;
  return packSize ? boxPrice / packSize : boxPrice;
}

/** Price columns found in the file (any header with "price" or "cost"), so the buyer can choose their tier. */
export function priceColumnsOf(rows: Array<Record<string, unknown>>): string[] {
  const found = new Set<string>();
  for (const row of rows.slice(0, 50)) {
    for (const [header, value] of Object.entries(row ?? {})) {
      if (/price|cost/i.test(header) && money(value) !== null) found.add(header);
    }
  }
  return [...found];
}

export interface DetectedVendor {
  name: string | null;
  phone: string | null;
  phone_2: string | null;
  telegram: string | null;
  country_code: string | null;
  contact_name: string | null;
  email: string | null;
  address: string | null;
}

const VENDOR_ALIASES: Record<keyof DetectedVendor, string[]> = {
  name: ['vendor', 'vendor name', 'supplier', 'supplier name', 'distributor'],
  phone: ['vendor phone', 'supplier phone', 'phone'],
  phone_2: ['vendor telegram number', 'telegram number', 'telegram phone', 'vendor phone 2', 'supplier phone 2', 'phone 2', 'mobile'],
  telegram: ['vendor telegram', 'supplier telegram', 'telegram', 'telegram username'],
  country_code: ['vendor country code', 'country code', 'dial code'],
  contact_name: ['vendor contact', 'supplier contact', 'contact', 'contact person'],
  email: ['vendor email', 'supplier email', 'email'],
  address: ['vendor address', 'supplier address', 'address'],
};

/** Vendor details carried in the file itself (first non-empty value of each vendor column). */
export function detectVendor(rows: Array<Record<string, unknown>>): DetectedVendor | null {
  const found: DetectedVendor = { name: null, phone: null, phone_2: null, telegram: null, country_code: null, contact_name: null, email: null, address: null };
  for (const row of rows.slice(0, 200)) {
    const byKey = new Map<string, unknown>();
    for (const [header, value] of Object.entries(row ?? {})) byKey.set(headerKey(header), value);
    for (const field of Object.keys(VENDOR_ALIASES) as Array<keyof DetectedVendor>) {
      if (found[field]) continue;
      for (const alias of VENDOR_ALIASES[field]) {
        const value = text(byKey.get(alias), field === 'address' ? 300 : 120);
        if (value) { found[field] = value; break; }
      }
    }
  }
  return found.name ? found : null;
}

/** An existing vendor with the same name or phone as the one in the file. */
export function matchVendor(db: Db, detected: DetectedVendor | null): string | null {
  if (!detected) return null;
  // "+855 12 345 678", "855 12…" and "012 345 678" are the same number.
  const digits = (value: string | null) => (value ?? '').replace(/\D/g, '').replace(/^855/, '').replace(/^0+/, '');
  const vendors = db.prepare('SELECT id, name, phone, phone_2 FROM vendors WHERE deleted_at IS NULL').all() as Array<{ id: string; name: string; phone: string | null; phone_2: string | null }>;
  const byName = vendors.find((v) => detected.name && v.name.trim().toLowerCase() === detected.name.trim().toLowerCase());
  if (byName) return byName.id;
  const phones = [digits(detected.phone), digits(detected.phone_2)].filter((p) => p.length >= 6);
  const byPhone = vendors.find((v) => [digits(v.phone), digits(v.phone_2)].some((p) => p.length >= 6 && phones.includes(p)));
  return byPhone?.id ?? null;
}

/** Maps spreadsheet rows (any common header names) to catalogue rows. */
export function normalizeCatalogRows(rows: Array<Record<string, unknown>>, priceColumn?: string | null): Array<CatalogRow | { error: string }> {
  return rows.map((raw) => {
    const byKey = new Map<string, unknown>();
    for (const [header, value] of Object.entries(raw ?? {})) byKey.set(headerKey(header), value);
    const pick = (field: keyof CatalogRow): unknown => {
      if (field === 'box_price' && priceColumn) return (raw ?? {})[priceColumn];
      for (const alias of HEADER_ALIASES[field]) if (byKey.has(alias) && String(byKey.get(alias) ?? '').trim() !== '') return byKey.get(alias);
      return undefined;
    };
    const name = text(pick('name'), 200);
    if (!name) return { error: 'missing name' };
    const packing = text(pick('packing'), 60);
    const packSize = money(pick('pack_size')) || packSizeFromPacking(packing);
    return {
      code: text(pick('code'), 64),
      barcode: text(pick('barcode'), 64),
      name,
      name_km: text(pick('name_km'), 200),
      category: text(pick('category'), 60),
      packing,
      pack_size: packSize && packSize > 0 ? packSize : null,
      box_price: money(pick('box_price')),
      retail_price: money(pick('retail_price')),
    };
  });
}

function assertVendor(db: Db, vendorId: string): void {
  if (!db.prepare('SELECT 1 FROM vendors WHERE id = ? AND deleted_at IS NULL').get(vendorId)) {
    throw new VendorCatalogError(404, 'Vendor not found');
  }
}

function findExisting(db: Db, vendorId: string, row: CatalogRow): CatalogItem | undefined {
  if (row.code) {
    const byCode = db.prepare('SELECT * FROM vendor_catalog_items WHERE vendor_id = ? AND code = ? COLLATE NOCASE LIMIT 1').get(vendorId, row.code) as CatalogItem | undefined;
    if (byCode) return byCode;
  }
  if (row.barcode) {
    const byBarcode = db.prepare('SELECT * FROM vendor_catalog_items WHERE vendor_id = ? AND barcode = ? LIMIT 1').get(vendorId, row.barcode) as CatalogItem | undefined;
    if (byBarcode) return byBarcode;
  }
  if (!row.code && !row.barcode) {
    return db.prepare('SELECT * FROM vendor_catalog_items WHERE vendor_id = ? AND code IS NULL AND barcode IS NULL AND name = ? COLLATE NOCASE LIMIT 1').get(vendorId, row.name) as CatalogItem | undefined;
  }
  return undefined;
}

type SizeKind = 'volume' | 'weight';

const SIZE_UNITS: Record<string, { kind: SizeKind; factor: number }> = {
  ml: { kind: 'volume', factor: 1 }, cl: { kind: 'volume', factor: 10 }, dl: { kind: 'volume', factor: 100 },
  l: { kind: 'volume', factor: 1000 }, ltr: { kind: 'volume', factor: 1000 }, litre: { kind: 'volume', factor: 1000 }, liter: { kind: 'volume', factor: 1000 },
  g: { kind: 'weight', factor: 1 }, gr: { kind: 'weight', factor: 1 }, kg: { kind: 'weight', factor: 1000 },
};

/** "5L" → 5000 ml, "75cl" → 750 ml, "24 x 330ml" → 7920 ml, "3kg" → 3000 g. Reads packing first, then the name. */
export function parseSize(...texts: Array<string | null | undefined>): { amount: number; kind: SizeKind } | null {
  for (const text of texts) {
    if (!text) continue;
    const match = /(?:(\d+(?:\.\d+)?)\s*[x×*]\s*)?(\d+(?:\.\d+)?)\s*(ml|cl|dl|ltr|litre|liter|l|kg|gr|g)\b/i.exec(text);
    if (!match) continue;
    const unit = SIZE_UNITS[match[3].toLowerCase()];
    const count = match[1] ? Number(match[1]) : 1;
    const amount = Number(match[2]) * unit.factor * count;
    if (amount > 0) return { amount, kind: unit.kind };
  }
  return null;
}

const UNIT_KIND: Record<SupplyUnit, { kind: SizeKind | 'each'; factor: number }> = {
  each: { kind: 'each', factor: 1 }, ml: { kind: 'volume', factor: 1 }, l: { kind: 'volume', factor: 1000 },
  g: { kind: 'weight', factor: 1 }, kg: { kind: 'weight', factor: 1000 },
};

/** How much of the ingredient's own unit one purchase of this listing adds to stock. */
export function holdsFor(item: Pick<CatalogItem, 'pack_size' | 'packing' | 'name'>, baseUnit: SupplyUnit): number | null {
  const target = UNIT_KIND[baseUnit];
  if (target.kind === 'each') return item.pack_size ?? 1;
  const size = parseSize(item.packing, item.name);
  if (!size || size.kind !== target.kind) return null;
  return Math.round((size.amount / target.factor) * 10000) / 10000;
}

/** Suggested ingredient unit for a new ingredient made from this item. */
export function guessBaseUnit(item: Pick<CatalogItem, 'pack_size' | 'packing' | 'name'>): SupplyUnit {
  if (item.pack_size) return 'each';
  const size = parseSize(item.packing, item.name);
  return size?.kind === 'volume' ? 'ml' : size?.kind === 'weight' ? 'g' : 'each';
}

function costPerUnit(item: { box_price: number | null; holds_quantity?: number | null }): number | null {
  return item.box_price !== null && item.holds_quantity ? item.box_price / item.holds_quantity : null;
}

/** supply_vendors keeps one row per vendor: the vendor's cheapest listing for this ingredient. */
export function syncSupplyVendor(db: Db, supplyId: string, vendorId: string): void {
  const listings = db.prepare(`
    SELECT * FROM vendor_catalog_items WHERE supply_id = ? AND vendor_id = ? AND is_active = 1
  `).all(supplyId, vendorId) as CatalogItem[];
  const priced = listings.filter((item) => costPerUnit(item) !== null)
    .sort((a, b) => (costPerUnit(a) as number) - (costPerUnit(b) as number));
  const best = priced[0] ?? listings[0];
  if (!best) return;
  const unitCost = costPerUnit(best);
  const timestamp = now();
  db.prepare(`
    INSERT INTO supply_vendors (id, supply_id, vendor_id, vendor_item_name, vendor_sku, pack_size, pack_label, unit_cost, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (supply_id, vendor_id) DO UPDATE SET
      vendor_item_name = excluded.vendor_item_name,
      vendor_sku = COALESCE(excluded.vendor_sku, supply_vendors.vendor_sku),
      pack_size = COALESCE(excluded.pack_size, supply_vendors.pack_size),
      pack_label = COALESCE(excluded.pack_label, supply_vendors.pack_label),
      unit_cost = COALESCE(excluded.unit_cost, supply_vendors.unit_cost),
      updated_at = excluded.updated_at
  `).run(`sv_${randomBytes(8).toString('hex')}`, supplyId, vendorId, best.name, best.code, best.holds_quantity ?? null,
    best.packing ? best.packing.slice(0, 60) : null, unitCost, timestamp, timestamp);
  db.prepare(`
    UPDATE supplies SET
      barcode = COALESCE(barcode, ?), unit_cost = COALESCE(unit_cost, ?),
      sell_price = COALESCE(sell_price, ?), vendor_id = COALESCE(vendor_id, ?), updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(best.barcode, unitCost, best.retail_price, vendorId, timestamp, supplyId);
  // The ingredient's own SKU is ours and never changes here; the vendor's code
  // stays on that vendor's link (supply_vendors.vendor_sku, written above).
}

/** Adds new items and updates matched ones (by code, then barcode). Never deletes. */
export function importCatalog(db: Db, vendorId: string | null, rows: Array<Record<string, unknown>>, dryRun = false, priceColumn?: string | null): ImportResult {
  if (vendorId === null && !dryRun) throw new VendorCatalogError(400, 'Choose a vendor for this catalogue');
  if (vendorId !== null) assertVendor(db, vendorId);
  if (!Array.isArray(rows) || rows.length === 0) throw new VendorCatalogError(400, 'The file has no rows');
  if (rows.length > MAX_CATALOG_ROWS) throw new VendorCatalogError(400, `A catalogue can have at most ${MAX_CATALOG_ROWS} rows`);
  const result: ImportResult = { added: 0, updated: 0, unchanged: 0, skipped: [], dry_run: dryRun };
  const normalized = normalizeCatalogRows(rows, priceColumn);
  const seen = new Set<string>();
  const apply = () => {
    normalized.forEach((row, index) => {
      if ('error' in row) {
        result.skipped.push({ row: index + 2, reason: row.error });
        return;
      }
      const key = row.code ? `c:${row.code.toLowerCase()}` : row.barcode ? `b:${row.barcode}` : `n:${row.name.toLowerCase()}`;
      if (seen.has(key)) {
        result.skipped.push({ row: index + 2, reason: 'duplicate in file' });
        return;
      }
      seen.add(key);
      const existing = vendorId === null ? undefined : findExisting(db, vendorId, row);
      const timestamp = now();
      if (!existing) {
        result.added += 1;
        if (dryRun) return;
        db.prepare(`
          INSERT INTO vendor_catalog_items (id, vendor_id, code, barcode, name, name_km, category, packing, pack_size, box_price, retail_price, is_active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(`vci_${randomBytes(8).toString('hex')}`, vendorId, row.code, row.barcode, row.name, row.name_km, row.category, row.packing, row.pack_size, row.box_price, row.retail_price, timestamp, timestamp);
        return;
      }
      const next = {
        code: row.code ?? existing.code,
        barcode: row.barcode ?? existing.barcode,
        name: row.name,
        name_km: row.name_km ?? existing.name_km ?? null,
        category: row.category ?? existing.category,
        packing: row.packing ?? existing.packing,
        pack_size: row.pack_size ?? existing.pack_size,
        box_price: row.box_price ?? existing.box_price,
        retail_price: row.retail_price ?? existing.retail_price,
      };
      const changed = (Object.keys(next) as Array<keyof typeof next>).some((field) => next[field] !== existing[field]);
      if (!changed && existing.is_active) {
        result.unchanged += 1;
        return;
      }
      result.updated += 1;
      if (dryRun) return;
      db.prepare(`
        UPDATE vendor_catalog_items SET code = ?, barcode = ?, name = ?, name_km = ?, category = ?, packing = ?, pack_size = ?, box_price = ?, retail_price = ?, is_active = 1, updated_at = ?
        WHERE id = ?
      `).run(next.code, next.barcode, next.name, next.name_km, next.category, next.packing, next.pack_size, next.box_price, next.retail_price, timestamp, existing.id);
      if (vendorId && (next.box_price !== existing.box_price || next.retail_price !== existing.retail_price)) {
        db.prepare(`
          INSERT INTO vendor_price_history (catalog_item_id, vendor_id, old_price, new_price, old_retail_price, new_retail_price, source, changed_at)
          VALUES (?, ?, ?, ?, ?, ?, 'import', ?)
        `).run(existing.id, vendorId, existing.box_price, next.box_price, existing.retail_price, next.retail_price, timestamp);
      }
      if (existing.supply_id && vendorId) syncSupplyVendor(db, existing.supply_id, vendorId);
    });
  };
  if (dryRun) apply();
  else withTxn(apply);
  return result;
}

export function listCatalog(db: Db, vendorId: string, search?: string): CatalogItem[] {
  assertVendor(db, vendorId);
  const term = search ? `%${search.trim()}%` : null;
  const rows = db.prepare(`
    SELECT c.*, s.name AS supply_name, s.base_unit AS supply_unit
    FROM vendor_catalog_items c
    LEFT JOIN supplies s ON s.id = c.supply_id AND s.deleted_at IS NULL
    WHERE c.vendor_id = ?
      AND (? IS NULL OR c.name LIKE ? OR c.name_km LIKE ? OR c.code LIKE ? OR c.barcode LIKE ?)
    ORDER BY c.category COLLATE NOCASE, c.name COLLATE NOCASE
    LIMIT 2000
  `).all(vendorId, term, term, term, term, term) as CatalogItem[];
  const photos = photoVersions(db, 'catalog');
  return rows.map((row) => {
    const unit = itemPrice(row.box_price, row.pack_size);
    return { ...row, unit_price: unit === null ? null : Math.round(unit * 10000) / 10000, photo_v: photos.get(row.id) ?? null };
  });
}

function getItem(db: Db, vendorId: string, itemId: string): CatalogItem {
  const item = db.prepare('SELECT * FROM vendor_catalog_items WHERE id = ? AND vendor_id = ?').get(itemId, vendorId) as CatalogItem | undefined;
  if (!item) throw new VendorCatalogError(404, 'Catalogue item not found');
  return item;
}

function positive(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new VendorCatalogError(400, `${field} must be greater than zero`);
  return Math.round(parsed * 10000) / 10000;
}

function setMain(db: Db, supplyId: string, itemId: string, vendorId: string): void {
  db.prepare('UPDATE vendor_catalog_items SET is_main = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE supply_id = ?').run(itemId, supplyId);
  db.prepare('UPDATE supplies SET vendor_id = ?, updated_at = ? WHERE id = ?').run(vendorId, now(), supplyId);
}

/** Links a catalogue item to an existing ingredient, or adds it as a new ingredient. */
export function linkCatalogItem(
  db: Db,
  vendorId: string,
  itemId: string,
  options: { supplyId?: string | null; create?: boolean; holds?: unknown; baseUnit?: unknown; actorUserId?: string },
): CatalogItem {
  assertVendor(db, vendorId);
  const item = getItem(db, vendorId, itemId);
  return withTxn(() => {
    let supplyId: string;
    let baseUnit: SupplyUnit;
    if (options.create) {
      const wantedUnit = typeof options.baseUnit === 'string' && options.baseUnit in UNIT_KIND ? options.baseUnit as SupplyUnit : guessBaseUnit(item);
      const holds = positive(options.holds, 'holds') ?? holdsFor(item, wantedUnit);
      const unitCost = costPerUnit({ box_price: item.box_price, holds_quantity: holds });
      const supply = createSupply(db, {
        name: item.name,
        nameKm: item.name_km ?? null,
        baseUnit: wantedUnit,
        unitCost,
        packSize: holds,
        packLabel: item.packing ? item.packing.slice(0, 60) : null,
        vendorId,
        barcode: item.barcode,
        sellPrice: item.retail_price,
        actorUserId: options.actorUserId,
      });
      supplyId = supply.id;
      baseUnit = wantedUnit;
    } else {
      const wanted = String(options.supplyId ?? '').trim();
      if (!wanted) throw new VendorCatalogError(400, 'Choose an ingredient to link');
      const supply = getSupply(db, wanted);
      supplyId = supply.id;
      baseUnit = supply.base_unit;
    }
    const holds = positive(options.holds, 'holds') ?? holdsFor(item, baseUnit);
    const firstListing = !db.prepare('SELECT 1 FROM vendor_catalog_items WHERE supply_id = ? AND id != ? LIMIT 1').get(supplyId, item.id);
    db.prepare('UPDATE vendor_catalog_items SET supply_id = ?, holds_quantity = ?, updated_at = ? WHERE id = ?').run(supplyId, holds, now(), item.id);
    shareCatalogPhotoWithSupply(db, item.id, supplyId);
    if (firstListing) setMain(db, supplyId, item.id, vendorId);
    syncSupplyVendor(db, supplyId, vendorId);
    return listCatalog(db, vendorId).find((row) => row.id === item.id) ?? getItem(db, vendorId, item.id);
  });
}

/** Links several items at once (accepted suggestions). Each link stands on its own. */
export function linkMany(
  db: Db,
  vendorId: string,
  links: Array<{ itemId?: unknown; supplyId?: unknown; create?: unknown }>,
  actorUserId?: string,
): { linked: number; failed: Array<{ item_id: string; reason: string }> } {
  if (!Array.isArray(links) || links.length === 0) throw new VendorCatalogError(400, 'Nothing to link');
  if (links.length > 500) throw new VendorCatalogError(400, 'Link at most 500 items at once');
  const result = { linked: 0, failed: [] as Array<{ item_id: string; reason: string }> };
  for (const link of links) {
    const itemId = String(link.itemId ?? '');
    try {
      linkCatalogItem(db, vendorId, itemId, { supplyId: link.supplyId as string | null, create: link.create === true, actorUserId });
      result.linked += 1;
    } catch (error) {
      result.failed.push({ item_id: itemId, reason: error instanceof Error ? error.message : 'failed' });
    }
  }
  return result;
}

/** Changes how much a listing holds, or makes it the ingredient's main listing. */
export function updateListing(db: Db, vendorId: string, itemId: string, input: { holds?: unknown; isMain?: unknown }): CatalogItem {
  const item = getItem(db, vendorId, itemId);
  if (!item.supply_id) throw new VendorCatalogError(400, 'Link this item to an ingredient first');
  const supplyId = item.supply_id;
  withTxn(() => {
    if (input.holds !== undefined) {
      db.prepare('UPDATE vendor_catalog_items SET holds_quantity = ?, updated_at = ? WHERE id = ?').run(positive(input.holds, 'holds'), now(), item.id);
    }
    if (input.isMain === true) setMain(db, supplyId, item.id, vendorId);
    syncSupplyVendor(db, supplyId, vendorId);
  });
  return getItem(db, vendorId, item.id);
}

export function unlinkCatalogItem(db: Db, vendorId: string, itemId: string): CatalogItem {
  const item = getItem(db, vendorId, itemId);
  withTxn(() => {
    db.prepare('UPDATE vendor_catalog_items SET supply_id = NULL, is_main = 0, updated_at = ? WHERE id = ?').run(now(), item.id);
    if (item.supply_id) syncSupplyVendor(db, item.supply_id, vendorId);
  });
  return getItem(db, vendorId, item.id);
}

export interface SupplyListing extends CatalogItem {
  vendor_name: string | null;
  cost_per_unit: number | null;
  is_cheapest: number;
}

/** Every listing linked to one ingredient, across vendors, with cost per ingredient unit. */
export function listingsForSupply(db: Db, supplyId: string): SupplyListing[] {
  getSupply(db, supplyId);
  const rows = db.prepare(`
    SELECT c.*, v.name AS vendor_name FROM vendor_catalog_items c
    LEFT JOIN vendors v ON v.id = c.vendor_id
    WHERE c.supply_id = ? AND c.is_active = 1
    ORDER BY c.is_main DESC, v.name COLLATE NOCASE, c.name COLLATE NOCASE
  `).all(supplyId) as Array<CatalogItem & { vendor_name: string | null }>;
  const withCost = rows.map((row) => {
    const cost = costPerUnit(row);
    return { ...row, cost_per_unit: cost === null ? null : Math.round(cost * 1000000) / 1000000, is_cheapest: 0 };
  });
  const cheapest = withCost.filter((row) => row.cost_per_unit !== null).sort((a, b) => (a.cost_per_unit as number) - (b.cost_per_unit as number))[0];
  if (cheapest && withCost.filter((row) => row.cost_per_unit !== null).length > 1) cheapest.is_cheapest = 1;
  return withCost;
}

const STOP_WORDS = new Set(['the', 'of', 'and', 'can', 'cans', 'bottle', 'btl', 'jar', 'pet', 'tin', 'box', 'pack', 'net', 'x', 'pcs', 'pc']);

function nameTokens(name: string): Set<string> {
  const cleaned = name.toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\d+(?:[.,/]\d+)?\s*(?:ml|cl|dl|ltr|l|kg|gr|g|oz|%|gallon)?/g, ' ')
    .replace(/[^\p{L}\s]/gu, ' ');
  return new Set(cleaned.split(/\s+/).filter((word) => word.length > 1 && !STOP_WORDS.has(word)));
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

export interface LinkSuggestion {
  item_id: string;
  item_name: string;
  item_name_km?: string | null;
  item_code: string | null;
  kind: 'sure' | 'check' | 'new';
  reason: string;
  supply_id: string | null;
  supply_name: string | null;
  score: number;
}

/** Suggests an ingredient for every unlinked catalogue item. Nothing is linked until accepted. */
export function suggestLinks(db: Db, vendorId: string): LinkSuggestion[] {
  assertVendor(db, vendorId);
  const items = db.prepare('SELECT * FROM vendor_catalog_items WHERE vendor_id = ? AND supply_id IS NULL AND is_active = 1 ORDER BY name COLLATE NOCASE')
    .all(vendorId) as CatalogItem[];
  const supplies = db.prepare('SELECT id, name, sku, barcode FROM supplies WHERE deleted_at IS NULL')
    .all() as Array<{ id: string; name: string; sku: string | null; barcode: string | null }>;
  const supplyTokens = supplies.map((supply) => ({ supply, tokens: nameTokens(supply.name) }));
  // This vendor's own codes we already linked to an ingredient (kept on the vendor link, not in our SKU).
  const vendorCodes = new Map<string, string>();
  for (const row of db.prepare(`
    SELECT sv.vendor_sku, sv.supply_id FROM supply_vendors sv JOIN supplies s ON s.id = sv.supply_id AND s.deleted_at IS NULL
    WHERE sv.vendor_id = ? AND sv.vendor_sku IS NOT NULL AND sv.vendor_sku != ''
  `).all(vendorId) as Array<{ vendor_sku: string; supply_id: string }>) vendorCodes.set(row.vendor_sku.toLowerCase(), row.supply_id);
  return items.map((item): LinkSuggestion => {
    const base = { item_id: item.id, item_name: item.name, item_name_km: item.name_km ?? null, item_code: item.code };
    const byBarcode = item.barcode ? supplies.find((supply) => supply.barcode && supply.barcode === item.barcode) : undefined;
    if (byBarcode) return { ...base, kind: 'sure', reason: 'barcode', supply_id: byBarcode.id, supply_name: byBarcode.name, score: 1 };
    const linkedBefore = item.code ? supplies.find((supply) => supply.id === vendorCodes.get(item.code!.toLowerCase())) : undefined;
    if (linkedBefore) return { ...base, kind: 'sure', reason: 'vendor code', supply_id: linkedBefore.id, supply_name: linkedBefore.name, score: 1 };
    // Our SKU and a vendor's code are separate lists, so an equal code is only a hint to check.
    const sameCode = item.code ? supplies.find((supply) => supply.sku && supply.sku.toLowerCase() === item.code!.toLowerCase()) : undefined;
    if (sameCode) return { ...base, kind: 'check', reason: 'same code as our SKU', supply_id: sameCode.id, supply_name: sameCode.name, score: 0.9 };
    const tokens = nameTokens(item.name);
    let best: { supply: typeof supplies[number]; score: number } | null = null;
    for (const candidate of supplyTokens) {
      const score = similarity(tokens, candidate.tokens);
      if (score > (best?.score ?? 0)) best = { supply: candidate.supply, score };
    }
    if (best && best.score >= 0.5) {
      return { ...base, kind: 'check', reason: 'name', supply_id: best.supply.id, supply_name: best.supply.name, score: Math.round(best.score * 100) / 100 };
    }
    return { ...base, kind: 'new', reason: 'no match', supply_id: null, supply_name: null, score: 0 };
  });
}

/** Asks the AI (only when pressed) which ingredient a catalogue item is. Read-only. */
export async function aiSuggestLink(db: Db, vendorId: string, itemId: string, fetchImpl: typeof fetch = fetch): Promise<LinkSuggestion> {
  const item = getItem(db, vendorId, itemId);
  const apiKey = process.env.GOOGLE_AI_API_KEY?.trim();
  if (!apiKey) throw new VendorCatalogError(503, 'AI is not set up: GOOGLE_AI_API_KEY is missing on the server');
  const supplies = db.prepare('SELECT id, name, name_km FROM supplies WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE LIMIT 400')
    .all() as Array<{ id: string; name: string; name_km: string | null }>;
  if (supplies.length === 0) return { item_id: item.id, item_name: item.name, item_name_km: item.name_km ?? null, item_code: item.code, kind: 'new', reason: 'no ingredients yet', supply_id: null, supply_name: null, score: 0 };
  const list = supplies.map((supply, index) => `${index + 1}. ${supply.name}${supply.name_km ? ` (${supply.name_km})` : ''}`).join('\n');
  const prompt = `A restaurant buys this product from a supplier: "${item.name}"${item.packing ? ` (${item.packing})` : ''}${item.category ? `, category ${item.category}` : ''}.\n`
    + `Which of the restaurant's ingredients below is the same product (any size or brand wording)? Answer 0 if none is the same product.\n${list}`;
  const model = (process.env.GOOGLE_AI_MODEL?.trim() || 'gemini-2.5-flash').replace(/[^a-zA-Z0-9._-]/g, '');
  let answer: { item?: unknown; sure?: unknown } = {};
  try {
    const response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { item: { type: 'INTEGER' }, sure: { type: 'BOOLEAN' } }, required: ['item'] },
        },
      }),
    });
    if (!response.ok) throw new Error(`AI answered ${response.status}`);
    const data = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    answer = JSON.parse(data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}');
  } catch {
    throw new VendorCatalogError(502, 'Could not get an answer from the AI. Try again or choose by hand');
  }
  const index = Number(answer.item);
  const supply = Number.isInteger(index) && index >= 1 && index <= supplies.length ? supplies[index - 1] : null;
  const base = { item_id: item.id, item_name: item.name, item_name_km: item.name_km ?? null, item_code: item.code };
  return supply
    ? { ...base, kind: 'check', reason: 'AI', supply_id: supply.id, supply_name: supply.name, score: answer.sure === true ? 0.9 : 0.6 }
    : { ...base, kind: 'new', reason: 'AI found no match', supply_id: null, supply_name: null, score: 0 };
}

/** Reads the first worksheet of an .xlsx file into header-keyed rows. */
export async function rowsFromXlsx(base64: string): Promise<Array<Record<string, unknown>>> {
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0) throw new VendorCatalogError(400, 'The file is empty');
  if (buffer.length > 8 * 1024 * 1024) throw new VendorCatalogError(400, 'The file is too large (8 MB max)');
  const ExcelJS = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new VendorCatalogError(400, 'Could not read this Excel file. Save it as .xlsx or CSV and try again.');
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new VendorCatalogError(400, 'The Excel file has no sheets');
  const cellText = (value: unknown): string => {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') {
      const v = value as { text?: unknown; result?: unknown; richText?: Array<{ text: string }> };
      if (Array.isArray(v.richText)) return v.richText.map((part) => part.text).join('');
      if (v.result !== undefined) return String(v.result);
      if (v.text !== undefined) return String(v.text);
    }
    return String(value);
  };
  const headers: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = (row.values as unknown[]).slice(1).map(cellText);
    if (rowNumber === 1 || headers.length === 0) {
      values.forEach((value, index) => { headers[index] = value.trim(); });
      return;
    }
    const record: Record<string, unknown> = {};
    headers.forEach((header, index) => { if (header) record[header] = values[index] ?? ''; });
    if (Object.values(record).some((value) => String(value).trim() !== '')) rows.push(record);
  });
  return rows;
}
