import { supplyCostInUse } from './supply-cost';
import { photoVersions } from './item-photos';
import { nextSupplyProductNumber } from '../lib/supply-product-number';
import { randomBytes } from 'crypto';
import { getDatabase, now, withTxn } from '../db';
import {
  SupplyUnit,
  assertSupplyUnit,
  convertQuantity,
  parseImportUnit,
  roundQuantity,
} from './units';

export type SupplyMovementType = 'receive' | 'count' | 'adjustment' | 'waste' | 'recipe_depletion' | 'recipe_restore';

export class SupplyServiceError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'SupplyServiceError';
    this.statusCode = statusCode;
  }
}

export interface SupplyRecord {
  id: string;
  name: string;
  name_km: string | null;
  base_unit: SupplyUnit;
  stock_quantity: number;
  low_stock_threshold: number | null;
  unit_cost: number | null;
  pack_size: number | null;
  pack_label: string | null;
  pour_size: number | null;
  order_up_to: number | null;
  vendor_id: string | null;
  group_name: string | null;
  ingredient_only: number;
  product_number: string | null;
  sku?: string | null;
  barcode?: string | null;
  sell_price?: number | null;
  is_active: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  is_low_stock?: number;
  vendors?: SupplyVendorRecord[];
  current_unit_cost?: number | null;
  next_unit_cost?: number | null;
}

export interface SupplyCostingInput {
  unitCost?: number | null;
  packSize?: number | null;
  packLabel?: string | null;
  pourSize?: number | null;
  orderUpTo?: number | null;
  vendorId?: string | null;
  groupName?: string | null;
  sku?: string | null;
  barcode?: string | null;
  sellPrice?: number | null;
}

export interface SupplyMovement {
  id: number;
  supply_id: string;
  supply_name: string | null;
  quantity_delta: number;
  movement_type: SupplyMovementType;
  unit: SupplyUnit;
  stock_after: number;
  unit_cost: number | null;
  reason: string | null;
  actor_user_id: string;
  actor_name: string | null;
  reference_type: string | null;
  reference_id: string | null;
  created_at: string;
}

export interface SupplyVendorRecord {
  id: string;
  supply_id: string;
  vendor_id: string;
  vendor_name: string | null;
  vendor_item_name: string | null;
  vendor_sku: string | null;
  notes: string | null;
  pack_size: number | null;
  pack_label: string | null;
  unit_cost: number | null;
  is_preferred: number;
}

export interface SupplyVendorInput {
  vendorId: string;
  vendorItemName?: string | null;
  vendorSku?: string | null;
  notes?: string | null;
  packSize?: number | null;
  packLabel?: string | null;
  packPrice?: number | null;
  isPreferred?: boolean;
}

export interface CreateSupplyInput extends SupplyCostingInput {
  id?: string;
  name: string;
  nameKm?: string | null;
  baseUnit: string;
  stockQuantity?: number;
  lowStockThreshold?: number | null;
  isActive?: boolean;
  ingredientOnly?: boolean;
  actorUserId?: string;
}

export interface RecordMovementInput {
  supplyId: string;
  movementType: 'receive' | 'count' | 'adjustment' | 'waste';
  quantity: number;
  unit?: string;
  reason?: string | null;
  actorUserId: string;
  referenceType?: string | null;
  referenceId?: string | number | null;
  createdAt?: string;
}

function newId(): string {
  return `sup_${randomBytes(12).toString('hex')}`;
}

function assertReason(input: RecordMovementInput): string | null {
  const reason = input.reason === undefined || input.reason === null ? null : String(input.reason).trim();
  if ((input.movementType === 'adjustment' || input.movementType === 'waste') && !reason) {
    throw new SupplyServiceError(400, 'reason is required for adjustment and waste movements');
  }
  if (reason && reason.length > 500) {
    throw new SupplyServiceError(400, 'reason is too long');
  }
  return reason || null;
}

function normalizeQuantity(value: unknown, field = 'quantity'): number {
  const quantity = typeof value === 'string' ? Number(value) : value;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    throw new SupplyServiceError(400, `${field} must be a finite number`);
  }
  return quantity;
}

function optionalNonNegative(value: unknown, field: string, mustBePositive = false): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const parsed = normalizeQuantity(value, field);
  if (parsed < 0 || (mustBePositive && parsed === 0)) {
    throw new SupplyServiceError(400, `${field} must be ${mustBePositive ? 'greater than zero' : 'non-negative'}`);
  }
  return roundQuantity(parsed);
}

function normalizeKhmerName(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (text.length > 200) throw new SupplyServiceError(400, 'name_km is too long');
  return text;
}

function resolveCosting(
  input: SupplyCostingInput,
  current: Partial<SupplyRecord> | null,
): {
  unit_cost: number | null;
  pack_size: number | null;
  pack_label: string | null;
  pour_size: number | null;
  order_up_to: number | null;
  vendor_id: string | null;
  group_name: string | null;
  sku: string | null;
  barcode: string | null;
  sell_price: number | null;
} {
  const pick = <T>(next: T | undefined, existing: T | null | undefined): T | null =>
    next === undefined ? (existing ?? null) : next;
  const packLabel = input.packLabel === undefined
    ? (current?.pack_label ?? null)
    : (input.packLabel === null || String(input.packLabel).trim() === '' ? null : String(input.packLabel).trim().slice(0, 60));
  const vendorId = input.vendorId === undefined
    ? (current?.vendor_id ?? null)
    : (input.vendorId === null || String(input.vendorId).trim() === '' ? null : String(input.vendorId).trim());
  const groupName = input.groupName === undefined
    ? (current?.group_name ?? null)
    : (input.groupName === null || String(input.groupName).trim() === '' ? null : String(input.groupName).trim().slice(0, 60));
  const code = (value: unknown, field: string, existing: string | null | undefined): string | null => {
    if (value === undefined) return existing ?? null;
    if (value === null) return null;
    const text = String(value).trim();
    if (text.length > 64) throw new SupplyServiceError(400, `${field} is too long`);
    return text || null;
  };
  return {
    sku: code(input.sku, 'sku', current?.sku),
    barcode: code(input.barcode, 'barcode', current?.barcode),
    sell_price: pick(optionalNonNegative(input.sellPrice, 'sell_price'), current?.sell_price),
    group_name: groupName,
    unit_cost: pick(optionalNonNegative(input.unitCost, 'unit_cost'), current?.unit_cost),
    pack_size: pick(optionalNonNegative(input.packSize, 'pack_size', true), current?.pack_size),
    pack_label: packLabel,
    pour_size: pick(optionalNonNegative(input.pourSize, 'pour_size', true), current?.pour_size),
    order_up_to: pick(optionalNonNegative(input.orderUpTo, 'order_up_to'), current?.order_up_to),
    vendor_id: vendorId,
  };
}

