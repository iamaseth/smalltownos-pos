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
