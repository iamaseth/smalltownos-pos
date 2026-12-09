/**
 * BackStreet stock counts on the phone (Purchasing → Bar → On hand / Count).
 *
 * - Which items belong to the bar or the kitchen: from the recipes (a drink's ingredients are bar items).
 * - On hand: every item of the area with the till's stock number; low ones first.
 * - Spot check: 5 items a day, picked at random (the same 5 all day), counted without seeing the
 *   expected number; the difference is shown after saving.
 * - Full count: every item of the area.
 * Each count is a normal stock 'count' movement (who, when), so the till's stock is corrected.
 */
import { createHash } from 'node:crypto';
import { getDatabase, withTxn } from '../db';
import { recordSupplyMovement } from './supplies';
import { convertQuantity, roundQuantity } from './units';
import { PurchasingError } from './purchasing';
import { businessToday, isArea, type Area } from './purchase-list';

type Db = ReturnType<typeof getDatabase>;

const BAR_MENU = /(beer|drink|spirit|wine|cocktail|liquor|bar\b|coffee|tea\b|juice|shake|soft|water|cigar|smok)/i;
const SPOT_SIZE = 5;

interface ItemRow {
  id: string; name: string; name_km: string | null; base_unit: string; stock_quantity: number;
  low_stock_threshold: number | null; pack_size: number | null; vendor_name: string | null;
}

export interface CountItem {
  supply_id: string; name: string; name_km: string | null;
  /** What people count in: bottles (when the pack size is known), kg, l or pieces. */
  unit: string; unit_label: string;
  on_hand: number; low: boolean; vendor_name: string | null;
  last_count_at: string | null;
}

/** Which area each ingredient belongs to, from the recipes of the dishes and drinks that use it. */
function areaItems(db: Db, area: Area): ItemRow[] {
  const used = db.prepare(`
    SELECT ri.supply_id, COALESCE(pc.name, c.name, '') AS menu_group
    FROM recipe_items ri
    JOIN recipes r ON r.id = ri.recipe_id
    JOIN products p ON p.id = r.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    WHERE ri.supply_id IS NOT NULL
  `).all() as Array<{ supply_id: string; menu_group: string }>;
  const bar = new Set<string>(); const kitchen = new Set<string>();
  for (const u of used) (BAR_MENU.test(u.menu_group) ? bar : kitchen).add(u.supply_id);
  const wanted = area === 'bar' ? bar : kitchen;
  const rows = db.prepare(`
    SELECT s.id, s.name, s.name_km, s.base_unit, s.stock_quantity, s.low_stock_threshold, s.pack_size, v.name AS vendor_name
    FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE s.deleted_at IS NULL AND s.is_active = 1
    ORDER BY s.name COLLATE NOCASE
  `).all() as ItemRow[];
  return rows.filter((r) => wanted.has(r.id));
}

/** Count in bottles when we know the bottle size (ml or g items), else kg / l / pieces. */
function countUnit(row: ItemRow): { unit: string; label: string; factor: number } {
  if ((row.base_unit === 'ml' || row.base_unit === 'g') && row.pack_size && row.pack_size > 0) {
    return { unit: 'bottle', label: row.base_unit === 'ml' ? 'bottles' : 'packs', factor: row.pack_size };
  }
  if (row.base_unit === 'ml') return { unit: 'l', label: 'l', factor: 1000 };
  if (row.base_unit === 'g') return { unit: 'kg', label: 'kg', factor: 1000 };
  return { unit: row.base_unit, label: row.base_unit === 'each' ? 'pcs' : row.base_unit, factor: 1 };
}