function vendorRowsFor(db: ReturnType<typeof getDatabase>, supplyIds: string[]): Map<string, SupplyVendorRecord[]> {
  const map = new Map<string, SupplyVendorRecord[]>();
  if (supplyIds.length === 0) return map;
  const rows = db.prepare(`
    SELECT sv.id, sv.supply_id, sv.vendor_id, v.name AS vendor_name, sv.vendor_item_name, sv.vendor_sku, sv.notes, sv.pack_size, sv.pack_label, sv.unit_cost,
      CASE WHEN s.vendor_id = sv.vendor_id THEN 1 ELSE 0 END AS is_preferred
    FROM supply_vendors sv
    JOIN supplies s ON s.id = sv.supply_id
    LEFT JOIN vendors v ON v.id = sv.vendor_id
    WHERE s.deleted_at IS NULL AND (v.id IS NULL OR v.deleted_at IS NULL)
    ORDER BY is_preferred DESC, v.name COLLATE NOCASE
  `).all() as SupplyVendorRecord[];
  const wanted = new Set(supplyIds);
  for (const row of rows) {
    if (!wanted.has(row.supply_id)) continue;
    const list = map.get(row.supply_id) ?? [];
    list.push(row);
    map.set(row.supply_id, list);
  }
  return map;
}

export function listSupplyVendors(db: ReturnType<typeof getDatabase>, supplyId: string): SupplyVendorRecord[] {
  getSupply(db, supplyId);
  return vendorRowsFor(db, [supplyId]).get(supplyId) ?? [];
}

/** Makes sure the supply's main vendor has a row, copying the supply's pack and cost the first time. */
function ensurePreferredVendorRow(db: ReturnType<typeof getDatabase>, supplyId: string): void {
  const supply = db.prepare('SELECT id, vendor_id, pack_size, pack_label, unit_cost FROM supplies WHERE id = ?').get(supplyId) as
    Pick<SupplyRecord, 'id' | 'vendor_id' | 'pack_size' | 'pack_label' | 'unit_cost'> | undefined;
  if (!supply?.vendor_id) return;
  const timestamp = now();
  db.prepare(`
    INSERT OR IGNORE INTO supply_vendors (id, supply_id, vendor_id, pack_size, pack_label, unit_cost, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`sv_${randomBytes(8).toString('hex')}`, supply.id, supply.vendor_id, supply.pack_size, supply.pack_label, supply.unit_cost, timestamp, timestamp);
}

export function setSupplyVendors(
  db: ReturnType<typeof getDatabase>,
  supplyId: string,
  entries: SupplyVendorInput[],
): SupplyVendorRecord[] {
  const supply = getSupply(db, supplyId);
  if (!Array.isArray(entries)) throw new SupplyServiceError(400, 'vendors must be a list');
  if (entries.length > 20) throw new SupplyServiceError(400, 'too many vendors for one supply');
  const seen = new Set<string>();
  const clean = entries.map((entry) => {
    const vendorId = String(entry?.vendorId ?? '').trim();
    if (!vendorId) throw new SupplyServiceError(400, 'vendor_id is required');
    if (seen.has(vendorId)) throw new SupplyServiceError(400, 'duplicate vendor for this supply');
    seen.add(vendorId);
    assertVendorExists(db, vendorId);
    const itemName = entry.vendorItemName === undefined || entry.vendorItemName === null ? '' : String(entry.vendorItemName).trim();
    if (itemName.length > 200) throw new SupplyServiceError(400, 'vendor item name is too long');
    const vendorSku = entry.vendorSku === undefined || entry.vendorSku === null ? '' : String(entry.vendorSku).trim();
    if (vendorSku.length > 100) throw new SupplyServiceError(400, 'vendor sku is too long');
    const notes = entry.notes === undefined || entry.notes === null ? '' : String(entry.notes).trim();
    if (notes.length > 500) throw new SupplyServiceError(400, 'notes are too long');
    const packSize = optionalNonNegative(entry.packSize, 'pack_size', true) ?? null;
    const packPrice = optionalNonNegative(entry.packPrice, 'pack_price') ?? null;
    const packLabel = entry.packLabel === undefined || entry.packLabel === null || String(entry.packLabel).trim() === ''
      ? null
      : String(entry.packLabel).trim().slice(0, 60);
    const unitCost = packPrice !== null && packSize !== null ? packPrice / packSize : null;
    return { vendorId, itemName: itemName || null, vendorSku: vendorSku || null, notes: notes || null, packSize, packLabel, unitCost, preferred: entry.isPreferred === true };
  });
  const preferredId = (clean.find((entry) => entry.preferred) ?? clean[0])?.vendorId ?? null;

  withTxn(() => {
    const timestamp = now();
    const keep = new Set(clean.map((entry) => entry.vendorId));
    const existing = db.prepare('SELECT vendor_id FROM supply_vendors WHERE supply_id = ?').all(supplyId) as Array<{ vendor_id: string }>;
    for (const row of existing) {
      if (!keep.has(row.vendor_id)) db.prepare('DELETE FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').run(supplyId, row.vendor_id);
    }
    for (const entry of clean) {
      db.prepare(`
        INSERT INTO supply_vendors (id, supply_id, vendor_id, vendor_item_name, vendor_sku, notes, pack_size, pack_label, unit_cost, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (supply_id, vendor_id) DO UPDATE SET
          vendor_item_name = excluded.vendor_item_name, vendor_sku = excluded.vendor_sku, notes = excluded.notes, pack_size = excluded.pack_size, pack_label = excluded.pack_label,
          unit_cost = excluded.unit_cost, updated_at = excluded.updated_at
      `).run(`sv_${randomBytes(8).toString('hex')}`, supplyId, entry.vendorId, entry.itemName, entry.vendorSku, entry.notes, entry.packSize, entry.packLabel, entry.unitCost, timestamp, timestamp);
    }
    const preferred = clean.find((entry) => entry.vendorId === preferredId);
    db.prepare(`
      UPDATE supplies SET vendor_id = ?,
        unit_cost = COALESCE(unit_cost, ?), pack_size = COALESCE(pack_size, ?), pack_label = COALESCE(pack_label, ?),
        updated_at = ?
      WHERE id = ?
    `).run(preferredId, preferred?.unitCost ?? null, preferred?.packSize ?? null, preferred?.packLabel ?? null, timestamp, supply.id);
  });
  return vendorRowsFor(db, [supplyId]).get(supplyId) ?? [];
}

function canonicalGroupName(db: ReturnType<typeof getDatabase>, groupName: string | null, excludeId: string | null): string | null {
  if (groupName === null) return null;
  const existing = db.prepare(`
    SELECT group_name FROM supplies
    WHERE deleted_at IS NULL AND group_name = ? COLLATE NOCASE AND id != ?
    ORDER BY created_at, id LIMIT 1
  `).get(groupName, excludeId ?? '') as { group_name: string } | undefined;
  return existing?.group_name ?? groupName;
}

function assertGroupUnit(
  db: ReturnType<typeof getDatabase>,
  groupName: string | null,
  baseUnit: SupplyUnit,
  excludeId: string | null,
): void {
  if (groupName === null) return;
  const other = db.prepare(`
    SELECT name, base_unit FROM supplies
    WHERE deleted_at IS NULL AND group_name = ? COLLATE NOCASE AND id != ? AND base_unit != ?
    LIMIT 1
  `).get(groupName, excludeId ?? '', baseUnit) as { name: string; base_unit: SupplyUnit } | undefined;
  if (other) {
    throw new SupplyServiceError(400, `group ${groupName} already uses ${other.base_unit} (${other.name}); every item in a group must use the same unit`);
  }
}

function assertVendorExists(db: ReturnType<typeof getDatabase>, vendorId: string | null): void {
  if (vendorId === null) return;
  const vendor = db.prepare('SELECT 1 FROM vendors WHERE id = ? AND deleted_at IS NULL').get(vendorId);
  if (!vendor) throw new SupplyServiceError(400, 'vendor_id does not match a vendor');
}

export function getSupply(db: ReturnType<typeof getDatabase>, id: string): SupplyRecord {
  const row = db.prepare('SELECT * FROM supplies WHERE id = ? AND deleted_at IS NULL').get(id) as SupplyRecord | undefined;
  if (!row) throw new SupplyServiceError(404, 'Supply not found');
  return row;
}

export function listSupplies(
  db: ReturnType<typeof getDatabase>,
  filters: { includeInactive?: boolean; search?: string; lowStockOnly?: boolean } = {},
): SupplyRecord[] {
  const conditions = ['deleted_at IS NULL'];
  const params: (string | number)[] = [];
  if (!filters.includeInactive) conditions.push('is_active = 1');
  if (filters.search) {
    filters = { ...filters, search: filters.search.normalize('NFC') };
    conditions.push('(name LIKE ? OR name_km LIKE ? OR product_number LIKE ?)');
    params.push(`%${filters.search}%`, `%${filters.search}%`, `%${filters.search}%`);
  }
  let sql = `
    SELECT *,
      CASE
        WHEN low_stock_threshold IS NOT NULL AND stock_quantity <= low_stock_threshold THEN 1
        ELSE 0
      END AS is_low_stock
    FROM supplies
    WHERE ${conditions.join(' AND ')}
    ORDER BY name COLLATE NOCASE
  `;
  if (filters.lowStockOnly) {
    sql = `
      SELECT *,
        CASE
          WHEN low_stock_threshold IS NOT NULL AND stock_quantity <= low_stock_threshold THEN 1
          ELSE 0
        END AS is_low_stock
      FROM supplies
      WHERE ${conditions.join(' AND ')}
        AND low_stock_threshold IS NOT NULL
        AND stock_quantity <= low_stock_threshold
      ORDER BY name COLLATE NOCASE
    `;
  }
  const supplies = db.prepare(sql).all(...params) as SupplyRecord[];
  const vendorRows = vendorRowsFor(db, supplies.map((row) => row.id));
  const photos = photoVersions(db, 'supply');
  for (const supply of supplies) {
    supply.vendors = vendorRows.get(supply.id) ?? [];
    (supply as SupplyRecord & { photo_v?: string | null }).photo_v = photos.get(supply.id) ?? null;
    const cost = supplyCostInUse(db, supply.id, supply.stock_quantity, supply.unit_cost);
    supply.current_unit_cost = cost.current;
    supply.next_unit_cost = cost.next;
  }
  return supplies;
}

export function createSupply(db: ReturnType<typeof getDatabase>, input: CreateSupplyInput): SupplyRecord {
  const name = String(input.name || '').trim();
  if (!name) throw new SupplyServiceError(400, 'name is required');
  if (name.length > 200) throw new SupplyServiceError(400, 'name is too long');
  const nameKm = normalizeKhmerName(input.nameKm);
  const baseUnit = assertSupplyUnit(input.baseUnit, 'base_unit');
  const stockQuantity = input.stockQuantity === undefined ? 0 : roundQuantity(normalizeQuantity(input.stockQuantity, 'stock_quantity'));
  if (input.lowStockThreshold !== undefined && input.lowStockThreshold !== null) {
    const threshold = normalizeQuantity(input.lowStockThreshold, 'low_stock_threshold');
    if (threshold < 0) throw new SupplyServiceError(400, 'low_stock_threshold must be non-negative');
  }
  const lowStockThreshold = input.lowStockThreshold === undefined || input.lowStockThreshold === null
    ? null
    : roundQuantity(normalizeQuantity(input.lowStockThreshold, 'low_stock_threshold'));
  const id = input.id || newId();
  const timestamp = now();
  const isActive = input.isActive === false ? 0 : 1;
  const costing = resolveCosting(input, null);
  assertVendorExists(db, costing.vendor_id);
  costing.group_name = canonicalGroupName(db, costing.group_name, null);
  assertGroupUnit(db, costing.group_name, baseUnit, null);

  withTxn(() => {
    db.prepare(`
      INSERT INTO supplies (
        id, name, name_km, base_unit, stock_quantity, low_stock_threshold,
        unit_cost, pack_size, pack_label, pour_size, order_up_to, vendor_id, group_name,
        ingredient_only, product_number, sku, barcode, sell_price, is_active, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, name, nameKm ?? null, baseUnit, lowStockThreshold,
      costing.unit_cost, costing.pack_size, costing.pack_label, costing.pour_size, costing.order_up_to, costing.vendor_id, costing.group_name,
      input.ingredientOnly ? 1 : 0, nextSupplyProductNumber(db), costing.sku, costing.barcode, costing.sell_price, isActive, timestamp, timestamp,
    );

    ensurePreferredVendorRow(db, id);

    if (stockQuantity !== 0) {
      if (!input.actorUserId) throw new SupplyServiceError(400, 'actor_user_id is required for opening stock');
      applySupplyStockChange(db, {
        supplyId: id,
        quantityDelta: stockQuantity,
        movementType: 'adjustment',
        unit: baseUnit,
        reason: 'Opening balance',
        actorUserId: input.actorUserId,
        referenceType: 'opening_balance',
        referenceId: id,
        createdAt: timestamp,
      });
    }
  });

  return getSupply(db, id);
}

