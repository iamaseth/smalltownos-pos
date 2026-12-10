/**
 * Garnish: add one item (parsley, lime, coriander…) at an amount per plate to many dishes at once.
 *
 * Works for any restaurant: pick the item, the amount per plate, tick the dishes (or a whole menu group).
 * Each ticked dish gets a normal recipe line, so the garnish then flows into everything recipes already
 * feed (stock used, the kitchen list, What was used, food cost). Items used this way are remembered as
 * garnishes (setting 'garnish_supplies'), so reports can show garnish separately.
 *
 * A dish with no recipe yet gets a recipe with only the garnish; a later recipe upload still fills it
 * (see recipes.importRecipes: a garnish-only recipe counts as "no recipe yet").
 */
import { randomBytes } from 'crypto';
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { assertSupplyUnit, convertQuantity, type SupplyUnit } from './units';

type Db = ReturnType<typeof getDatabase>;

export class GarnishError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const KEY = 'garnish_supplies';
const MAX_DISHES = 500;
const DRINK_MENU = /(beer|drink|spirit|wine|cocktail|liquor|coffee|\btea\b|juice|shake|soft|water|whisk|vodka|\bgin\b|\brum\b|tequila|draft|bottle|\bcan\b|cider|craft|happy hour|cigar|shooter|aperitif|sparkling|\bred\b|\bwhite\b)/i;