function toItem(db: Db, row: ItemRow): CountItem {
  const u = countUnit(row);
  const last = db.prepare(`SELECT MAX(created_at) AS at FROM supply_movements WHERE supply_id = ? AND movement_type = 'count'`).get(row.id) as { at: string | null };
  return {
    supply_id: row.id, name: row.name, name_km: row.name_km, unit: u.unit, unit_label: u.label,
    on_hand: roundQuantity(Number(row.stock_quantity) / u.factor),
    low: row.low_stock_threshold !== null && Number(row.stock_quantity) <= Number(row.low_stock_threshold),
    vendor_name: row.vendor_name, last_count_at: last?.at ?? null,
  };
}

function areaOrThrow(area: unknown): Area {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  return area;
}

/** Everything in the bar (or kitchen) with how much the till thinks is there. Low items first. */
export function onHand(db: Db, areaValue: unknown) {
  const area = areaOrThrow(areaValue);
  const items = areaItems(db, area).map((r) => toItem(db, r));
  items.sort((a, b) => Number(b.low) - Number(a.low) || a.name.localeCompare(b.name));
  return { area, items, counted_ever: items.some((i) => i.last_count_at !== null) };
}

/** Today's 5 random items: the same all day, different tomorrow. Expected numbers are not shown. */
export function spotCheck(db: Db, areaValue: unknown) {
  const area = areaOrThrow(areaValue);
  const date = businessToday(db);
  const rank = (id: string) => createHash('sha256').update(`${date}|${area}|${id}`).digest('hex');
  const items = areaItems(db, area).sort((a, b) => rank(a.id).localeCompare(rank(b.id))).slice(0, SPOT_SIZE);
  const doneToday = db.prepare(`
    SELECT 1 FROM supply_movements WHERE supply_id = ? AND movement_type = 'count' AND reference_type = 'purchasing_spot' AND reference_id = ?
  `);
  return {
    area, date,
    items: items.map((r) => {
      const { on_hand: _hidden, low: _low, ...rest } = toItem(db, r);
      void _hidden; void _low;
      return { ...rest, done: Boolean(doneToday.get(r.id, `${date}|${area}`)) };
    }),
  };
}

/** Saves counts (spot or full). Returns what was expected and the difference, per item. */
export function saveCounts(db: Db, input: { area?: unknown; kind?: unknown; counts?: unknown }, actorUserId: string) {
  const area = areaOrThrow(input.area);
  const kind = input.kind === 'spot' ? 'spot' : 'full';
  if (!Array.isArray(input.counts) || input.counts.length === 0) throw new PurchasingError(400, 'Count at least one item');
  if (input.counts.length > 500) throw new PurchasingError(400, 'Too many items at once');
  const allowed = new Map(areaItems(db, area).map((r) => [r.id, r]));
  const date = businessToday(db);
  return withTxn(() => {
    const results: Array<{ supply_id: string; name: string; unit_label: string; expected: number; counted: number; difference: number }> = [];
    for (const raw of input.counts as Array<Record<string, unknown>>) {
      const row = allowed.get(String(raw?.supply_id ?? ''));
      if (!row) throw new PurchasingError(400, 'That item is not on this list');
      const counted = Number(raw?.quantity);
      if (!Number.isFinite(counted) || counted < 0 || counted > 1_000_000) throw new PurchasingError(400, `Check the number for ${row.name}`);
      const u = countUnit(row);
      const expected = roundQuantity(Number(row.stock_quantity) / u.factor);
      const inBase = u.unit === 'bottle' ? counted * u.factor : convertQuantity(counted, u.unit, row.base_unit);
      recordSupplyMovement(db, {
        supplyId: row.id, movementType: 'count', quantity: roundQuantity(inBase), unit: row.base_unit,
        reason: kind === 'spot' ? 'Spot check (phone)' : 'Full count (phone)', actorUserId,
        referenceType: kind === 'spot' ? 'purchasing_spot' : 'purchasing_count', referenceId: `${date}|${area}`,
      });
      results.push({ supply_id: row.id, name: row.name, unit_label: u.label, expected, counted: roundQuantity(counted), difference: roundQuantity(counted - expected) });
    }
    return { area, kind, results };
  });
}
