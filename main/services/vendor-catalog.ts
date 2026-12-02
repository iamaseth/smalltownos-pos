import { randomBytes } from 'crypto';
import { getDatabase, now, withTxn } from '../db';
import { createSupply, getSupply } from './supplies';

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
  category: string | null;
  packing: string | null;
  pack_size: number | null;
  box_price: number | null;
  retail_price: number | null;
  supply_id: string | null;
  supply_name?: string | null;
  unit_price?: number | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface CatalogRow {
  code: string | null;
  barcode: string | null;
  name: string;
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
  name: ['name', 'description', 'item', 'product', 'item name', 'product name'],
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

/** Maps spreadsheet rows (any common header names) to catalogue rows. */
export function normalizeCatalogRows(rows: Array<Record<string, unknown>>): Array<CatalogRow | { error: string }> {
  return rows.map((raw) => {
    const byKey = new Map<string, unknown>();
    for (const [header, value] of Object.entries(raw ?? {})) byKey.set(headerKey(header), value);
    const pick = (field: keyof CatalogRow): unknown => {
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

/** Keeps a linked ingredient's vendor price in step with the catalogue box price. */
function syncSupplyVendor(db: Db, item: CatalogItem): void {
  if (!item.supply_id) return;
  const unitCost = itemPrice(item.box_price, item.pack_size);
  const timestamp = now();
  db.prepare(`
    INSERT INTO supply_vendors (id, supply_id, vendor_id, vendor_item_name, vendor_sku, pack_size, pack_label, unit_cost, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'box', ?, ?, ?)
    ON CONFLICT (supply_id, vendor_id) DO UPDATE SET
      vendor_item_name = excluded.vendor_item_name,
      vendor_sku = COALESCE(excluded.vendor_sku, supply_vendors.vendor_sku),
      pack_size = COALESCE(excluded.pack_size, supply_vendors.pack_size),
      unit_cost = COALESCE(excluded.unit_cost, supply_vendors.unit_cost),
      updated_at = excluded.updated_at
  `).run(`sv_${randomBytes(8).toString('hex')}`, item.supply_id, item.vendor_id, item.name, item.code, item.pack_size, unitCost, timestamp, timestamp);
  db.prepare(`
    UPDATE supplies SET
      sku = COALESCE(sku, ?), barcode = COALESCE(barcode, ?),
      unit_cost = COALESCE(unit_cost, ?), pack_size = COALESCE(pack_size, ?), pack_label = COALESCE(pack_label, 'box'),
      sell_price = COALESCE(sell_price, ?), vendor_id = COALESCE(vendor_id, ?), updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(item.code, item.barcode, unitCost, item.pack_size, item.retail_price, item.vendor_id, timestamp, item.supply_id);
}

/** Adds new items and updates matched ones (by code, then barcode). Never deletes. */
export function importCatalog(db: Db, vendorId: string, rows: Array<Record<string, unknown>>, dryRun = false): ImportResult {
  assertVendor(db, vendorId);
  if (!Array.isArray(rows) || rows.length === 0) throw new VendorCatalogError(400, 'The file has no rows');
  if (rows.length > MAX_CATALOG_ROWS) throw new VendorCatalogError(400, `A catalogue can have at most ${MAX_CATALOG_ROWS} rows`);
  const result: ImportResult = { added: 0, updated: 0, unchanged: 0, skipped: [], dry_run: dryRun };
  const normalized = normalizeCatalogRows(rows);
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
      const existing = findExisting(db, vendorId, row);
      const timestamp = now();
      if (!existing) {
        result.added += 1;
        if (dryRun) return;
        db.prepare(`
          INSERT INTO vendor_catalog_items (id, vendor_id, code, barcode, name, category, packing, pack_size, box_price, retail_price, is_active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(`vci_${randomBytes(8).toString('hex')}`, vendorId, row.code, row.barcode, row.name, row.category, row.packing, row.pack_size, row.box_price, row.retail_price, timestamp, timestamp);
        return;
      }
      const next = {
        code: row.code ?? existing.code,
        barcode: row.barcode ?? existing.barcode,
        name: row.name,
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
        UPDATE vendor_catalog_items SET code = ?, barcode = ?, name = ?, category = ?, packing = ?, pack_size = ?, box_price = ?, retail_price = ?, is_active = 1, updated_at = ?
        WHERE id = ?
      `).run(next.code, next.barcode, next.name, next.category, next.packing, next.pack_size, next.box_price, next.retail_price, timestamp, existing.id);
      syncSupplyVendor(db, { ...existing, ...next });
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
    SELECT c.*, s.name AS supply_name
    FROM vendor_catalog_items c
    LEFT JOIN supplies s ON s.id = c.supply_id AND s.deleted_at IS NULL
    WHERE c.vendor_id = ?
      AND (? IS NULL OR c.name LIKE ? OR c.code LIKE ? OR c.barcode LIKE ?)
    ORDER BY c.category COLLATE NOCASE, c.name COLLATE NOCASE
    LIMIT 2000
  `).all(vendorId, term, term, term, term) as CatalogItem[];
  return rows.map((row) => {
    const unit = itemPrice(row.box_price, row.pack_size);
    return { ...row, unit_price: unit === null ? null : Math.round(unit * 10000) / 10000 };
  });
}

function getItem(db: Db, vendorId: string, itemId: string): CatalogItem {
  const item = db.prepare('SELECT * FROM vendor_catalog_items WHERE id = ? AND vendor_id = ?').get(itemId, vendorId) as CatalogItem | undefined;
  if (!item) throw new VendorCatalogError(404, 'Catalogue item not found');
  return item;
}

/** Links a catalogue item to an existing ingredient, or adds it as a new ingredient. */
export function linkCatalogItem(
  db: Db,
  vendorId: string,
  itemId: string,
  options: { supplyId?: string | null; create?: boolean; actorUserId?: string },
): CatalogItem {
  assertVendor(db, vendorId);
  const item = getItem(db, vendorId, itemId);
  return withTxn(() => {
    let supplyId: string;
    if (options.create) {
      const unitCost = itemPrice(item.box_price, item.pack_size);
      const supply = createSupply(db, {
        name: item.name,
        baseUnit: 'each',
        unitCost,
        packSize: item.pack_size,
        packLabel: item.pack_size ? 'box' : null,
        vendorId,
        sku: item.code,
        barcode: item.barcode,
        sellPrice: item.retail_price,
        actorUserId: options.actorUserId,
      });
      supplyId = supply.id;
    } else {
      const wanted = String(options.supplyId ?? '').trim();
      if (!wanted) throw new VendorCatalogError(400, 'Choose an ingredient to link');
      supplyId = getSupply(db, wanted).id;
    }
    db.prepare('UPDATE vendor_catalog_items SET supply_id = ?, updated_at = ? WHERE id = ?').run(supplyId, now(), item.id);
    const linked = getItem(db, vendorId, item.id);
    syncSupplyVendor(db, linked);
    return listCatalog(db, vendorId).find((row) => row.id === item.id) ?? linked;
  });
}

export function unlinkCatalogItem(db: Db, vendorId: string, itemId: string): CatalogItem {
  const item = getItem(db, vendorId, itemId);
  db.prepare('UPDATE vendor_catalog_items SET supply_id = NULL, updated_at = ? WHERE id = ?').run(now(), item.id);
  return getItem(db, vendorId, item.id);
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