/** The items used as garnish (supply ids). */
export function garnishSupplyIds(): string[] {
  try {
    const value = JSON.parse(getSettingValue(KEY) || '[]');
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch { return []; }
}

function rememberGarnish(supplyId: string): void {
  const ids = garnishSupplyIds();
  if (!ids.includes(supplyId)) upsertSettings({ [KEY]: JSON.stringify([...ids, supplyId]) });
}

export interface GarnishDish {
  id: string; name: string; group: string; has_recipe: boolean;
  /** Amount of this garnish per plate already in the recipe (in the item's own unit), or null. */
  per_plate: number | null;
}

export interface GarnishView {
  supply: { id: string; name: string; name_km: string | null; base_unit: SupplyUnit } | null;
  garnishes: Array<{ id: string; name: string; name_km: string | null }>;
  dishes: GarnishDish[];
}

function loadSupply(db: Db, supplyId: string) {
  const row = db.prepare('SELECT id, name, name_km, base_unit FROM supplies WHERE id = ? AND deleted_at IS NULL').get(supplyId) as
    { id: string; name: string; name_km: string | null; base_unit: SupplyUnit } | undefined;
  if (!row) throw new GarnishError(404, 'Item not found');
  return row;
}

/** The dishes on the menu (by menu group) and, for one garnish item, which already have it and how much. */
export function garnishView(db: Db, supplyId: string | null): GarnishView {
  const supply = supplyId ? loadSupply(db, supplyId) : null;
  const ids = garnishSupplyIds();
  const garnishes = ids.length
    ? (db.prepare(`SELECT id, name, name_km FROM supplies WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')}) ORDER BY name`).all(...ids) as GarnishView['garnishes'])
    : [];
  const rows = db.prepare(`
    SELECT p.id, p.name, COALESCE(c.name, 'Other') AS grp, COALESCE(pc.name, '') AS parent, r.id AS recipe_id, r.yield_quantity,
      (SELECT ri.quantity || '|' || ri.unit FROM recipe_items ri WHERE ri.recipe_id = r.id AND ri.supply_id = ? AND ri.group_name IS NULL LIMIT 1) AS line
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    LEFT JOIN recipes r ON r.product_id = p.id
    WHERE COALESCE(p.is_active, 1) = 1 AND (c.id IS NULL OR c.deleted_at IS NULL)
    ORDER BY COALESCE(c.sort_order, 999), grp, COALESCE(p.sort_order, 999), p.name
  `).all(supplyId ?? '') as Array<{ id: string; name: string; grp: string; parent: string; recipe_id: string | null; yield_quantity: number | null; line: string | null }>;
  // Food only: drinks menus (beer, wine, cocktails, coffee…) do not get kitchen garnish.
  const dishes = rows.filter((r) => !DRINK_MENU.test(r.parent) && !DRINK_MENU.test(r.grp)).map((r) => {
    let perPlate: number | null = null;
    if (r.line && supply) {
      const [q, unit] = r.line.split('|');
      try { perPlate = Math.round((convertQuantity(Number(q), unit, supply.base_unit) / (Number(r.yield_quantity) || 1)) * 1000) / 1000; } catch { perPlate = null; }
    }
    return { id: r.id, name: r.name, group: r.grp, has_recipe: Boolean(r.recipe_id), per_plate: perPlate };
  });
  return { supply, garnishes, dishes };
}

/**
 * Put the garnish on the ticked dishes (amount per plate) and take it off the unticked ones.
 * Returns how many dishes changed.
 */
export function saveGarnish(db: Db, input: { supply_id?: unknown; quantity?: unknown; unit?: unknown; add?: unknown; remove?: unknown }): { added: number; updated: number; removed: number } {
  const supply = loadSupply(db, String(input.supply_id ?? ''));
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 10000) throw new GarnishError(400, 'Amount per plate must be more than 0');
  let unit: SupplyUnit;
  try { unit = assertSupplyUnit(input.unit, 'unit'); } catch { throw new GarnishError(400, 'Choose a unit: g, kg, ml, l or each'); }
  try { convertQuantity(quantity, unit, supply.base_unit); } catch { throw new GarnishError(400, `${supply.name} is counted in ${supply.base_unit}; that unit does not fit`); }
  const list = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))].slice(0, MAX_DISHES) : []);
  const add = list(input.add);
  const remove = list(input.remove).filter((id) => !add.includes(id));
  const at = now();
  const result = { added: 0, updated: 0, removed: 0 };
  withTxn(() => {
    for (const productId of add) {
      if (!db.prepare('SELECT 1 FROM products WHERE id = ?').get(productId)) continue;
      let recipe = db.prepare('SELECT id, yield_quantity FROM recipes WHERE product_id = ?').get(productId) as { id: string; yield_quantity: number } | undefined;
      if (!recipe) {
        const id = `rcp_${randomBytes(9).toString('hex')}`;
        db.prepare('INSERT INTO recipes (id, product_id, yield_quantity, is_active, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)').run(id, productId, at, at);
        recipe = { id, yield_quantity: 1 };
      }
      // The recipe may make more than one plate: the line is per plate times what it makes.
      const lineQty = Math.round(quantity * (Number(recipe.yield_quantity) || 1) * 1000) / 1000;
      const existing = db.prepare('SELECT id FROM recipe_items WHERE recipe_id = ? AND supply_id = ? AND group_name IS NULL').get(recipe.id, supply.id) as { id: string } | undefined;
      if (existing) {
        db.prepare('UPDATE recipe_items SET quantity = ?, unit = ? WHERE id = ?').run(lineQty, unit, existing.id);
        result.updated += 1;
      } else {
        db.prepare('INSERT INTO recipe_items (id, recipe_id, supply_id, group_name, quantity, unit, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)')
          .run(`rci_${randomBytes(9).toString('hex')}`, recipe.id, supply.id, lineQty, unit, at);
        result.added += 1;
      }
      db.prepare('UPDATE recipes SET updated_at = ? WHERE id = ?').run(at, recipe.id);
    }
    for (const productId of remove) {
      const recipe = db.prepare('SELECT id FROM recipes WHERE product_id = ?').get(productId) as { id: string } | undefined;
      if (!recipe) continue;
      const changed = db.prepare('DELETE FROM recipe_items WHERE recipe_id = ? AND supply_id = ? AND group_name IS NULL').run(recipe.id, supply.id).changes;
      if (!changed) continue;
      result.removed += 1;
      // A recipe that only had this garnish goes away, so the dish is back to "no recipe yet".
      const left = Number((db.prepare('SELECT COUNT(*) AS n FROM recipe_items WHERE recipe_id = ?').get(recipe.id) as { n: number }).n);
      if (left === 0) db.prepare('DELETE FROM recipes WHERE id = ?').run(recipe.id);
      else db.prepare('UPDATE recipes SET updated_at = ? WHERE id = ?').run(at, recipe.id);
    }
    rememberGarnish(supply.id);
  });
  return result;
}

