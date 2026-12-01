import type { getDatabase } from '../db';
import { convertQuantity } from './units';

/**
 * Suggested order from sales: what the menu used, by recipe, over the last few full business days.
 * Draft recipes count too (they are only used to estimate here). Read-only: it never changes stock.
 */

type Db = ReturnType<typeof getDatabase>;

/** Menu groups that belong to the bar. Everything else is the kitchen's. */
const BAR_MENU = /(beer|drink|spirit|wine|cocktail|liquor|\bbar\b|coffee|\btea\b|juice|shake|smoothie|soft|water)/i;

export type SuggestArea = 'kitchen' | 'bar' | 'both';
export interface SuggestedLine {
  supply_id: string;
  name: string;
  name_km: string | null;
  base_unit: string;
  usual_vendor_name: string | null;
  area: SuggestArea;
  order_unit: string;
  per_day: number;
  suggested: number;
  estimate: boolean;
  used_by: string[];
}
export interface SuggestedOrder {
  days: number;
  cover: number;
  from: string;
  to: string;
  units_sold: number;
  units_with_recipe: number;
  coverage_percent: number | null;
  lines: SuggestedLine[];
}

export function addDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

const SALE_FILTER = "oi.created_at >= ? AND oi.created_at < ? AND oi.voided_at IS NULL AND COALESCE(oi.status, '') <> 'cancelled' AND COALESCE(o.status, '') <> 'cancelled'";

export function buildSuggestedOrder(
  db: Db,
  input: { fromIso: string; toIso: string; from: string; to: string; days: number; cover: number; area: 'kitchen' | 'bar' | null },
): SuggestedOrder {
  const days = Math.max(1, Math.floor(input.days));
  const cover = input.cover;
  const rows = db.prepare(`
    SELECT ri.supply_id, ri.unit, COALESCE(pc.name, c.name, '') AS menu_group, p.name AS product,
      SUM(oi.quantity * ri.quantity / COALESCE(NULLIF(r.yield_quantity, 0), 1)) AS used, MAX(r.is_active) AS any_active
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN products p ON p.id = oi.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    JOIN recipes r ON r.product_id = oi.product_id
    JOIN recipe_items ri ON ri.recipe_id = r.id
    WHERE ${SALE_FILTER}
    GROUP BY ri.supply_id, ri.unit, menu_group, p.name
  `).all(input.fromIso, input.toIso) as Array<{ supply_id: string; unit: string; menu_group: string; product: string; used: number; any_active: number }>;

  const supplies = new Map((db.prepare(`
    SELECT s.id, s.name, s.name_km, s.base_unit, v.name AS vendor_name
    FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    WHERE s.deleted_at IS NULL AND s.is_active = 1
  `).all() as Array<{ id: string; name: string; name_km: string | null; base_unit: string; vendor_name: string | null }>)
    .map((row) => [row.id, row]));

  const totals = new Map<string, { used: number; bar: boolean; kitchen: boolean; active: boolean; by: Map<string, number> }>();
  for (const row of rows) {
    const supply = supplies.get(row.supply_id);
    if (!supply) continue;
    let used: number;
    try {
      used = row.unit === supply.base_unit ? row.used : convertQuantity(row.used, row.unit as never, supply.base_unit as never);
    } catch {
      continue;
    }
    const t = totals.get(row.supply_id) ?? { used: 0, bar: false, kitchen: false, active: false, by: new Map() };
    t.used += used;
    if (BAR_MENU.test(row.menu_group)) t.bar = true; else t.kitchen = true;
    if (row.any_active) t.active = true;
    t.by.set(row.product, (t.by.get(row.product) ?? 0) + used);
    totals.set(row.supply_id, t);
  }

  const lines: SuggestedLine[] = [];
  for (const [id, t] of totals) {
    const supply = supplies.get(id)!;
    const area: SuggestArea = t.bar && t.kitchen ? 'both' : t.bar ? 'bar' : 'kitchen';
    if (input.area && area !== input.area && area !== 'both') continue;
    const orderUnit = supply.base_unit === 'g' ? 'kg' : supply.base_unit === 'ml' ? 'l' : supply.base_unit;
    const perDayBase = t.used / days;
    const perDay = orderUnit === supply.base_unit ? perDayBase : convertQuantity(perDayBase, supply.base_unit as never, orderUnit as never);
    const need = perDay * cover;
    if (!(need > 0)) continue;
    const step = orderUnit === 'each' ? 1 : 0.5;
    lines.push({
      supply_id: id,
      name: supply.name,
      name_km: supply.name_km,
      base_unit: supply.base_unit,
      usual_vendor_name: supply.vendor_name,
      area,
      order_unit: orderUnit,
      per_day: Math.round(perDay * 100) / 100,
      suggested: Math.max(step, Math.ceil(need / step - 1e-9) * step),
      estimate: !t.active,
      used_by: [...t.by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([product]) => product),
    });
  }
  const areaOrder: Record<SuggestArea, number> = { kitchen: 0, bar: 1, both: 2 };
  const weight = (l: SuggestedLine) => l.per_day * (l.order_unit === 'each' ? 0.1 : 1);
  lines.sort((a, b) => (areaOrder[a.area] - areaOrder[b.area]) || weight(b) - weight(a) || a.name.localeCompare(b.name));

  const sold = db.prepare(`
    SELECT COALESCE(SUM(oi.quantity), 0) AS units,
      COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM recipes r WHERE r.product_id = oi.product_id) THEN oi.quantity ELSE 0 END), 0) AS covered
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE ${SALE_FILTER}
  `).get(input.fromIso, input.toIso) as { units: number; covered: number };

  return {
    days,
    cover,
    from: input.from,
    to: input.to,
    units_sold: sold.units,
    units_with_recipe: sold.covered,
    coverage_percent: sold.units > 0 ? Math.round((100 * sold.covered) / sold.units) : null,
    lines,
  };
}
