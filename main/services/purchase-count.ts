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
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { recordSupplyMovement } from './supplies';
import { convertQuantity, roundQuantity } from './units';
import { createPurchaseOrder, PurchasingError } from './purchasing';
import { businessToday, isArea, salesUsage, type Area } from './purchase-list';

type Db = ReturnType<typeof getDatabase>;

const BAR_MENU = /(beer|drink|spirit|wine|cocktail|liquor|bar\b|coffee|tea\b|juice|shake|soft|water|cigar|smok)/i;
const SPOT_SIZE = 5;

interface ItemRow {
  id: string; name: string; name_km: string | null; base_unit: string; stock_quantity: number;
  low_stock_threshold: number | null; pack_size: number | null; vendor_id: string | null; vendor_name: string | null;
}

export interface CountItem {
  supply_id: string; name: string; name_km: string | null;
  /** What people count in: bottles (when the pack size is known), kg, l or pieces. */
  unit: string; unit_label: string; kind: 'bottle' | 'case' | 'plain'; size: number; base_unit: string;
  on_hand: number; low: boolean; min: number | null; full: number | null;
  vendor_id: string | null; vendor_name: string | null;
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
    SELECT s.id, s.name, s.name_km, s.base_unit, s.stock_quantity, s.low_stock_threshold, s.pack_size, v.id AS vendor_id, v.name AS vendor_name
    FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE s.deleted_at IS NULL AND s.is_active = 1
    ORDER BY s.name COLLATE NOCASE
  `).all() as ItemRow[];
  return rows.filter((r) => wanted.has(r.id));
}

/**
 * How people count it: by the bottle (spirits, wine: ml or g with a bottle size), by the case (beer, Coke,
 * cigarettes: pieces with a case size), else kg / l / pieces.
 */
function countUnit(row: ItemRow): { unit: string; label: string; factor: number; kind: 'bottle' | 'case' | 'plain' } {
  const pack = row.pack_size && row.pack_size > 0 ? Number(row.pack_size) : 0;
  if ((row.base_unit === 'ml' || row.base_unit === 'g') && pack) return { unit: 'bottle', label: 'bottles', factor: pack, kind: 'bottle' };
  if (row.base_unit === 'each' && pack > 1) return { unit: 'case', label: 'cases', factor: pack, kind: 'case' };
  if (row.base_unit === 'ml') return { unit: 'l', label: 'l', factor: 1000, kind: 'plain' };
  if (row.base_unit === 'g') return { unit: 'kg', label: 'kg', factor: 1000, kind: 'plain' };
  return { unit: row.base_unit, label: row.base_unit === 'each' ? 'pcs' : row.base_unit, factor: 1, kind: 'plain' };
}

/* ── minimum and full levels (bar) ── */

const FULL_KEY = 'purchase_full_levels';
function fullLevels(): Record<string, number> {
  try { const v = JSON.parse(getSettingValue(FULL_KEY) || '{}'); return v && typeof v === 'object' ? v as Record<string, number> : {}; } catch { return {}; }
}

function toItem(db: Db, row: ItemRow): CountItem {
  const u = countUnit(row);
  const last = db.prepare(`SELECT MAX(created_at) AS at FROM supply_movements WHERE supply_id = ? AND movement_type = 'count'`).get(row.id) as { at: string | null };
  const full = fullLevels()[row.id];
  return {
    supply_id: row.id, name: row.name, name_km: row.name_km, unit: u.unit, unit_label: u.label, kind: u.kind, size: u.factor,
    base_unit: row.base_unit,
    on_hand: roundQuantity(Number(row.stock_quantity) / u.factor),
    low: row.low_stock_threshold !== null && Number(row.stock_quantity) <= Number(row.low_stock_threshold),
    min: row.low_stock_threshold === null ? null : roundQuantity(Number(row.low_stock_threshold) / u.factor),
    full: full === undefined ? null : roundQuantity(full / u.factor),
    vendor_id: row.vendor_id, vendor_name: row.vendor_name, last_count_at: last?.at ?? null,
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
    const results: Array<{ supply_id: string; name: string; unit_label: string; expected: number; counted: number; difference: number; base_unit: string; difference_base: number }> = [];
    for (const raw of input.counts as Array<Record<string, unknown>>) {
      const row = allowed.get(String(raw?.supply_id ?? ''));
      if (!row) throw new PurchasingError(400, 'That item is not on this list');
      const u = countUnit(row);
      const num = (v: unknown, max: number) => {
        if (v === undefined || v === null || v === '') return 0;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > max) throw new PurchasingError(400, `Check the number for ${row.name}`);
        return n;
      };
      // Bottles: full ones plus the open one (¼ ½ ¾ …). Cases: full cases plus loose ones. Else one number.
      let inBase: number;
      if (u.kind === 'bottle' && (raw?.full !== undefined || raw?.part !== undefined)) inBase = (num(raw?.full, 100_000) + num(raw?.part, 1)) * u.factor;
      else if (u.kind === 'case' && (raw?.full !== undefined || raw?.loose !== undefined)) inBase = num(raw?.full, 100_000) * u.factor + num(raw?.loose, 1_000_000);
      else {
        const q = num(raw?.quantity, 1_000_000);
        inBase = u.kind === 'plain' ? convertQuantity(q, u.unit, row.base_unit) : q * u.factor;
      }
      const counted = roundQuantity(inBase / u.factor);
      const expected = roundQuantity(Number(row.stock_quantity) / u.factor);
      const photo = Number(raw?.photo);
      recordSupplyMovement(db, {
        supplyId: row.id, movementType: 'count', quantity: roundQuantity(inBase), unit: row.base_unit,
        reason: `${kind === 'spot' ? 'Spot check (phone)' : 'Full count (phone)'}${Number.isInteger(photo) && photo > 0 ? ` · photo #${photo}` : ''}`, actorUserId,
        referenceType: kind === 'spot' ? 'purchasing_spot' : 'purchasing_count', referenceId: `${date}|${area}`,
      });
      results.push({ supply_id: row.id, name: row.name, unit_label: u.label, expected, counted, difference: roundQuantity(counted - expected), base_unit: row.base_unit, difference_base: roundQuantity(inBase - Number(row.stock_quantity)) });
    }
    return { area, kind, results };
  });
}

/* ── minimum / full, suggestions, and the bar's To order ─────────────── */

/** Sets an item's minimum and full (in bottles / cases / kg …) and, if given, the bottle or case size. */
export function setLevels(db: Db, input: { area?: unknown; supply_id?: unknown; min?: unknown; full?: unknown; size?: unknown }) {
  const area = areaOrThrow(input.area);
  const row = areaItems(db, area).find((r) => r.id === String(input.supply_id ?? ''));
  if (!row) throw new PurchasingError(404, 'That item is not on this list');
  return withTxn(() => {
    if (input.size !== undefined && input.size !== null && input.size !== '') {
      const size = Number(input.size);
      if (!Number.isFinite(size) || size <= 0 || size > 100_000) throw new PurchasingError(400, 'Check the bottle or case size');
      db.prepare('UPDATE supplies SET pack_size = ?, updated_at = ? WHERE id = ?').run(size, now(), row.id);
      row.pack_size = size;
    }
    const u = countUnit(row);
    const level = (v: unknown) => {
      if (v === undefined || v === null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new PurchasingError(400, 'Check the numbers');
      return roundQuantity(n * u.factor);
    };
    const min = level(input.min); const full = level(input.full);
    if (min !== null && full !== null && full <= min) throw new PurchasingError(400, 'Full must be more than the minimum');
    db.prepare('UPDATE supplies SET low_stock_threshold = ?, updated_at = ? WHERE id = ?').run(min, now(), row.id);
    const all = fullLevels();
    if (full === null) delete all[row.id]; else all[row.id] = full;
    upsertSettings({ [FULL_KEY]: JSON.stringify(all) });
    const fresh = areaItems(db, area).find((r) => r.id === row.id) as ItemRow;
    return toItem(db, fresh);
  });
}

/** From the last 14 days of sales: minimum ≈ 3 days, full ≈ 10 days (rounded up to whole bottles / cases). */
export function suggestLevels(db: Db, areaValue: unknown, supplyId: unknown) {
  const area = areaOrThrow(areaValue);
  const row = areaItems(db, area).find((r) => r.id === String(supplyId ?? ''));
  if (!row) throw new PurchasingError(404, 'That item is not on this list');
  const u = countUnit(row);
  const to = now();
  const from = new Date(Date.now() - 14 * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
  const use = salesUsage(db, { from, to }).get(row.id);
  const orderUnitToBase = row.base_unit === 'ml' || row.base_unit === 'g' ? 1000 : 1;
  const perDay = use ? (use.used * orderUnitToBase) / 14 : 0;
  const step = u.kind === 'plain' ? (u.factor === 1 ? 1 : 0.5) : 1;
  const up = (base: number) => Math.max(step, Math.ceil((base / u.factor) / step - 1e-9) * step);
  const min = up(perDay * 3);
  const full = Math.max(up(perDay * 10), min + step);
  return { supply_id: row.id, min, full, per_day: roundQuantity(perDay / u.factor), unit_label: u.label };
}

export interface ToOrderGroup {
  vendor_id: string | null; vendor_name: string; low_names: string[];
  items: Array<{ supply_id: string; name: string; name_km: string | null; on_hand: number; min: number | null; full: number | null; quantity: number; unit_label: string; low: boolean }>;
}

/**
 * The bar's To order: only suppliers where something is at or below its minimum; for those, every item of
 * theirs below full is topped up to full (one delivery). Nothing until the bar has been counted once.
 */
export function toOrder(db: Db, areaValue: unknown) {
  const area = areaOrThrow(areaValue);
  const items = areaItems(db, area).map((r) => ({ row: r, item: toItem(db, r) }));
  if (!items.some((i) => i.item.last_count_at)) return { area, needs_count: true, groups: [] as ToOrderGroup[], missing_levels: 0 };
  const groups = new Map<string, ToOrderGroup>();
  for (const { item } of items) {
    if (item.full === null) continue;
    const key = item.vendor_id ?? 'market';
    const g = groups.get(key) ?? { vendor_id: item.vendor_id, vendor_name: item.vendor_name ?? 'Market', low_names: [], items: [] };
    if (item.low) g.low_names.push(item.name);
    const need = item.full - item.on_hand;
    if (need > 0) {
      const step = item.kind === 'plain' && item.size !== 1 ? 0.5 : 1;
      g.items.push({ supply_id: item.supply_id, name: item.name, name_km: item.name_km, on_hand: item.on_hand, min: item.min, full: item.full, quantity: Math.ceil(need / step - 1e-9) * step, unit_label: item.unit_label, low: item.low });
    }
    groups.set(key, g);
  }
  const out = [...groups.values()].filter((g) => g.low_names.length > 0 && g.items.length > 0)
    .sort((a, b) => b.low_names.length - a.low_names.length || a.vendor_name.localeCompare(b.vendor_name));
  return { area, needs_count: false, groups: out, missing_levels: items.filter((i) => i.item.full === null).length };
}

/** Make order: the supplier's topped-up order goes to Ordering (To the suppliers) for the manager to send. */
export function makeOrder(db: Db, areaValue: unknown, vendorId: unknown, actorUserId: string) {
  const plan = toOrder(db, areaValue);
  const g = plan.groups.find((x) => (x.vendor_id ?? 'market') === String(vendorId ?? 'market'));
  if (!g) throw new PurchasingError(409, 'Nothing to order from this supplier right now');
  const rows = new Map(areaItems(db, plan.area).map((r) => [r.id, r]));
  const lines = g.items.map((i) => {
    const row = rows.get(i.supply_id) as ItemRow;
    const u = countUnit(row);
    return u.kind === 'plain'
      ? { supply_id: i.supply_id, quantity: i.quantity, unit: u.unit }
      : { supply_id: i.supply_id, quantity: i.quantity, unit: 'pack' };
  });
  return createPurchaseOrder(db, { vendor_id: g.vendor_id ?? undefined, lines, note: 'Bar: topped up to full' }, actorUserId);
}