/** Recipes whose every line is a garnish: for the recipe upload, these still count as "no recipe yet". */
export function garnishOnlyRecipeProducts(db: Db): Set<string> {
  const ids = garnishSupplyIds();
  if (ids.length === 0) return new Set();
  const marks = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT r.product_id FROM recipes r
    WHERE EXISTS (SELECT 1 FROM recipe_items ri WHERE ri.recipe_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM recipe_items ri WHERE ri.recipe_id = r.id AND (ri.group_name IS NOT NULL OR ri.supply_id NOT IN (${marks})))
  `).all(...ids) as Array<{ product_id: string }>;
  return new Set(rows.map((r) => r.product_id));
}

/* ── The garnish grid: every dish down the side, every garnish across the top ── */

/** Garnishes the grid starts with when none are set yet: what most kitchens put on a plate. */
const STARTER_NAMES = [/^parsley/i, /^coriander/i, /^spring onion/i, /^lime$/i, /^chil+i fresh|^fresh chil+i|^chil+i$/i];

/** A sensible amount per plate for a new column, by the item's unit. */
function starterAmount(unit: SupplyUnit): { quantity: number; unit: SupplyUnit } {
  if (unit === 'each') return { quantity: 1, unit: 'each' };
  if (unit === 'l' || unit === 'ml') return { quantity: 5, unit: 'ml' };
  return { quantity: 2, unit: 'g' };
}

/** Grams for kg items and ml for litre items: a garnish is a small amount. */
function plateUnit(unit: SupplyUnit): SupplyUnit {
  if (unit === 'kg' || unit === 'g') return 'g';
  if (unit === 'l' || unit === 'ml') return 'ml';
  return 'each';
}

export interface GridColumn {
  id: string; name: string; name_km: string | null; base_unit: SupplyUnit;
  /** The usual amount per plate for this column, in `unit`. */
  quantity: number; unit: SupplyUnit;
}
export interface GridDish {
  id: string; name: string; name_km: string | null; group: string; has_recipe: boolean;
  /** Garnish id → amount per plate already in the recipe (in the column's unit). */
  ticks: Record<string, number>;
}
export interface GarnishGrid { columns: GridColumn[]; dishes: GridDish[] }

function columnIds(db: Db, extra: string[] = []): string[] {
  const ids = [...garnishSupplyIds(), ...extra];
  if (ids.length === 0) {
    const all = db.prepare('SELECT id, name FROM supplies WHERE deleted_at IS NULL AND is_active = 1 ORDER BY name').all() as Array<{ id: string; name: string }>;
    for (const pattern of STARTER_NAMES) {
      const hit = all.find((s) => pattern.test(s.name.trim()));
      if (hit) ids.push(hit.id);
    }
  }
  return [...new Set(ids)];
}

/** The grid: food dishes by menu group, the garnish columns, and which dish already has which. */
export function garnishGrid(db: Db, extra: string[] = []): GarnishGrid {
  const ids = columnIds(db, extra);
  const supplies = ids.length
    ? (db.prepare(`SELECT id, name, name_km, base_unit FROM supplies WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Array<{ id: string; name: string; name_km: string | null; base_unit: SupplyUnit }>)
    : [];
  const ordered = ids.map((id) => supplies.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
  const rows = db.prepare(`
    SELECT p.id, p.name, p.name_km, COALESCE(c.name, 'Other') AS grp, COALESCE(pc.name, '') AS parent, r.id AS recipe_id, r.yield_quantity
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    LEFT JOIN recipes r ON r.product_id = p.id
    WHERE COALESCE(p.is_active, 1) = 1 AND (c.id IS NULL OR c.deleted_at IS NULL)
    ORDER BY COALESCE(c.sort_order, 999), grp, COALESCE(p.sort_order, 999), p.name
  `).all() as Array<{ id: string; name: string; name_km: string | null; grp: string; parent: string; recipe_id: string | null; yield_quantity: number | null }>;
  const lines = db.prepare('SELECT supply_id, quantity, unit FROM recipe_items WHERE recipe_id = ? AND group_name IS NULL');
  const counts = new Map<string, Map<number, number>>();
  const dishes: GridDish[] = rows.filter((r) => !DRINK_MENU.test(r.parent) && !DRINK_MENU.test(r.grp)).map((r) => {
    const ticks: Record<string, number> = {};
    if (r.recipe_id) {
      for (const line of lines.all(r.recipe_id) as Array<{ supply_id: string; quantity: number; unit: string }>) {
        const column = ordered.find((s) => s.id === line.supply_id);
        if (!column) continue;
        try {
          const per = Math.round((convertQuantity(Number(line.quantity), line.unit, plateUnit(column.base_unit)) / (Number(r.yield_quantity) || 1)) * 1000) / 1000;
          ticks[column.id] = per;
          const seen = counts.get(column.id) ?? new Map<number, number>();
          seen.set(per, (seen.get(per) ?? 0) + 1);
          counts.set(column.id, seen);
        } catch { /* a unit that does not convert is left alone */ }
      }
    }
    return { id: r.id, name: r.name, name_km: r.name_km, group: r.grp, has_recipe: Boolean(r.recipe_id), ticks };
  });
  const columns: GridColumn[] = ordered.map((s) => {
    const seen = counts.get(s.id);
    const usual = seen ? [...seen.entries()].sort((a, b) => b[1] - a[1])[0][0] : null;
    const start = starterAmount(s.base_unit);
    return { id: s.id, name: s.name, name_km: s.name_km, base_unit: s.base_unit, quantity: usual ?? start.quantity, unit: usual === null ? start.unit : plateUnit(s.base_unit) };
  });
  return { columns, dishes };
}

