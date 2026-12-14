/**
 * BackStreet Riverside — Top sellers: what sold most, what brought in most money and what made most
 * profit, for a period, with one tap from Reports.
 *
 * - Counts and sales from the same order lines as Reports (cancelled orders and voided lines left out).
 * - Profit = sales − cost, where the item's cost is known (a complete recipe, or a cost on the menu
 *   item). Items without a cost show "no cost yet"; they are never counted as zero profit.
 *   A cost more than 3 times the price is marked "check recipe" (a wrong pack size or price).
 * - Happy hour: "Angkor Draft Happy Hour" and "Angkor Draft · Happy Hour" count with "Angkor Draft"
 *   unless the owner unticks it. A combined line has a profit only when every part has a cost.
 * - Groups: Food = the Western, Asian and Snacks menu groups; Drinks = everything else; or one group.
 * - Slow sellers: items on the menu now that sold 0–2 times in the period.
 */
import Decimal from 'decimal.js';
import { getDatabase } from '../db';
import { cogsItems, menuUnitCosts, reportToday, shiftDate } from '../routes/reports';

type Db = ReturnType<typeof getDatabase>;

export const FOOD_GROUPS = ['WESTERN', 'ASIAN', 'SNACKS'];
const CHECK_COST_TIMES = 3;
const SLOW_MAX = 2;

export class TopSellersError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export interface TopSeller {
  name: string;
  group: string | null;
  quantity: number;
  sales: number;
  /** Null without a cost (or without permission to see costs). */
  profit: number | null;
  margin: number | null;
  /** Combined from several till items (happy hour). */
  parts: string[];
  checkRecipe: boolean;
}

export interface TopSellersReport {
  start: string;
  end: string;
  group: string;
  combineHappyHour: boolean;
  groups: string[];
  totals: { quantity: number; sales: number; items: number; withCost: number };
  items: TopSeller[];
  slow: { name: string; group: string | null; quantity: number }[];
  showsProfit: boolean;
}

const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
export const baseName = (name: string) => name.replace(/\s*[·\-–]?\s*happy\s*hour\s*/i, ' ').replace(/\s+/g, ' ').trim();

export function topSellers(input: { start?: unknown; end?: unknown; group?: unknown; combine?: unknown }, canSeeProfit: boolean, db: Db = getDatabase()): TopSellersReport {
  const end = isDate(input.end) ? input.end : reportToday();
  const start = isDate(input.start) ? input.start : shiftDate(end, -29);
  if (start > end) throw new TopSellersError(400, 'The start date is after the end date.');
  if (Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) > 400) throw new TopSellersError(400, 'Choose at most about a year.');
  const combine = input.combine !== 'false' && input.combine !== false;
  const group = typeof input.group === 'string' && input.group.trim() ? input.group.trim().slice(0, 40) : 'Everything';

  const categories = db.prepare('SELECT id, name, parent_id FROM categories').all() as { id: string; name: string; parent_id: string | null }[];
  const byId = new Map(categories.map((c) => [c.id, c]));
  const topGroup = (categoryId: string | null): string | null => {
    let c = categoryId ? byId.get(categoryId) : undefined;
    const seen = new Set<string>();
    while (c?.parent_id && byId.has(c.parent_id) && !seen.has(c.id)) { seen.add(c.id); c = byId.get(c.parent_id); }
    return c?.name ?? null;
  };
  const inGroup = (g: string | null): boolean => {
    if (group === 'Everything') return true;
    const up = (g ?? '').toUpperCase();
    if (group === 'Food') return FOOD_GROUPS.includes(up);
    if (group === 'Drinks') return !FOOD_GROUPS.includes(up);
    return up === group.toUpperCase();
  };

  const unitCosts = menuUnitCosts(db);
  const lines = cogsItems(db, start, end, unitCosts);
  type Acc = { name: string; group: string | null; quantity: Decimal; sales: Decimal; cost: Decimal; costKnown: boolean; parts: Set<string>; check: boolean };
  const acc = new Map<string, Acc>();
  const groupsSeen = new Set<string>();
  for (const l of lines) {
    const g = l.row.current_product_id ? topGroup(l.row.category_id) : null;
    if (g) groupsSeen.add(g);
    if (!inGroup(g)) continue;
    const name = combine ? baseName(l.name) : l.name;
    const key = name.toLowerCase();
    const a = acc.get(key) ?? { name, group: g, quantity: new Decimal(0), sales: new Decimal(0), cost: new Decimal(0), costKnown: true, parts: new Set<string>(), check: false };
    a.quantity = a.quantity.plus(l.quantity);
    a.sales = a.sales.plus(l.net);
    a.parts.add(l.name);
    if (l.cost === null) a.costKnown = false; else a.cost = a.cost.plus(l.cost);
    if (l.unitCost !== null && l.quantity > 0 && l.net > 0 && l.unitCost > CHECK_COST_TIMES * (l.net / l.quantity)) a.check = true;
    if (!a.group && g) a.group = g;
    acc.set(key, a);
  }
  const items: TopSeller[] = [...acc.values()].map((a) => {
    const profit = canSeeProfit && a.costKnown && !a.check ? a.sales.minus(a.cost) : null;
    return {
      name: a.name, group: a.group, quantity: a.quantity.toNumber(), sales: a.sales.toDecimalPlaces(2).toNumber(),
      profit: profit === null ? null : profit.toDecimalPlaces(2).toNumber(),
      margin: profit === null || a.sales.lte(0) ? null : profit.div(a.sales).times(100).toDecimalPlaces(1).toNumber(),
      parts: [...a.parts].sort(), checkRecipe: canSeeProfit && a.check,
    };
  }).filter((i) => i.quantity > 0).sort((x, y) => y.quantity - x.quantity || y.sales - x.sales);

  // Menu items that barely sold (or not at all), for menu cleanup.
  const sold = new Map(items.flatMap((i) => i.parts.map((p) => [p.toLowerCase(), i.quantity] as const)));
  const menu = db.prepare(`SELECT name, category_id FROM products WHERE is_active = 1 AND deleted_at IS NULL`).all() as { name: string; category_id: string | null }[];
  const slow = menu
    .map((p) => ({ name: p.name, group: topGroup(p.category_id), quantity: sold.get(p.name.toLowerCase()) ?? sold.get(baseName(p.name).toLowerCase()) ?? 0 }))
    .filter((p) => p.quantity <= SLOW_MAX && inGroup(p.group) && !/happy\s*hour/i.test(p.name))
    .sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name));

  return {
    start, end, group, combineHappyHour: combine,
    groups: ['Everything', 'Food', 'Drinks', ...[...groupsSeen].sort()],
    totals: {
      quantity: items.reduce((s, i) => s + i.quantity, 0),
      sales: new Decimal(items.reduce((s, i) => s + i.sales, 0)).toDecimalPlaces(2).toNumber(),
      items: items.length,
      withCost: items.filter((i) => i.profit !== null).length,
    },
    items, slow, showsProfit: canSeeProfit,
  };
}
