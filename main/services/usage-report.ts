import Decimal from 'decimal.js';
import type { getDatabase } from '../db';
import { supplyCostInUse } from './supply-cost';
import { roundQuantity, type SupplyUnit } from './units';

/** Ingredient usage estimated from the recipe movements sales wrote. Read-only; cost is today's cost in use. */

type Db = ReturnType<typeof getDatabase>;

export interface UsageUsedBy { product: string; quantity: number }
export interface UsageLine {
  supply_id: string;
  name: string;
  name_km: string | null;
  group_name: string | null;
  base_unit: SupplyUnit;
  used: number;
  per_day: number;
  unit_cost: number | null;
  cost: number | null;
  used_by: UsageUsedBy[];
}
export interface UsageReport {
  range: { from: string; to: string; days: number };
  lines: UsageLine[];
  totals: { ingredients: number; cost: number; missing_cost: number };
  coverage: { sales: number; with_recipe: number; product_stock: number; percent: number | null };
  missing_recipes: Array<{ product: string; quantity: number; sales: number }>;
}

/** reference_id is the order item id, or "id:updated_at" for restores written on cancel/void. */
const ORDER_ITEM_ID_SQL = "CAST(CASE WHEN instr(m.reference_id, ':') > 0 THEN substr(m.reference_id, 1, instr(m.reference_id, ':') - 1) ELSE m.reference_id END AS INTEGER)";

export function buildUsageReport(
  db: Db,
  input: { fromIso: string; toIso: string; from: string; to: string; days: number },
): UsageReport {
  const days = Math.max(1, Math.floor(input.days));
  const rows = db.prepare(`
    SELECT m.supply_id, oi.product_name, SUM(-m.quantity_delta) AS used
    FROM supply_movements m
    LEFT JOIN order_items oi ON m.reference_type = 'order_item' AND oi.id = ${ORDER_ITEM_ID_SQL}
    WHERE m.movement_type IN ('recipe_depletion', 'recipe_restore')
      AND m.created_at >= ? AND m.created_at < ?
    GROUP BY m.supply_id, oi.product_name
  `).all(input.fromIso, input.toIso) as Array<{ supply_id: string; product_name: string | null; used: number }>;

  const bySupply = new Map<string, { used: Decimal; by: Map<string, Decimal> }>();
  for (const row of rows) {
    const entry = bySupply.get(row.supply_id) ?? { used: new Decimal(0), by: new Map<string, Decimal>() };
    const used = new Decimal(Number(row.used) || 0);
    entry.used = entry.used.plus(used);
    const product = row.product_name || 'Unknown item';
    entry.by.set(product, (entry.by.get(product) ?? new Decimal(0)).plus(used));
    bySupply.set(row.supply_id, entry);
  }

  const supplyStmt = db.prepare('SELECT id, name, name_km, group_name, base_unit, stock_quantity, unit_cost FROM supplies WHERE id = ?');
  let totalCost = new Decimal(0);
  let missingCost = 0;
  const lines: UsageLine[] = [];
  for (const [supplyId, entry] of bySupply) {
    const used = roundQuantity(entry.used.toNumber());
    if (used <= 0) continue; // fully restored (cancelled) in this range
    const supply = supplyStmt.get(supplyId) as
      | { id: string; name: string; name_km: string | null; group_name: string | null; base_unit: SupplyUnit; stock_quantity: number; unit_cost: number | null }
      | undefined;
    const unitCost = supply ? supplyCostInUse(db, supply.id, supply.stock_quantity, supply.unit_cost).current : null;
    const cost = unitCost === null ? null : new Decimal(unitCost).times(used).toDecimalPlaces(2).toNumber();
    if (cost === null) missingCost += 1;
    else totalCost = totalCost.plus(cost);
    const usedBy = [...entry.by.entries()]
      .map(([product, quantity]) => ({ product, quantity: roundQuantity(quantity.toNumber()) }))
      .filter((u) => u.quantity > 0)
      .sort((a, b) => b.quantity - a.quantity || a.product.localeCompare(b.product));
    lines.push({
      supply_id: supplyId,
      name: supply?.name ?? 'Deleted ingredient',
      name_km: supply?.name_km ?? null,
      group_name: supply?.group_name ?? null,
      base_unit: supply?.base_unit ?? ('each' as SupplyUnit),
      used,
      per_day: roundQuantity(used / days),
      unit_cost: unitCost,
      cost,
      used_by: usedBy,
    });
  }
  lines.sort((a, b) => (a.group_name ?? '￿').localeCompare(b.group_name ?? '￿') || a.name.localeCompare(b.name));

  // Recipe coverage of sales, by net amount, same filter as the cost of goods report.
  const sales = db.prepare(`
    SELECT oi.product_name,
      SUM(oi.quantity) AS quantity, SUM(oi.total) AS net,
      MAX(CASE WHEN oi.recipe_snapshot IS NOT NULL THEN 1 ELSE 0 END) AS has_recipe,
      MAX(CASE WHEN oi.recipe_snapshot IS NULL AND oi.inventory_deducted_quantity > 0 THEN 1 ELSE 0 END) AS product_stock
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.created_at >= ? AND o.created_at < ? AND o.status != 'cancelled' AND oi.voided_at IS NULL
      AND oi.status NOT IN ('cancelled', 'voided', 'void_adjustment', 'refunded')
    GROUP BY oi.product_name, oi.recipe_snapshot IS NOT NULL, (oi.recipe_snapshot IS NULL AND oi.inventory_deducted_quantity > 0)
  `).all(input.fromIso, input.toIso) as Array<{ product_name: string; quantity: number; net: number; has_recipe: number; product_stock: number }>;
  let all = new Decimal(0);
  let withRecipe = new Decimal(0);
  let productStock = new Decimal(0);
  const missing = new Map<string, { quantity: number; sales: Decimal }>();
  for (const row of sales) {
    const net = new Decimal(Number(row.net) || 0);
    all = all.plus(net);
    if (row.has_recipe) { withRecipe = withRecipe.plus(net); continue; }
    if (row.product_stock) { productStock = productStock.plus(net); continue; }
    const m = missing.get(row.product_name) ?? { quantity: 0, sales: new Decimal(0) };
    m.quantity += Number(row.quantity) || 0;
    m.sales = m.sales.plus(net);
    missing.set(row.product_name, m);
  }

  return {
    range: { from: input.from, to: input.to, days },
    lines,
    totals: { ingredients: lines.length, cost: totalCost.toDecimalPlaces(2).toNumber(), missing_cost: missingCost },
    coverage: {
      sales: all.toDecimalPlaces(2).toNumber(),
      with_recipe: withRecipe.toDecimalPlaces(2).toNumber(),
      product_stock: productStock.toDecimalPlaces(2).toNumber(),
      percent: all.gt(0) ? withRecipe.div(all).times(100).toDecimalPlaces(0).toNumber() : null,
    },
    missing_recipes: [...missing.entries()]
      .map(([product, m]) => ({ product, quantity: m.quantity, sales: m.sales.toDecimalPlaces(2).toNumber() }))
      .sort((a, b) => b.quantity - a.quantity || b.sales - a.sales)
      .slice(0, 8),
  };
}