export function updateSupply(
  db: ReturnType<typeof getDatabase>,
  id: string,
  input: { name?: string; nameKm?: string | null; isActive?: boolean; ingredientOnly?: boolean; lowStockThreshold?: number | null } & SupplyCostingInput,
): SupplyRecord {
  const supply = getSupply(db, id);
  const name = input.name === undefined ? supply.name : String(input.name).trim();
  const nameKm = input.nameKm === undefined ? supply.name_km : normalizeKhmerName(input.nameKm);
  if (!name) throw new SupplyServiceError(400, 'name is required');
  if (name.length > 200) throw new SupplyServiceError(400, 'name is too long');
  let lowStockThreshold: number | null = supply.low_stock_threshold;
  if (input.lowStockThreshold !== undefined) {
    if (input.lowStockThreshold === null) {
      lowStockThreshold = null;
    } else {
      const threshold = normalizeQuantity(input.lowStockThreshold, 'low_stock_threshold');
      if (threshold < 0) throw new SupplyServiceError(400, 'low_stock_threshold must be non-negative');
      lowStockThreshold = roundQuantity(threshold);
    }
  }
  const isActive = input.isActive === undefined ? supply.is_active : (input.isActive ? 1 : 0);
  const costing = resolveCosting(input, supply);
  assertVendorExists(db, costing.vendor_id);
  costing.group_name = canonicalGroupName(db, costing.group_name, id);
  assertGroupUnit(db, costing.group_name, supply.base_unit, id);
  db.prepare(`
    UPDATE supplies SET
      name = ?, name_km = ?, low_stock_threshold = ?, is_active = ?, ingredient_only = ?,
      unit_cost = ?, pack_size = ?, pack_label = ?, pour_size = ?, order_up_to = ?, vendor_id = ?, group_name = ?,
      sku = ?, barcode = ?, sell_price = ?,
      updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `).run(
    name, nameKm ?? null, lowStockThreshold, isActive, input.ingredientOnly === undefined ? supply.ingredient_only : (input.ingredientOnly ? 1 : 0),
    costing.unit_cost, costing.pack_size, costing.pack_label, costing.pour_size, costing.order_up_to, costing.vendor_id, costing.group_name,
    costing.sku, costing.barcode, costing.sell_price,
    now(), id,
  );
  ensurePreferredVendorRow(db, id);
  return getSupply(db, id);
}