/**
 * Save the whole grid. For each column: newly ticked dishes get the garnish at the column's amount;
 * unticked dishes lose it. When a column's amount changed, dishes that had the old amount move to the
 * new one; a dish whose recipe has its own amount (e.g. from a full recipe upload) keeps it.
 */
export function saveGarnishGrid(db: Db, input: { columns?: unknown; ticks?: unknown; before?: unknown }): { added: number; updated: number; removed: number } {
  const columns = Array.isArray(input.columns) ? input.columns.slice(0, 20) : [];
  const ticks = (input.ticks && typeof input.ticks === 'object' ? input.ticks : {}) as Record<string, unknown>;
  const before = (input.before && typeof input.before === 'object' ? input.before : {}) as Record<string, unknown>;
  const current = garnishGrid(db, columns.map((c) => String((c as { id?: unknown })?.id ?? '')).filter(Boolean));
  const dishIds = new Set(current.dishes.map((d) => d.id));
  const total = { added: 0, updated: 0, removed: 0 };
  withTxn(() => { for (const raw of columns) {
    const col = (raw ?? {}) as { id?: unknown; quantity?: unknown; unit?: unknown };
    const id = String(col.id ?? '');
    const known = current.columns.find((c) => c.id === id);
    if (!known) throw new GarnishError(404, 'Item not found');
    const quantity = Number(col.quantity);
    const unit = col.unit ?? known.unit;
    const oldAmount = Number(before[id]);
    const wantedRaw = ticks[id];
    const wanted = new Set(Array.isArray(wantedRaw) ? wantedRaw.map(String).filter((d) => dishIds.has(d)) : []);
    const add: string[] = []; const remove: string[] = [];
    for (const dish of current.dishes) {
      const has = dish.ticks[id] !== undefined;
      if (wanted.has(dish.id) && !has) add.push(dish.id);
      else if (!wanted.has(dish.id) && has) remove.push(dish.id);
      // Amount changed for the column: dishes on the old amount follow it.
      else if (wanted.has(dish.id) && has && Number.isFinite(oldAmount) && dish.ticks[id] === oldAmount && oldAmount !== quantity) add.push(dish.id);
    }
    rememberGarnish(id);
    if (add.length === 0 && remove.length === 0) continue;
    const r = saveGarnish(db, { supply_id: id, quantity, unit, add, remove });
    total.added += r.added; total.updated += r.updated; total.removed += r.removed;
  } });
  return total;
}

/** Khmer names for dishes (from the grid, or a list someone translated). */
export function setDishKhmerNames(db: Db, input: unknown): { saved: number } {
  const items = Array.isArray(input) ? input.slice(0, 1000) : [];
  const update = db.prepare('UPDATE products SET name_km = ?, updated_at = ? WHERE id = ?');
  const at = now();
  let saved = 0;
  withTxn(() => {
    for (const raw of items) {
      const item = (raw ?? {}) as { id?: unknown; name_km?: unknown };
      if (typeof item.id !== 'string' || typeof item.name_km !== 'string') continue;
      const km = item.name_km.trim().slice(0, 120);
      saved += update.run(km || null, at, item.id).changes;
    }
  });
  return { saved };
}