export function softDeleteSupply(db: ReturnType<typeof getDatabase>, id: string): void {
  getSupply(db, id);
  const linkedRecipe = db.prepare('SELECT 1 FROM recipe_items WHERE supply_id = ? LIMIT 1').get(id);
  if (linkedRecipe) throw new SupplyServiceError(409, 'Cannot delete a supply used by a recipe');
  const timestamp = now();
  db.prepare('UPDATE supplies SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(timestamp, timestamp, id);
}

export function applySupplyStockChange(
  db: ReturnType<typeof getDatabase>,
  options: {
    supplyId: string;
    quantityDelta: number;
    movementType: SupplyMovementType;
    unit?: string;
    reason?: string | null;
    actorUserId: string;
    referenceType?: string | null;
    referenceId?: string | number | null;
    createdAt?: string;
    unitCost?: number | null;
  },
): { stockBefore: number; stockAfter: number; movementId: number } {
  const supply = db.prepare('SELECT * FROM supplies WHERE id = ?').get(options.supplyId) as
    | SupplyRecord
    | undefined;
  if (!supply) throw new SupplyServiceError(404, 'Supply not found');
  if (!options.actorUserId) throw new SupplyServiceError(400, 'actor_user_id is required');

  const unit = options.unit === undefined ? supply.base_unit : assertSupplyUnit(options.unit, 'unit');
  const deltaInBase = convertQuantity(options.quantityDelta, unit, supply.base_unit);
  if (deltaInBase === 0 && options.movementType !== 'count') {
    throw new SupplyServiceError(400, 'quantity_delta is too small to change stock');
  }

  const stockBefore = Number(supply.stock_quantity);
  const stockAfter = roundQuantity(stockBefore + deltaInBase);
  const timestamp = options.createdAt || now();

  db.prepare('UPDATE supplies SET stock_quantity = ?, updated_at = ? WHERE id = ?')
    .run(stockAfter, timestamp, options.supplyId);

  const movement = db.prepare(`
    INSERT INTO supply_movements (
      supply_id, quantity_delta, movement_type, unit, stock_after,
      reason, actor_user_id, reference_type, reference_id, created_at, unit_cost
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    options.supplyId,
    deltaInBase,
    options.movementType,
    supply.base_unit,
    stockAfter,
    options.reason ?? null,
    options.actorUserId,
    options.referenceType ?? null,
    options.referenceId === null || options.referenceId === undefined ? null : String(options.referenceId),
    timestamp,
    options.unitCost ?? null,
  );

  return { stockBefore, stockAfter, movementId: Number(movement.lastInsertRowid) };
}

function recordSupplyMovementInTxn(db: ReturnType<typeof getDatabase>, input: RecordMovementInput): SupplyMovement | null {
  const supply = getSupply(db, input.supplyId);
  if (!input.actorUserId) throw new SupplyServiceError(400, 'actor_user_id is required');
  const quantity = normalizeQuantity(input.quantity);
  const unit = input.unit === undefined ? supply.base_unit : assertSupplyUnit(input.unit, 'unit');
  const reason = assertReason(input);
  const timestamp = input.createdAt || now();

  let delta: number;
  switch (input.movementType) {
    case 'receive':
      if (quantity <= 0) throw new SupplyServiceError(400, 'receive quantity must be positive');
      delta = convertQuantity(quantity, unit, supply.base_unit);
      break;
    case 'waste':
      if (quantity <= 0) throw new SupplyServiceError(400, 'waste quantity must be positive');
      delta = -convertQuantity(quantity, unit, supply.base_unit);
      break;
    case 'adjustment':
      if (quantity === 0) throw new SupplyServiceError(400, 'adjustment quantity must be non-zero');
      delta = convertQuantity(quantity, unit, supply.base_unit);
      break;
    case 'count': {
      if (quantity < 0) throw new SupplyServiceError(400, 'count quantity must be non-negative');
      const target = convertQuantity(quantity, unit, supply.base_unit);
      delta = roundQuantity(target - Number(supply.stock_quantity));
      break;
    }
    default:
      throw new SupplyServiceError(400, `movement_type ${input.movementType} is not allowed via this path`);
  }

  const { movementId } = applySupplyStockChange(db, {
    supplyId: input.supplyId,
    quantityDelta: delta,
    movementType: input.movementType,
    unit: supply.base_unit,
    reason,
    actorUserId: input.actorUserId,
    referenceType: input.referenceType ?? null,
    referenceId: input.referenceId ?? null,
    createdAt: timestamp,
  });

  const row = db.prepare(`
    SELECT
      m.id, m.supply_id, s.name AS supply_name, m.quantity_delta, m.movement_type, m.unit,
      m.stock_after, m.unit_cost, m.reason, m.actor_user_id, u.name AS actor_name,
      m.reference_type, m.reference_id, m.created_at
    FROM supply_movements m
    LEFT JOIN supplies s ON s.id = m.supply_id
    LEFT JOIN users u ON u.id = m.actor_user_id
    WHERE m.id = ?
  `).get(movementId) as SupplyMovement | undefined;
  return row || null;
}

export function recordSupplyMovement(db: ReturnType<typeof getDatabase>, input: RecordMovementInput): SupplyMovement | null {
  return withTxn(() => recordSupplyMovementInTxn(db, input));
}

export function listSupplyMovements(
  db: ReturnType<typeof getDatabase>,
  filters: {
    supplyId?: string;
    movementType?: SupplyMovementType;
    beforeId?: number;
    perPage?: number;
  } = {},
): { movements: SupplyMovement[]; nextCursor: number | null } {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (filters.supplyId) {
    conditions.push('m.supply_id = ?');
    params.push(filters.supplyId);
  }
  if (filters.movementType) {
    conditions.push('m.movement_type = ?');
    params.push(filters.movementType);
  }
  if (filters.beforeId !== undefined) {
    const cursor = db.prepare('SELECT created_at FROM supply_movements WHERE id = ?').get(filters.beforeId) as
      | { created_at: string }
      | undefined;
    if (cursor) {
      conditions.push('(m.created_at, m.id) < (?, ?)');
      params.push(cursor.created_at, filters.beforeId);
    }
  }
  const perPage = filters.perPage ?? 50;
  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT
      m.id, m.supply_id, s.name AS supply_name, m.quantity_delta, m.movement_type, m.unit,
      m.stock_after, m.unit_cost, m.reason, m.actor_user_id, u.name AS actor_name,
      m.reference_type, m.reference_id, m.created_at
    FROM supply_movements m
    LEFT JOIN supplies s ON s.id = m.supply_id
    LEFT JOIN users u ON u.id = m.actor_user_id
    ${whereSql}
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT ?
  `).all(...params, perPage + 1) as SupplyMovement[];

  const hasMore = rows.length > perPage;
  const movements = hasMore ? rows.slice(0, perPage) : rows;
  return {
    movements,
    nextCursor: hasMore ? movements[movements.length - 1].id : null,
  };
}

export interface DeliveryLineInput {
  supplyId: string;
  /** Vendor catalogue listing bought: stock rises by packs × what the listing holds, at the listing price. */
  listingId?: string | null;
  packs?: number;
  packPrice?: number;
  quantity?: number;
  unit?: string;
  totalCost?: number;
}

export interface ReceiveDeliveryInput {
  vendorId?: string | null;
  reference?: string | null;
  lines: DeliveryLineInput[];
  actorUserId: string;
  createdAt?: string;
}

export interface DeliveryLineResult {
  supply_id: string;
  received_quantity: number;
  unit_cost: number | null;
  stock_after: number;
  average_cost: number | null;
}

export function receiveDelivery(
  db: ReturnType<typeof getDatabase>,
  input: ReceiveDeliveryInput,
): { delivery_id: string; lines: DeliveryLineResult[] } {
  if (!input.actorUserId) throw new SupplyServiceError(400, 'actor_user_id is required');
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new SupplyServiceError(400, 'lines must contain at least one item');
  }
  if (input.lines.length > 200) throw new SupplyServiceError(400, 'too many lines in one delivery');
  const vendorId = input.vendorId === undefined || input.vendorId === null || String(input.vendorId).trim() === ''
    ? null
    : String(input.vendorId).trim();
  assertVendorExists(db, vendorId);
  const reference = input.reference ? String(input.reference).trim().slice(0, 120) : null;
  const deliveryId = `del_${randomBytes(8).toString('hex')}`;
  const timestamp = input.createdAt || now();

  return withTxn(() => {
    const results: DeliveryLineResult[] = [];
    for (const line of input.lines) {
      const listing = line.listingId
        ? db.prepare('SELECT supply_id, holds_quantity, box_price, name FROM vendor_catalog_items WHERE id = ?').get(String(line.listingId)) as
          { supply_id: string | null; holds_quantity: number | null; box_price: number | null; name: string } | undefined
        : undefined;
      if (line.listingId && (!listing || !listing.supply_id)) throw new SupplyServiceError(400, 'That listing is not linked to an ingredient');
      const supply = getSupply(db, listing?.supply_id ?? String(line.supplyId));
      let baseQuantity: number;
      let totalCost: number | null = null;

      if (listing) {
        const packs = normalizeQuantity(line.packs, 'packs');
        if (packs <= 0) throw new SupplyServiceError(400, 'packs must be greater than zero');
        if (!listing.holds_quantity) throw new SupplyServiceError(400, `${listing.name}: set how much it holds first`);
        baseQuantity = roundQuantity(packs * Number(listing.holds_quantity));
        const packPrice = line.packPrice !== undefined && line.packPrice !== null ? normalizeQuantity(line.packPrice, 'pack_price') : listing.box_price;
        if (packPrice !== null && packPrice < 0) throw new SupplyServiceError(400, 'pack_price must be non-negative');
        totalCost = packPrice === null ? null : packs * packPrice;
      } else if (line.packs !== undefined && line.packs !== null) {
        const packs = normalizeQuantity(line.packs, 'packs');
        if (packs <= 0) throw new SupplyServiceError(400, 'packs must be greater than zero');
        const vendorPack = vendorId === null ? undefined : db.prepare(
          'SELECT pack_size FROM supply_vendors WHERE supply_id = ? AND vendor_id = ? AND pack_size > 0',
        ).get(supply.id, vendorId) as { pack_size: number } | undefined;
        const packSize = vendorPack?.pack_size ?? supply.pack_size;
        if (!packSize) throw new SupplyServiceError(400, `${supply.name} has no pack size set`);
        baseQuantity = roundQuantity(packs * Number(packSize));
        if (line.packPrice !== undefined && line.packPrice !== null) {
          const packPrice = normalizeQuantity(line.packPrice, 'pack_price');
          if (packPrice < 0) throw new SupplyServiceError(400, 'pack_price must be non-negative');
          totalCost = packs * packPrice;
        }
      } else {
        const quantity = normalizeQuantity(line.quantity, 'quantity');
        if (quantity <= 0) throw new SupplyServiceError(400, 'quantity must be greater than zero');
        const unit = line.unit === undefined ? supply.base_unit : assertSupplyUnit(line.unit, 'unit');
        baseQuantity = convertQuantity(quantity, unit, supply.base_unit);
        if (line.totalCost !== undefined && line.totalCost !== null) {
          totalCost = normalizeQuantity(line.totalCost, 'total_cost');
          if (totalCost < 0) throw new SupplyServiceError(400, 'total_cost must be non-negative');
        }
      }
      if (baseQuantity <= 0) throw new SupplyServiceError(400, 'received quantity is too small to change stock');

      const lineUnitCost = totalCost === null ? null : Number((totalCost / baseQuantity).toFixed(6));
      const onHand = Math.max(Number(supply.stock_quantity), 0);
      let averageCost: number | null = supply.unit_cost;
      if (lineUnitCost !== null) {
        averageCost = supply.unit_cost === null || onHand === 0
          ? lineUnitCost
          : Number(((onHand * Number(supply.unit_cost) + baseQuantity * lineUnitCost) / (onHand + baseQuantity)).toFixed(6));
      }

      const change = applySupplyStockChange(db, {
        supplyId: supply.id,
        quantityDelta: baseQuantity,
        movementType: 'receive',
        unit: supply.base_unit,
        reason: reference ? `Delivery ${reference}` : 'Delivery',
        actorUserId: input.actorUserId,
        referenceType: 'delivery',
        referenceId: deliveryId,
        createdAt: timestamp,
        unitCost: lineUnitCost,
      });

      db.prepare('UPDATE supplies SET unit_cost = ?, vendor_id = COALESCE(vendor_id, ?), updated_at = ? WHERE id = ?')
        .run(averageCost, vendorId, timestamp, supply.id);
      ensurePreferredVendorRow(db, supply.id);

      results.push({
        supply_id: supply.id,
        received_quantity: baseQuantity,
        unit_cost: lineUnitCost,
        stock_after: change.stockAfter,
        average_cost: averageCost,
      });
    }
    return { delivery_id: deliveryId, lines: results };
  });
}

export interface ImportSupplyRow {
  id?: unknown;
  name: unknown;
  nameKm?: unknown;
  baseUnit: unknown;
  packSize?: unknown;
  packLabel?: unknown;
  packPrice?: unknown;
  pourSize?: unknown;
  parLevel?: unknown;
  orderUpTo?: unknown;
  groupName?: unknown;
  vendorSku?: unknown;
  vendorItemName?: unknown;
  vendorNotes?: unknown;
  /** Ingredient category, for example Vegetables or Herbs. */
  category?: unknown;
  /** Current name of an ingredient to rename to `name`. */
  oldName?: unknown;
  /** Our own number for the ingredient (VEG-01). Not a vendor code. */
  productNumber?: unknown;
}

export interface ImportSuppliesResult {
  dry_run: boolean;
  vendor_id: string | null;
  vendor_created: boolean;
  /** Ingredients already in the list whose name, Khmer name or category the file changes. */
  to_update: Array<{ row: number; supply_id: string; name: string; name_km: string | null; category: string | null; product_number: string | null; old_name: string; old_name_km: string | null; old_category: string | null; old_product_number: string | null }>;
  to_create: Array<{ row: number; name: string; name_km: string | null; category: string | null; product_number: string | null; base_unit: SupplyUnit; pack_size: number | null; pack_label: string | null; pack_price: number | null; unit_cost: number | null; pour_size: number | null; par_level: number | null; order_up_to: number | null; group_name: string | null; vendor_sku: string | null; vendor_item_name: string | null; vendor_notes: string | null }>;
  already_exist: string[];
  existing: Array<{ row: number; name: string; supply_id: string; supply_name: string; matched_by: 'id' | 'name' | 'name_km' | 'file' }>;
  possible_duplicates: Array<{ row: number; name: string; name_km: string | null; approved: boolean; matches: Array<{ supply_id: string | null; name: string; reason: 'same_khmer_name' | 'similar_name' }> }>;
  errors: Array<{ row: number; name: string; error: string }>;
}

const MAX_IMPORT_ROWS = 500;

export interface OrderListItem {
  supply_id: string;
  product_number: string | null;
  name: string;
  vendor_item_name: string | null;
  base_unit: SupplyUnit;
  stock_quantity: number;
  order_up_to: number | null;
  pack_size: number | null;
  pack_label: string | null;
  packs: number | null;
  order_quantity: number | null;
  unit_cost: number | null;
  estimated_cost: number | null;
}

export interface OrderListGroup {
  vendor_id: string | null;
  vendor_name: string | null;
  items: OrderListItem[];
  estimated_cost: number;
  missing_cost_count: number;
}

export function buildOrderList(db: ReturnType<typeof getDatabase>): { groups: OrderListGroup[] } {
  const rows = db.prepare(`
    SELECT s.*, v.name AS vendor_name,
      sv.vendor_item_name AS vendor_item_name, sv.pack_size AS vendor_pack_size,
      sv.pack_label AS vendor_pack_label, sv.unit_cost AS vendor_unit_cost
    FROM supplies s
    LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    LEFT JOIN supply_vendors sv ON sv.supply_id = s.id AND sv.vendor_id = s.vendor_id
    WHERE s.deleted_at IS NULL AND s.is_active = 1
      AND s.low_stock_threshold IS NOT NULL
      AND s.stock_quantity <= s.low_stock_threshold
    ORDER BY s.name COLLATE NOCASE
  `).all() as Array<SupplyRecord & {
    vendor_name: string | null;
    vendor_item_name: string | null;
    vendor_pack_size: number | null;
    vendor_pack_label: string | null;
    vendor_unit_cost: number | null;
  }>;

  const groups = new Map<string, OrderListGroup>();
  for (const row of rows) {
    const onHand = Math.max(row.stock_quantity, 0);
    const need = row.order_up_to !== null && row.order_up_to > onHand
      ? roundQuantity(row.order_up_to - onHand)
      : null;
    const packSize = row.vendor_pack_size ?? row.pack_size;
    const packLabel = row.vendor_pack_label ?? row.pack_label;
    const unitCost = row.vendor_unit_cost ?? row.unit_cost;
    let packs: number | null = null;
    let orderQuantity = need;
    if (need !== null && packSize !== null && packSize > 0) {
      packs = Math.ceil(roundQuantity(need / packSize));
      orderQuantity = roundQuantity(packs * packSize);
    }
    const estimatedCost = orderQuantity !== null && unitCost !== null
      ? Math.round(orderQuantity * unitCost * 100) / 100
      : null;
    const key = row.vendor_name ? (row.vendor_id as string) : '';
    let group = groups.get(key);
    if (!group) {
      group = {
        vendor_id: row.vendor_name ? row.vendor_id : null,
        vendor_name: row.vendor_name,
        items: [],
        estimated_cost: 0,
        missing_cost_count: 0,
      };
      groups.set(key, group);
    }
    group.items.push({
      supply_id: row.id,
      product_number: row.product_number,
      name: row.name,
      vendor_item_name: row.vendor_item_name,
      base_unit: row.base_unit,
      stock_quantity: row.stock_quantity,
      order_up_to: row.order_up_to,
      pack_size: packSize,
      pack_label: packLabel,
      packs,
      order_quantity: orderQuantity,
      unit_cost: unitCost,
      estimated_cost: estimatedCost,
    });
    if (estimatedCost === null) group.missing_cost_count += 1;
    else group.estimated_cost = Math.round((group.estimated_cost + estimatedCost) * 100) / 100;
  }
  return {
    groups: [...groups.values()].sort((a, b) => {
      if (!a.vendor_name) return 1;
      if (!b.vendor_name) return -1;
      return a.vendor_name.localeCompare(b.vendor_name);
    }),
  };
}


const PACK_LABEL_UNITS: Record<string, SupplyUnit> = {
  g: 'g', gr: 'g', gram: 'g', grams: 'g', kg: 'kg', kgs: 'kg', kilo: 'kg', kilogram: 'kg', kilograms: 'kg',
  ml: 'ml', l: 'l', ltr: 'l', litre: 'l', liter: 'l', litres: 'l', liters: 'l',
};

function packLabelInBaseUnit(label: string | null, baseUnit: SupplyUnit): number | null {
  if (!label || baseUnit === 'each') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]+)\b/i.exec(label.trim());
  if (!match) return null;
  const unit = PACK_LABEL_UNITS[match[2].toLowerCase()];
  if (!unit) return null;
  try {
    return convertQuantity(Number(match[1]), unit, baseUnit);
  } catch {
    return null;
  }
}

function importNameKey(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function looseNameKey(value: string): string {
  return importNameKey(value)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith('es') && !word.endsWith('ses') ? word.slice(0, -2) : word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word))
    .join(' ');
}

function isSimilarName(a: string, b: string): boolean {
  const left = looseNameKey(a);
  const right = looseNameKey(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const [shorter, longer] = left.split(' ').length <= right.split(' ').length ? [left, right] : [right, left];
  const shortWords = shorter.split(' ');
  const longWords = longer.split(' ');
  return longWords.length - shortWords.length === 1 && longWords.slice(1).join(' ') === shorter;
}

export function importSupplies(
  db: ReturnType<typeof getDatabase>,
  input: { rows: ImportSupplyRow[]; vendorName?: string | null; dryRun: boolean; actorUserId: string; approvedRows?: number[] },
): ImportSuppliesResult {
  if (!Array.isArray(input.rows) || input.rows.length === 0) throw new SupplyServiceError(400, 'rows is required');
  if (input.rows.length > MAX_IMPORT_ROWS) throw new SupplyServiceError(400, `at most ${MAX_IMPORT_ROWS} rows per import`);
  const vendorName = input.vendorName === undefined || input.vendorName === null ? '' : String(input.vendorName).trim();
  if (vendorName.length > 200) throw new SupplyServiceError(400, 'vendor name is too long');
  const approvedRows = new Set((input.approvedRows ?? []).map(Number).filter(Number.isInteger));

  const existingSupplies = db.prepare('SELECT id, name, name_km, category, product_number FROM supplies WHERE deleted_at IS NULL').all() as Array<{ id: string; name: string; name_km: string | null; category: string | null; product_number: string | null }>;
  // Our numbers must stay unique, also against removed ingredients (the database index covers them all).
  const numberOwner = new Map((db.prepare('SELECT id, product_number FROM supplies WHERE product_number IS NOT NULL').all() as Array<{ id: string; product_number: string }>)
    .map((r) => [r.product_number.toUpperCase(), r.id]));
  const numbersInFile = new Map<string, number>();
  const byId = new Map(existingSupplies.map((row) => [row.id, row]));
  const byName = new Map(existingSupplies.map((row) => [importNameKey(row.name), row]));
  const byKhmer = new Map(existingSupplies.filter((row) => row.name_km).map((row) => [importNameKey(row.name_km as string), row]));
  const groupUnits = new Map<string, SupplyUnit>();
  for (const row of db.prepare('SELECT group_name, base_unit FROM supplies WHERE deleted_at IS NULL AND group_name IS NOT NULL').all() as Array<{ group_name: string; base_unit: SupplyUnit }>) {
    groupUnits.set(row.group_name.toLowerCase(), row.base_unit);
  }
  const seenNames = new Map<string, number>();
  const seenKhmer = new Map<string, number>();
  const result: ImportSuppliesResult = {
    dry_run: input.dryRun,
    vendor_id: null,
    vendor_created: false,
    to_update: [],
    to_create: [],
    already_exist: [],
    existing: [],
    possible_duplicates: [],
    errors: [],
  };
  const fileRows: Array<{ row: number; name: string }> = [];

  input.rows.forEach((row, index) => {
    const rowNumber = index + 1;
    const name = String(row.name ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
    try {
      if (!name) throw new SupplyServiceError(400, 'name is required');
      if (name.length > 200) throw new SupplyServiceError(400, 'name is too long');
      const nameKm = normalizeKhmerName(row.nameKm);
      const category = String(row.category ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
      const oldName = String(row.oldName ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
      const productNumber = String(row.productNumber ?? '').trim().toUpperCase() || null;
      if (productNumber && !/^[A-Z0-9][A-Z0-9-]{1,23}$/.test(productNumber)) throw new SupplyServiceError(400, `our number ${productNumber} should be letters, digits and dashes, like VEG-01`);
      if (productNumber) {
        const again = numbersInFile.get(productNumber);
        if (again) throw new SupplyServiceError(400, `our number ${productNumber} is used twice in this file (row ${again})`);
        numbersInFile.set(productNumber, rowNumber);
      }
      const suppliedId = String(row.id ?? '').trim();
      const baseUnit = parseImportUnit(row.baseUnit, 'base_unit');
      const sizeText = row.packSize === undefined || row.packSize === null ? '' : String(row.packSize).trim();
      const packSize = sizeText === '' ? null : optionalNonNegative(Number(sizeText), 'pack_size', true) ?? null;
      const packLabel = String(row.packLabel ?? '').trim().slice(0, 60) || null;
      const priceText = row.packPrice === undefined || row.packPrice === null ? '' : String(row.packPrice).trim().replace(/^\$/, '');
      const packPrice = priceText === '' ? null : optionalNonNegative(Number(priceText), 'pack_price') ?? null;
      if (packPrice !== null && packSize === null && baseUnit !== 'each') {
        throw new SupplyServiceError(400, 'pack_price needs a pack_size');
      }
      const labelSize = packLabelInBaseUnit(packLabel, baseUnit);
      if (labelSize !== null && packSize !== null && Math.abs(labelSize - packSize) > Math.max(1e-6, labelSize * 0.001)) {
        throw new SupplyServiceError(400, `pack_label "${packLabel}" is ${roundQuantity(labelSize)} ${baseUnit}, but pack_size is ${packSize}`);
      }
      const optionalLevel = (value: unknown, field: string): number | null => {
        const text = value === undefined || value === null ? '' : String(value).trim();
        return text === '' ? null : optionalNonNegative(Number(text), field, field === 'pour_size') ?? null;
      };
      const pourSize = optionalLevel(row.pourSize, 'pour_size');
      const parLevel = optionalLevel(row.parLevel, 'par_level');
      const orderUpTo = optionalLevel(row.orderUpTo, 'order_up_to');
      const unitCost = packPrice === null ? null : (packSize === null ? packPrice : Number((packPrice / packSize).toFixed(8)));
      const groupName = String(row.groupName ?? '').trim().slice(0, 60) || null;
      if (groupName) {
        const groupUnit = groupUnits.get(groupName.toLowerCase());
        if (groupUnit && groupUnit !== baseUnit) {
          throw new SupplyServiceError(400, `group ${groupName} already uses ${groupUnit}; every item in a group must use the same unit`);
        }
      }
      const vendorSku = String(row.vendorSku ?? '').trim().slice(0, 100) || null;
      const vendorItemName = String(row.vendorItemName ?? '').trim().slice(0, 200) || null;
      const vendorNotes = String(row.vendorNotes ?? '').trim().slice(0, 500) || null;

      const markExisting = (match: { id: string; name: string }, matchedBy: 'id' | 'name' | 'name_km') => {
        result.already_exist.push(name);
        result.existing.push({ row: rowNumber, name, supply_id: match.id, supply_name: match.name, matched_by: matchedBy });
      };
      // BackStreet: a row naming an ingredient already in the list (by old_name, or by the same name)
      // updates its name, Khmer name and category instead of being skipped. Shown in the preview first.
      // Already renamed (the same file uploaded again): treat it as the new name.
      const target = oldName
        ? (byName.get(importNameKey(oldName)) ?? byName.get(importNameKey(name)))
        : (!suppliedId ? byName.get(importNameKey(name)) : undefined);
      if (oldName && !target) throw new SupplyServiceError(400, `no ingredient named ${oldName}`);
      if (target) {
        const taken = byName.get(importNameKey(name));
        if (taken && taken.id !== target.id) throw new SupplyServiceError(400, `${name} is already another ingredient`);
        const updateKey = `id:${target.id}`;
        // Only a row with old_name renames; a row matched by its own name keeps the name as it is ("salt" stays "Salt").
        const next = { name: oldName ? name : target.name, name_km: nameKm ?? target.name_km, category: category ?? target.category, product_number: productNumber ?? target.product_number };
        const changes = next.name !== target.name || next.name_km !== target.name_km || next.category !== target.category || next.product_number !== target.product_number;
        const earlier = result.to_update.find((u) => u.supply_id === target.id);
        if (earlier) {
          // The same ingredient again: fine if it asks for the same thing, an error if it asks for something else.
          if (earlier.name !== next.name || earlier.name_km !== next.name_km || earlier.category !== next.category || earlier.product_number !== next.product_number) {
            throw new SupplyServiceError(400, `${target.name} is changed twice in this file (row ${earlier.row})`);
          }
          markExisting(target, 'name');
          return;
        }
        if (!seenNames.has(updateKey)) seenNames.set(updateKey, rowNumber);
        if (!seenNames.has(importNameKey(name))) seenNames.set(importNameKey(name), rowNumber);
        if (changes) {
          result.to_update.push({ row: rowNumber, supply_id: target.id, ...next, old_name: target.name, old_name_km: target.name_km, old_category: target.category, old_product_number: target.product_number });
        } else {
          markExisting(target, 'name');
        }
        return;
      }
      if (suppliedId) {
        const match = byId.get(suppliedId);
        if (!match) throw new SupplyServiceError(400, `no ingredient with id ${suppliedId}`);
        markExisting(match, 'id');
        return;
      }
      const key = importNameKey(name);
      const khmerKey = nameKm ? importNameKey(nameKm) : '';
      const nameMatch = byName.get(key);
      if (nameMatch) { markExisting(nameMatch, 'name'); return; }
      const khmerMatch = khmerKey ? byKhmer.get(khmerKey) : undefined;
      const fileDuplicate = seenNames.get(key);
      if (fileDuplicate !== undefined) {
        result.already_exist.push(name);
        result.existing.push({ row: rowNumber, name, supply_id: '', supply_name: `row ${fileDuplicate}`, matched_by: 'file' });
        return;
      }

      const matches: ImportSuppliesResult['possible_duplicates'][number]['matches'] = [];
      if (khmerMatch) matches.push({ supply_id: khmerMatch.id, name: khmerMatch.name, reason: 'same_khmer_name' });
      const khmerFileRow = khmerKey ? seenKhmer.get(khmerKey) : undefined;
      if (khmerFileRow !== undefined) matches.push({ supply_id: null, name: fileRows.find((r) => r.row === khmerFileRow)?.name ?? `row ${khmerFileRow}`, reason: 'same_khmer_name' });
      for (const supply of existingSupplies) {
        if (matches.some((m) => m.supply_id === supply.id)) continue;
        if (isSimilarName(name, supply.name)) matches.push({ supply_id: supply.id, name: supply.name, reason: 'similar_name' });
      }
      for (const other of fileRows) {
        if (matches.some((m) => m.supply_id === null && m.name === other.name)) continue;
        if (isSimilarName(name, other.name)) matches.push({ supply_id: null, name: other.name, reason: 'similar_name' });
      }

      seenNames.set(key, rowNumber);
      if (khmerKey && !seenKhmer.has(khmerKey)) seenKhmer.set(khmerKey, rowNumber);
      fileRows.push({ row: rowNumber, name });
      if (matches.length > 0) {
        const approved = approvedRows.has(rowNumber);
        result.possible_duplicates.push({ row: rowNumber, name, name_km: nameKm, approved, matches: matches.slice(0, 5) });
        if (!approved) return;
      }
      result.to_create.push({ row: rowNumber, name, name_km: nameKm, category, product_number: productNumber, base_unit: baseUnit, pack_size: packSize, pack_label: packLabel, pack_price: packPrice, unit_cost: unitCost, pour_size: pourSize, par_level: parLevel, order_up_to: orderUpTo, group_name: groupName, vendor_sku: vendorSku, vendor_item_name: vendorItemName, vendor_notes: vendorNotes });
      if (groupName) groupUnits.set(groupName.toLowerCase(), baseUnit);
    } catch (error: unknown) {
      result.errors.push({ row: rowNumber, name, error: error instanceof Error ? error.message : 'invalid row' });
    }
  });

  // A number may only be taken from another ingredient if this file gives that ingredient a new number.
  const newNumberOf = new Map(result.to_update.map((u) => [u.supply_id, u.product_number]));
  const claims = [
    ...result.to_update.map((u) => ({ row: u.row, name: u.name, id: u.supply_id as string | null, number: u.product_number, changed: u.product_number !== u.old_product_number })),
    ...result.to_create.map((c) => ({ row: c.row, name: c.name, id: null as string | null, number: c.product_number, changed: true })),
  ];
  const refused = new Set<number>();
  for (const claim of claims) {
    if (!claim.number || !claim.changed) continue;
    const owner = numberOwner.get(claim.number);
    if (!owner || owner === claim.id) continue;
    if (newNumberOf.has(owner) && newNumberOf.get(owner) !== claim.number) continue;
    refused.add(claim.row);
    result.errors.push({ row: claim.row, name: claim.name, error: `our number ${claim.number} already belongs to another ingredient` });
  }
  if (refused.size > 0) {
    result.to_update = result.to_update.filter((u) => !refused.has(u.row));
    result.to_create = result.to_create.filter((c) => !refused.has(c.row));
  }

  if (input.dryRun) return result;
  if (result.errors.length > 0) throw new SupplyServiceError(400, `${result.errors.length} row(s) have errors; nothing was imported`);

  withTxn(() => {
    let vendorId: string | null = null;
    if (vendorName) {
      const found = db.prepare('SELECT id FROM vendors WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE').get(vendorName) as { id: string } | undefined;
      if (found) {
        vendorId = found.id;
      } else {
        vendorId = `ven_${randomBytes(8).toString('hex')}`;
        const timestamp = now();
        db.prepare('INSERT INTO vendors (id, name, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(vendorId, vendorName, timestamp, timestamp);
        result.vendor_created = true;
      }
    }
    result.vendor_id = vendorId;
    const stamp = now();
    // Numbers first move out of the way (a file may swap two numbers), then everything is set.
    for (const item of result.to_update) {
      if (item.product_number !== item.old_product_number) db.prepare('UPDATE supplies SET product_number = NULL WHERE id = ?').run(item.supply_id);
    }
    for (const item of result.to_update) {
      db.prepare('UPDATE supplies SET name = ?, name_km = ?, category = ?, product_number = ?, updated_at = ? WHERE id = ?')
        .run(item.name, item.name_km, item.category, item.product_number, stamp, item.supply_id);
    }
    for (const item of result.to_create) {
      const created = createSupply(db, {
        name: item.name,
        nameKm: item.name_km,
        baseUnit: item.base_unit,
        packSize: item.pack_size ?? undefined,
        packLabel: item.pack_label ?? undefined,
        unitCost: item.unit_cost ?? undefined,
        pourSize: item.pour_size ?? undefined,
        lowStockThreshold: item.par_level ?? undefined,
        orderUpTo: item.order_up_to ?? undefined,
        groupName: item.group_name ?? undefined,
        vendorId: vendorId ?? undefined,
        actorUserId: input.actorUserId,
      });
      if (vendorId && (item.vendor_sku || item.vendor_item_name || item.vendor_notes)) {
        db.prepare('UPDATE supply_vendors SET vendor_sku = ?, vendor_item_name = ?, notes = ?, updated_at = ? WHERE supply_id = ? AND vendor_id = ?')
          .run(item.vendor_sku, item.vendor_item_name, item.vendor_notes, now(), created.id, vendorId);
      }
      if (item.category) db.prepare('UPDATE supplies SET category = ? WHERE id = ?').run(item.category, created.id);
      if (item.product_number) db.prepare('UPDATE supplies SET product_number = ? WHERE id = ?').run(item.product_number, created.id);
    }
  });
  return result;
}
