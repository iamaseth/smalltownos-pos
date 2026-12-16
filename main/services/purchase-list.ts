/**
 * BackStreet purchase list: one shared list per business day, with a simple view for each job.
 *
 * - The register fills the kitchen's and the bar's part from what sold (first time each area opens the day).
 * - Kitchen / bar staff change amounts (0 takes a line off), add by voice or by name, and tap Done.
 * - A word nobody knows yet stays as words (supply_id NULL). Only a manager turns it into an ingredient:
 *   "This is…" links it to one we have, "Make it a new item" creates one after a look-alike check.
 *   Nothing is linked or created on its own, so no duplicate ingredients.
 * - The manager can move a line to another vendor, for this list only or from now on.
 * - Send makes one draft order per vendor (plus one Market list for the rest), using the orders that
 *   already exist, so the vendor link, receiving and bills work as before. Sent lines are locked.
 * - The register's lines are suggestions: the kitchen (or bar) ticks what to order today and only ticked
 *   lines are sent. What is not ticked stays on the list and adds up with the next days' sales (each item
 *   counts its sales from its own last order), until someone ticks it.
 */
import { dayBoundsInTimezone, getDatabase, getSettingValue, localDateInTimezone, now, tenantBusinessDayStartTime, upsertSettings, withTxn } from '../db';
import { resolveRegionalSnapshot } from '../countries';
import { createSupply, getSupply, type SupplyRecord } from './supplies';
import { convertQuantity, isSupplyUnit, roundQuantity } from './units';
import { photoUrl, photoVersions } from './item-photos';
import { createPurchaseOrder, markOrdered, MARKET_VENDOR_NAME, PurchasingError, rememberWord } from './purchasing';
import { namesLookAlike, normalizeName } from '../../shared/purchasing';

type Db = ReturnType<typeof getDatabase>;
export type Area = 'kitchen' | 'bar';

const PEOPLE_KEY = 'purchase_list_people';
const CUTOFF_KEY = 'purchase_list_cutoff';
const DEFAULT_CUTOFF = '15:00';
const MAX_ADD = 50;
const MARKET = 'market';
const LINE_UNITS = ['each', 'g', 'kg', 'ml', 'l', 'pack'];

export function isArea(value: unknown): value is Area {
  return value === 'kitchen' || value === 'bar';
}

/* ── who is kitchen and who is bar (kept on the server: phones forget) ── */

function people(): Record<string, Area> {
  try {
    const parsed = JSON.parse(getSettingValue(PEOPLE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => isArea(v))) as Record<string, Area>;
  } catch {
    return {};
  }
}

export function areaOf(userId: string): Area | null {
  return people()[userId] ?? null;
}

export function setAreaOf(userId: string, area: unknown): Area {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  const next = { ...people(), [userId]: area };
  upsertSettings({ [PEOPLE_KEY]: JSON.stringify(next) });
  return area;
}

/* ── each person's language on the Purchasing screens (kept on the server: shared phones) ── */

const LANG_KEY = 'purchase_lang_people';
export type ScreenLang = 'km' | 'en';

function langs(): Record<string, ScreenLang> {
  try {
    const parsed = JSON.parse(getSettingValue(LANG_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => v === 'km' || v === 'en')) as Record<string, ScreenLang>;
  } catch {
    return {};
  }
}

/** Khmer by default; English once the person taps EN. */
export function langOf(userId: string): ScreenLang {
  return langs()[userId] ?? 'km';
}

export function setLangOf(userId: string, lang: unknown): ScreenLang {
  if (lang !== 'km' && lang !== 'en') throw new PurchasingError(400, 'Choose km or en');
  upsertSettings({ [LANG_KEY]: JSON.stringify({ ...langs(), [userId]: lang }) });
  return lang;
}

export function cutoffTime(): string {
  const value = (getSettingValue(CUTOFF_KEY) || '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : DEFAULT_CUTOFF;
}

/* ── the day's list ───────────────────────────────────────────────────── */

function timezone(): string {
  try {
    return resolveRegionalSnapshot({
      country: getSettingValue('country') ?? undefined,
      currency: getSettingValue('currency') ?? undefined,
      timezone: getSettingValue('timezone') ?? undefined,
    }).timezone || 'Asia/Phnom_Penh';
  } catch { return 'Asia/Phnom_Penh'; }
}

export function businessToday(db: Db): string {
  return localDateInTimezone(new Date(), timezone(), tenantBusinessDayStartTime(db));
}

function addDays(date: string, delta: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const stepOf = (unit: string) => (unit === 'g' || unit === 'ml' ? 100 : unit === 'kg' || unit === 'l' ? 0.5 : 1);
const orderUnitOf = (baseUnit: string) => (baseUnit === 'g' ? 'kg' : baseUnit === 'ml' ? 'l' : baseUnit);

function listId(db: Db, date: string): number {
  const found = db.prepare('SELECT id FROM purchase_lists WHERE list_date = ?').get(date) as { id: number } | undefined;
  if (found) return found.id;
  return Number(db.prepare('INSERT INTO purchase_lists (list_date, created_at) VALUES (?, ?)').run(date, now()).lastInsertRowid);
}

function areaRow(db: Db, id: number, area: Area) {
  db.prepare('INSERT OR IGNORE INTO purchase_list_areas (list_id, area) VALUES (?, ?)').run(id, area);
  return db.prepare('SELECT seeded_at, done_at, done_by FROM purchase_list_areas WHERE list_id = ? AND area = ?').get(id, area) as
    { seeded_at: string | null; done_at: string | null; done_by: string | null };
}

/* ── which sales the list covers: everything since the last order (continuous, never counted twice) ── */

const CUT_KEY = 'purchase_list_cut';
const BAR_MENU = /(beer|drink|spirit|wine|cocktail|liquor|bar\b|coffee|tea\b|juice|shake|soft|water)/i;

/** When each area's sales were last ordered up to: { kitchen: '2026-12-09 07:00:00', bar: … } (UTC). */
function cuts(): Partial<Record<Area, string>> {
  try {
    const parsed = JSON.parse(getSettingValue(CUT_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed as Partial<Record<Area, string>> : {};
  } catch { return {}; }
}

/** From the last order (or, the very first time, the start of yesterday) up to now. */
export function salesWindow(db: Db, area: Area): { from: string; to: string; first: boolean } {
  const cut = cuts()[area];
  if (cut) return { from: cut, to: now(), first: false };
  // Sent before the starting point was kept: start from the last time this area's list was sent.
  const lastSent = (db.prepare(`
    SELECT MAX(o.created_at) AS at FROM purchase_list_lines l JOIN purchase_orders o ON o.id = l.order_id WHERE l.area = ?
  `).get(area) as { at: string | null } | undefined)?.at;
  if (lastSent) return { from: lastSent, to: now(), first: false };
  const [from] = dayBoundsInTimezone(addDays(businessToday(db), -1), timezone(), tenantBusinessDayStartTime(db));
  return { from, to: now(), first: true };
}

/* ── kitchen groups: the chef does not need the supplier, just the kind of thing ── */

export type ItemGroup = 'meat' | 'veg' | 'bread' | 'dairy' | 'dry' | 'sauce' | 'drinks' | 'other';
const GROUP_WORDS: Array<[ItemGroup, RegExp]> = [
  ['drinks', /(juice|\bwater\b|soda|coke|fanta|beer|\bale\b|cider|kölsch|lager|stout|wine|\bgin\b|\brum\b|vodka|whisk|curacao|liqueur|spiced|squeezed|\btea\b)/i],
  ['dairy', /(\beggs?\b|milk|cheese|butter|cream|yog|mozzarella|parmesan|cheddar)/i],
  ['sauce', /(sauce|ketchup|mayo|mustard|vinegar|\bjam\b|honey|dressing|paste|syrup)/i],
  ['meat', /(beef|pork|chicken|duck|lamb|frog|mince|bacon|ham\b|sausage|hot ?dog|pepperoni|steak|fish|salmon|tuna|prawn|shrimp|lobster|squid|crab|clam|mussel|seafood|meat|ribs|liver)/i],
  ['bread', /(bread|bun|baguette|croissant|tortilla|wrap|pita|toast|dough|pastry|wrapper)/i],
  ['dry', /(rice|flour|sugar|salt|black pepper|white pepper|peppercorn|powder|flakes|dried|spice|noodle|pasta|spaghetti|tagliatelle|penne|oil|lentil|oat|cereal|starch|seed|peanut|nut\b|coffee|tea\b|tea leaves|cumin|paprika|curry|cinnamon|stock)/i],
  ['veg', /(tomato|onion|garlic|lettuce|cabbage|carrot|potato|fries|cucumber|pepper|chili|chilli|lemon|lime|herb|parsley|coriander|cilantro|basil|mint|ginger|lemongrass|galangal|mushroom|spinach|morning glory|sprout|vegetable|fruit|banana|mango|pineapple|avocado|apple|orange|kaffir|leaf|leaves|shallot|spring onion|eggplant|pumpkin|corn|coconut|melon|jackfruit|papaya)/i],
];
/** The group an item belongs to: its ingredient group if one is set, else guessed from its name. */
export function itemGroup(name: string, groupName: string | null | undefined): ItemGroup {
  const set = (groupName ?? '').toLowerCase();
  for (const [g, re] of GROUP_WORDS) if (set && re.test(set)) return g;
  for (const [g, re] of GROUP_WORDS) if (re.test(name)) return g;
  return 'other';
}

/**
 * Drinks belong to the bar, not the kitchen (orange juice, soda water…), even when a kitchen dish uses them.
 * Counted: the bar already orders it by its levels (Bar → To order), so it is not put on the bar's list too.
 */
/** Cans, bottles and alcohol: bar stock, ordered by counting (Bar → To order), never from sales. */
const BAR_STOCK = /(beer|\bale\b|cider|stout|lager|kölsch|draft|wine|\bgin\b|\brum\b|vodka|whisk|tequila|brandy|liqueur|curacao|\(can\)|bottle|\bbtl\b|coke|soda|tonic|fanta|sprite)/i;
function drinkInfo(db: Db, supplyId: string): { drink: boolean; counted: boolean } {
  const row = db.prepare('SELECT name, group_name, low_stock_threshold FROM supplies WHERE id = ?').get(supplyId) as
    { name: string; group_name: string | null; low_stock_threshold: number | null } | undefined;
  if (!row) return { drink: false, counted: false };
  let full: Record<string, unknown> = {};
  try { full = JSON.parse(getSettingValue('purchase_full_levels') || '{}') as Record<string, unknown>; } catch { full = {}; }
  const stock = BAR_STOCK.test(row.name);
  return { drink: itemGroup(row.name, row.group_name) === 'drinks', counted: stock || row.low_stock_threshold !== null || full[supplyId] !== undefined };
}

export interface DishUse { name: string; sold: number; used: number }
interface Usage { used: number; unit: string; bar: boolean; kitchen: boolean; dishes: DishUse[] }

/**
 * What the menu used on these days, from the register's sales and the recipes:
 * per ingredient, the amount (in kg / l / each) and which dishes used it (10 Hamburger, 2 Steak).
 */
export function salesUsage(db: Db, window: { from: string; to: string }): Map<string, Usage> {
  const query = db.prepare(`
    SELECT ri.supply_id, ri.unit, p.name AS dish, COALESCE(pc.name, c.name, '') AS menu_group,
      SUM(oi.quantity) AS sold,
      SUM(oi.quantity * ri.quantity / COALESCE(NULLIF(r.yield_quantity, 0), 1)) AS used
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    JOIN products p ON p.id = oi.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    JOIN recipes r ON r.product_id = oi.product_id
    JOIN recipe_items ri ON ri.recipe_id = r.id AND ri.supply_id IS NOT NULL
    WHERE oi.created_at >= ? AND oi.created_at <= ?
      AND oi.voided_at IS NULL AND COALESCE(oi.status, '') <> 'cancelled' AND COALESCE(o.status, '') <> 'cancelled'
    GROUP BY ri.supply_id, ri.unit, p.id
  `);
  const baseOf = db.prepare('SELECT base_unit FROM supplies WHERE id = ? AND deleted_at IS NULL AND is_active = 1');
  const bases = new Map<string, string | null>();
  const out = new Map<string, Usage & { dishMap: Map<string, { sold: number; used: number }> }>();
  {
    const rows = query.all(window.from, window.to) as Array<{ supply_id: string; unit: string; dish: string; menu_group: string; sold: number; used: number }>;
    for (const row of rows) {
      if (!bases.has(row.supply_id)) bases.set(row.supply_id, (baseOf.get(row.supply_id) as { base_unit: string } | undefined)?.base_unit ?? null);
      const base = bases.get(row.supply_id);
      if (!base) continue;
      const unit = orderUnitOf(base);
      let used: number;
      try { used = row.unit === unit ? row.used : convertQuantity(row.used, row.unit, unit); } catch { continue; }
      const u = out.get(row.supply_id) ?? { used: 0, unit, bar: false, kitchen: false, dishes: [], dishMap: new Map<string, { sold: number; used: number }>() };
      u.used += used;
      if (BAR_MENU.test(row.menu_group)) u.bar = true; else u.kitchen = true;
      const dish = u.dishMap.get(row.dish) ?? { sold: 0, used: 0 };
      u.dishMap.set(row.dish, { sold: dish.sold + row.sold, used: dish.used + used });
      out.set(row.supply_id, u);
    }
  }
  const result = new Map<string, Usage>();
  for (const [id, u] of out) {
    const dishes = [...u.dishMap.entries()]
      .map(([name, d]) => ({ name, sold: Math.round(d.sold * 100) / 100, used: Math.round(d.used * 100) / 100 }))
      .sort((x, y) => y.used - x.used);
    result.set(id, { used: u.used, unit: u.unit, bar: u.bar, kitchen: u.kitchen, dishes });
  }
  return result;
}

const fitsArea = (u: Usage, area: Area) => (area === 'bar' ? u.bar : u.kitchen);

/**
 * What the menu used for this area's list: all sales since the area's last order, except items sent on their
 * own while the rest waited, which count from their own send. `today` is the part sold since today's business
 * day started (the rest was carried from earlier days).
 */
function listUsage(db: Db, area: Area): { all: Map<string, Usage>; today: Map<string, Usage> } {
  const window = salesWindow(db, area);
  const all = salesUsage(db, window);
  const own = partialSent()[area] ?? {};
  // "Earlier" = before the last time this area's list was sent (lines not ticked then). After a full send nothing is earlier.
  const lastSend = Object.values(own).reduce((m, v) => (v > m ? v : m), window.from);
  const byFrom = new Map<string, string[]>();
  for (const [supplyId, from] of Object.entries(own)) {
    const f = from > window.from ? from : window.from;
    byFrom.set(f, [...(byFrom.get(f) ?? []), supplyId]);
  }
  for (const [from, ids] of byFrom) {
    const u = salesUsage(db, { from, to: window.to });
    for (const supplyId of ids) { const x = u.get(supplyId); if (x) all.set(supplyId, x); else all.delete(supplyId); }
  }
  const today = new Map<string, Usage>();
  const todayFrom = lastSend;
  const t = salesUsage(db, { from: todayFrom, to: window.to });
  for (const [supplyId, u] of t) {
    const from = own[supplyId];
    if (from && from > todayFrom) { const x = all.get(supplyId); if (x) today.set(supplyId, x); continue; }
    today.set(supplyId, u);
  }
  return { all, today };
}

/**
 * Fills the list from what the menu used since the last order, and keeps it up to date as sales come in.
 * Only things used at least half a step (¼ kg, ¼ l, half a piece): a pinch of pepper is not bought every
 * time, and a long list is hard to read. Lines a person typed, changed, added or took off are never touched.
 */
function refresh(db: Db, id: number, area: Area): void {
  // The bar orders counted bottles and cases by its levels (Bar → To order); from sales it only gets the
  // drinks nobody counts (juice, soda water…). The kitchen never gets drinks.
  const window = salesWindow(db, area);
  const usage = listUsage(db, area).all;
  // Only this list's lines count: anything changed or taken off before the last order belongs to the old list.
  const lines = (db.prepare(`
    SELECT id, supply_id, quantity, source, updated_by, removed_at, order_id, updated_at FROM purchase_list_lines
    WHERE list_id = ? AND area = ? AND supply_id IS NOT NULL
  `).all(id, area) as Array<{ id: number; supply_id: string; quantity: number; source: string; updated_by: string | null; removed_at: string | null; order_id: number | null; updated_at: string }>)
    .filter((l) => l.order_id !== null || !l.removed_at || l.updated_at > window.from);
  const bySupply = new Map<string, typeof lines>();
  for (const l of lines) bySupply.set(l.supply_id, [...(bySupply.get(l.supply_id) ?? []), l]);
  const at = now();
  const insert = db.prepare(`
    INSERT INTO purchase_list_lines (list_id, area, supply_id, quantity, unit, source, added_by, updated_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pos', NULL, NULL, ?, ?)
  `);
  const setQty = db.prepare('UPDATE purchase_list_lines SET quantity = ?, removed_at = NULL, updated_at = ? WHERE id = ?');
  const drop = db.prepare('UPDATE purchase_list_lines SET removed_at = ?, updated_at = ? WHERE id = ?');
  const wanted = new Map<string, { quantity: number; unit: string }>();
  for (const [supplyId, u] of usage) {
    const d = drinkInfo(db, supplyId);
    if (area === 'kitchen' && (d.drink || !fitsArea(u, area))) continue;
    if (area === 'bar' && (!d.drink || d.counted)) continue;
    const step = u.unit === 'each' ? 1 : 0.5;
    if (u.used < stepOf(u.unit) / 2) continue;
    wanted.set(supplyId, { quantity: Math.max(step, Math.ceil(u.used / step - 1e-9) * step), unit: u.unit });
  }
  for (const [supplyId, want] of wanted) {
    const mine = (bySupply.get(supplyId) ?? []).filter((l) => l.order_id === null);
    if (mine.some((l) => l.updated_by !== null || l.source !== 'pos')) continue; // a person has it in hand
    const auto = mine.find((l) => l.source === 'pos');
    if (auto) { if (auto.quantity !== want.quantity || auto.removed_at) setQty.run(want.quantity, at, auto.id); }
    else insert.run(id, area, supplyId, want.quantity, want.unit, at, at);
  }
  // Filled by the register earlier but no longer used enough (e.g. right after an order): off the list.
  for (const l of lines) {
    if (l.source === 'pos' && l.updated_by === null && l.order_id === null && !l.removed_at && !wanted.has(l.supply_id)) drop.run(at, at, l.id);
  }
  db.prepare('UPDATE purchase_list_areas SET seeded_at = COALESCE(seeded_at, ?) WHERE list_id = ? AND area = ?').run(at, id, area);
}

export interface ListLine {
  id: number; area: Area; supply_id: string | null; name: string; name_km: string | null; said: string | null; is_new: boolean;
  quantity: number; unit: string; step: number; source: 'pos' | 'staff'; photo: string | null; sent: boolean;
  /** From the register on the list's days: how much the menu used, and which dishes (10 Hamburger, 2 Steak). */
  used: number | null; used_by: DishUse[];
  ordered_at: string | null; edited: boolean;
  /** The kind of thing (meat & seafood, vegetables, breads…), for the kitchen's groups. */
  group: ItemGroup;
  /** Ticked to order today. Only ticked lines are sent. */
  picked: boolean;
  /** Of `used`, how much was sold before today (carried, not ordered yet). */
  used_before: number | null;
  added_by_name: string | null; vendor_key: string; vendor_name: string; vendor_choice: string | null; usual_vendor_name: string | null;
}


function readLines(db: Db, id: number, area: Area | null, usage: Partial<Record<Area, Map<string, Usage>>> = {}, untilDelivered = false, usageToday: Partial<Record<Area, Map<string, Usage>>> = {}): ListLine[] {
  // The kitchen's (bar's) screen keeps what was sent, from any day, until that delivery is received.
  const which = untilDelivered
    ? `((l.list_id = ? AND l.order_id IS NULL) OR (l.order_id IS NOT NULL AND o.status IN ('draft', 'ordered', 'confirmed')))`
    : 'l.list_id = ?';
  const rows = db.prepare(`
    SELECT l.*, s.name, s.name_km, s.group_name, s.vendor_id AS usual_vendor_id, v.name AS usual_vendor_name,
      cv.name AS chosen_vendor_name, u.name AS added_by_name, o.created_at AS ordered_at
    FROM purchase_list_lines l
    LEFT JOIN supplies s ON s.id = l.supply_id
    LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
    LEFT JOIN vendors cv ON cv.id = l.vendor_choice AND cv.deleted_at IS NULL
    LEFT JOIN users u ON u.id = l.added_by
    LEFT JOIN purchase_orders o ON o.id = l.order_id
    WHERE ${which} AND l.removed_at IS NULL ${area ? 'AND l.area = ?' : ''}
    ORDER BY l.supply_id IS NOT NULL, l.source = 'pos', COALESCE(s.name, l.said) COLLATE NOCASE, l.order_id IS NULL
  `).all(...(area ? [id, area] : [id])) as Array<Record<string, unknown>>;
  const photos = photoVersions(db, 'supply');
  return rows.map((r) => {
    const supplyId = (r.supply_id as string | null) ?? null;
    const choice = (r.vendor_choice as string | null) ?? null;
    const usualId = (r.usual_vendor_id as string | null) ?? null;
    const usualName = (r.usual_vendor_name as string | null) ?? null;
    const usualIsMarket = !usualId || !usualName || usualName.trim().toLowerCase() === MARKET_VENDOR_NAME.toLowerCase();
    let vendorKey: string; let vendorName: string;
    if (choice === MARKET) { vendorKey = MARKET; vendorName = MARKET_VENDOR_NAME; }
    else if (choice && r.chosen_vendor_name) { vendorKey = choice; vendorName = String(r.chosen_vendor_name); }
    else if (!usualIsMarket) { vendorKey = usualId as string; vendorName = usualName as string; }
    else { vendorKey = MARKET; vendorName = MARKET_VENDOR_NAME; }
    const unit = String(r.unit);
    const use = supplyId ? usage[r.area as Area]?.get(supplyId) : undefined;
    const useToday = supplyId ? usageToday[r.area as Area]?.get(supplyId) : undefined;
    const before = use && usageToday[r.area as Area] ? Math.max(0, use.used - (useToday?.used ?? 0)) : null;
    return {
      id: Number(r.id), area: r.area as Area, supply_id: supplyId,
      name: (r.name as string | null) ?? String(r.said ?? ''), name_km: (r.name_km as string | null) ?? null,
      said: (r.said as string | null) ?? null, is_new: supplyId === null,
      quantity: Number(r.quantity), unit, step: stepOf(unit), source: r.source as 'pos' | 'staff',
      photo: supplyId ? photoUrl('supply', supplyId, photos.get(supplyId)) : null,
      sent: r.order_id !== null && r.order_id !== undefined,
      ordered_at: (r.ordered_at as string | null) ?? null,
      group: itemGroup(String(r.name ?? r.said ?? ''), r.group_name as string | null),
      // The register's amount, changed by a person (e.g. 5 kg → 10 kg): show 'sales: 5 kg' with it.
      edited: r.source === 'pos' && r.updated_by !== null && (r.order_id === null || r.order_id === undefined),
      added_by_name: (r.added_by_name as string | null) ?? null,
      used: use ? Math.round(use.used * 100) / 100 : null, used_by: use?.dishes ?? [],
      picked: r.picked_at !== null && r.picked_at !== undefined,
      used_before: before === null ? null : Math.round(before * 100) / 100,
      vendor_key: vendorKey, vendor_name: vendorName, vendor_choice: choice, usual_vendor_name: usualIsMarket ? null : usualName,
    };
  });
}

/**
 * A new day: what the kitchen (bar) added or changed and has not sent yet moves onto today's list, so nothing
 * is lost overnight (merged into today's line for the same item). The register's untouched lines from older
 * days are dropped: today's list works them out again from all sales since the last order.
 */
function carryOver(db: Db, todayId: number, area: Area): void {
  const old = db.prepare(`
    SELECT id, supply_id, said, quantity, unit, source, updated_by FROM purchase_list_lines
    WHERE list_id <> ? AND area = ? AND order_id IS NULL AND removed_at IS NULL
  `).all(todayId, area) as Array<{ id: number; supply_id: string | null; said: string | null; quantity: number; unit: string; source: string; updated_by: string | null }>;
  if (old.length === 0) return;
  const at = now();
  for (const l of old) {
    if (l.source === 'pos' && l.updated_by === null) {
      db.prepare('UPDATE purchase_list_lines SET removed_at = ?, updated_at = ? WHERE id = ?').run(at, at, l.id);
      continue;
    }
    const same = l.supply_id
      ? db.prepare(`SELECT id, quantity, unit, source, updated_by FROM purchase_list_lines WHERE list_id = ? AND area = ? AND supply_id = ? AND order_id IS NULL AND removed_at IS NULL LIMIT 1`).get(todayId, area, l.supply_id) as { id: number; quantity: number; unit: string; source: string; updated_by: string | null } | undefined
      : undefined;
    if (same && same.unit === l.unit) {
      // A person's line wins over the register's guess; two people's lines add up.
      const byPerson = same.source !== 'pos' || same.updated_by !== null;
      db.prepare('UPDATE purchase_list_lines SET quantity = ?, updated_at = ? WHERE id = ?').run(byPerson ? same.quantity + l.quantity : l.quantity, at, same.id);
      if (!byPerson) db.prepare('UPDATE purchase_list_lines SET source = ?, updated_by = ? WHERE id = ?').run(l.source, l.updated_by, same.id);
      db.prepare('UPDATE purchase_list_lines SET removed_at = ?, updated_at = ? WHERE id = ?').run(at, at, l.id);
    } else {
      db.prepare('UPDATE purchase_list_lines SET list_id = ?, updated_at = ? WHERE id = ?').run(todayId, at, l.id);
    }
  }
}

/** The kitchen's (or bar's) screen: their lines only. Fills from the register the first time each day. */
export function areaList(db: Db, area: unknown, actorUserId: string) {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  const date = businessToday(db);
  const id = withTxn(() => {
    const listIdValue = listId(db, date);
    const row = areaRow(db, listIdValue, area);
    carryOver(db, listIdValue, area);
    // Sent to the manager and everything already sent on to the suppliers: the next list starts.
    if (row.done_at) {
      const waiting = db.prepare('SELECT 1 FROM purchase_list_lines WHERE list_id = ? AND area = ? AND removed_at IS NULL AND order_id IS NULL LIMIT 1').get(listIdValue, area);
      if (!waiting) {
        db.prepare('UPDATE purchase_list_areas SET done_at = NULL, done_by = NULL WHERE list_id = ? AND area = ?').run(listIdValue, area);
        row.done_at = null;
      }
    }
    if (!row.done_at) refresh(db, listIdValue, area); // while waiting for the manager the amounts stay as the kitchen left them
    return listIdValue;
  });
  void actorUserId;
  const row = areaRow(db, id, area);
  const doneBy = row.done_by ? (db.prepare('SELECT name FROM users WHERE id = ?').get(row.done_by) as { name: string } | undefined)?.name ?? null : null;
  const window = salesWindow(db, area);
  const use = listUsage(db, area);
  return {
    date, area, cutoff: cutoffTime(), done_at: row.done_at, done_by_name: doneBy,
    since: window.from, first: window.first,
    lines: readLines(db, id, area, { [area]: use.all }, true, { [area]: use.today }),
  };
}

function loadLine(db: Db, lineId: unknown) {
  const id = Number(lineId);
  if (!Number.isInteger(id) || id <= 0) throw new PurchasingError(400, 'Line not found');
  const line = db.prepare('SELECT * FROM purchase_list_lines WHERE id = ? AND removed_at IS NULL').get(id) as
    { id: number; list_id: number; area: Area; supply_id: string | null; said: string | null; quantity: number; unit: string; order_id: number | null; added_by: string | null } | undefined;
  if (!line) throw new PurchasingError(404, 'This line is no longer on the list');
  return line;
}

function quantityOf(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100_000) throw new PurchasingError(400, 'Amount must be 0 or more');
  return roundQuantity(n);
}

/** − / + on a line. 0 takes it off the list. A line already sent to a vendor cannot change here. */
export function setLineQuantity(db: Db, lineId: unknown, quantity: unknown, actorUserId: string, area: Area | null) {
  const amount = quantityOf(quantity);
  withTxn(() => {
    const line = loadLine(db, lineId);
    if (area && line.area !== area) throw new PurchasingError(403, 'This line belongs to another list');
    if (line.order_id) throw new PurchasingError(409, 'Already sent to the vendor');
    const at = now();
    if (amount === 0) db.prepare('UPDATE purchase_list_lines SET removed_at = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(at, actorUserId, at, line.id);
    else db.prepare('UPDATE purchase_list_lines SET quantity = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(amount, actorUserId, at, line.id);
  });
}

function fitUnit(unit: unknown, supply: SupplyRecord | null): string {
  const raw = typeof unit === 'string' ? unit.trim().toLowerCase() : '';
  if (!supply) return LINE_UNITS.includes(raw) ? raw : 'each';
  if (raw === 'pack' && supply.pack_size) return 'pack';
  if (raw && isSupplyUnit(raw)) {
    try { convertQuantity(1, raw, supply.base_unit); return raw; } catch { /* other family */ }
  }
  return orderUnitOf(supply.base_unit);
}

/** Merges into an unsent line for the same ingredient in the same area, so the list never shows it twice. */
function addOne(db: Db, id: number, area: Area, supply: SupplyRecord | null, said: string | null, quantity: number, unit: string, actorUserId: string): void {
  const at = now();
  if (supply) {
    const same = db.prepare(`
      SELECT id, quantity, unit FROM purchase_list_lines
      WHERE list_id = ? AND area = ? AND supply_id = ? AND removed_at IS NULL AND order_id IS NULL ORDER BY id LIMIT 1
    `).get(id, area, supply.id) as { id: number; quantity: number; unit: string } | undefined;
    if (same) {
      let extra = quantity;
      try { extra = same.unit === unit ? quantity : convertQuantity(quantity, unit, same.unit); } catch { extra = NaN; }
      if (Number.isFinite(extra)) {
        db.prepare('UPDATE purchase_list_lines SET quantity = ?, updated_by = ?, updated_at = ?, picked_at = COALESCE(picked_at, ?) WHERE id = ?')
          .run(roundQuantity(same.quantity + extra), actorUserId, at, at, same.id);
        return;
      }
    }
  }
  db.prepare(`
    INSERT INTO purchase_list_lines (list_id, area, supply_id, said, quantity, unit, source, added_by, updated_by, created_at, updated_at, picked_at)
    VALUES (?, ?, ?, ?, ?, ?, 'staff', ?, ?, ?, ?, ?)
  `).run(id, area, supply?.id ?? null, supply ? null : said, quantity, unit, actorUserId, actorUserId, at, at, at);
}

function saidText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!t) return null;
  if (t.length > 120) throw new PurchasingError(400, 'That is too long for one item');
  return t;
}

/**
 * Adds lines (voice or picked by name). An ingredient we have: by supply_id. Words we do not know yet:
 * kept as `said` for a manager; no ingredient is created here.
 */
export function addLines(db: Db, area: unknown, input: unknown, actorUserId: string) {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  if (!Array.isArray(input) || input.length === 0) throw new PurchasingError(400, 'Nothing to add');
  if (input.length > MAX_ADD) throw new PurchasingError(400, `At most ${MAX_ADD} at a time`);
  const date = businessToday(db);
  withTxn(() => {
    const id = listId(db, date);
    areaRow(db, id, area);
    const touched = new Set<Area>([area]);
    for (const raw of input as Array<Record<string, unknown>>) {
      const quantity = quantityOf(raw?.quantity ?? 1) || 1;
      if (raw?.supply_id) {
        let supply: SupplyRecord;
        try { supply = getSupply(db, String(raw.supply_id)); } catch { throw new PurchasingError(400, 'Item not found'); }
        // A drink asked for in the kitchen goes on the bar's list.
        const target: Area = area === 'kitchen' && drinkInfo(db, supply.id).drink ? 'bar' : area;
        if (!touched.has(target)) { areaRow(db, id, target); touched.add(target); }
        addOne(db, id, target, supply, null, quantity, fitUnit(raw.unit, supply), actorUserId);
      } else {
        const said = saidText(raw?.said);
        if (!said) throw new PurchasingError(400, 'Say or type the item');
        addOne(db, id, area, null, said, quantity, fitUnit(raw.unit, null), actorUserId);
      }
    }
    for (const a of touched) db.prepare('UPDATE purchase_list_areas SET done_at = NULL, done_by = NULL WHERE list_id = ? AND area = ?').run(id, a);
  });
}

/** Tick (or untick) a line: ticked lines are ordered today; the rest stay on the list and add up. */
export function setPicked(db: Db, lineId: unknown, picked: unknown, actorUserId: string, area: Area | null) {
  withTxn(() => {
    const line = loadLine(db, lineId);
    if (area && line.area !== area) throw new PurchasingError(403, 'This line belongs to another list');
    if (line.order_id) throw new PurchasingError(409, 'Already sent to the vendor');
    const at = now();
    db.prepare('UPDATE purchase_list_lines SET picked_at = ?, updated_at = ? WHERE id = ?').run(picked === true ? at : null, at, line.id);
    // Changing the ticks after "Send to the manager" opens the list again.
    db.prepare('UPDATE purchase_list_areas SET done_at = NULL, done_by = NULL WHERE list_id = ? AND area = ?').run(line.list_id, line.area);
    void actorUserId;
  });
}

/** Tick every unsent line of an area (or untick them all). */
export function setAllPicked(db: Db, area: unknown, picked: unknown) {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  withTxn(() => {
    const id = listId(db, businessToday(db));
    const at = now();
    db.prepare('UPDATE purchase_list_lines SET picked_at = ?, updated_at = ? WHERE list_id = ? AND area = ? AND order_id IS NULL AND removed_at IS NULL')
      .run(picked === true ? at : null, at, id, area);
    db.prepare('UPDATE purchase_list_areas SET done_at = NULL, done_by = NULL WHERE list_id = ? AND area = ?').run(id, area);
  });
}

export function markDone(db: Db, area: unknown, actorUserId: string) {
  if (!isArea(area)) throw new PurchasingError(400, 'Choose kitchen or bar');
  const id = listId(db, businessToday(db));
  areaRow(db, id, area);
  const ticked = db.prepare('SELECT 1 FROM purchase_list_lines WHERE list_id = ? AND area = ? AND order_id IS NULL AND removed_at IS NULL AND picked_at IS NOT NULL LIMIT 1').get(id, area);
  if (!ticked) throw new PurchasingError(400, 'Tick what to order today first');
  db.prepare('UPDATE purchase_list_areas SET done_at = ?, done_by = ? WHERE list_id = ? AND area = ?').run(now(), actorUserId, id, area);
}

/* ── the manager's view ───────────────────────────────────────────────── */

export function managerList(db: Db) {
  const date = businessToday(db);
  const id = withTxn(() => listId(db, date));
  const areas = (['kitchen', 'bar'] as Area[]).map((area) => {
    const row = db.prepare(`
      SELECT a.seeded_at, a.done_at, u.name AS done_by_name FROM purchase_list_areas a LEFT JOIN users u ON u.id = a.done_by
      WHERE a.list_id = ? AND a.area = ?
    `).get(id, area) as { seeded_at: string | null; done_at: string | null; done_by_name: string | null } | undefined;
    return { area, since: salesWindow(db, area).from, opened: Boolean(row?.seeded_at), done_at: row?.done_at ?? null, done_by_name: row?.done_by_name ?? null };
  });
  const uk = listUsage(db, 'kitchen'); const ub = listUsage(db, 'bar');
  const lines = readLines(db, id, null, { kitchen: uk.all, bar: ub.all }, false, { kitchen: uk.today, bar: ub.today });
  const toSend = lines.filter((l) => !l.sent && l.picked);
  const notOrdered = lines.filter((l) => !l.sent && !l.picked);
  const groups = new Map<string, { key: string; name: string; lines: ListLine[] }>();
  for (const line of toSend) {
    const key = line.is_new ? 'new' : line.vendor_key;
    const name = line.is_new ? 'New words to tidy' : line.vendor_name;
    if (!groups.has(key)) groups.set(key, { key, name, lines: [] });
    groups.get(key)!.lines.push(line);
  }
  const ordered = [...groups.values()].sort((a, b) => (a.key === 'new' ? -1 : b.key === 'new' ? 1 : a.key === MARKET ? 1 : b.key === MARKET ? -1 : a.name.localeCompare(b.name)));
  const sentOrders = db.prepare(`
    SELECT DISTINCT o.id, o.number, COALESCE(o.vendor_name, ?) AS vendor_name, o.status
    FROM purchase_list_lines l JOIN purchase_orders o ON o.id = l.order_id WHERE l.list_id = ? ORDER BY o.id
  `).all(MARKET_VENDOR_NAME, id);
  return {
    date, cutoff: cutoffTime(), areas, groups: ordered,
    to_send: toSend.length, new_count: toSend.filter((l) => l.is_new).length, sent_orders: sentOrders,
    not_ordered: notOrdered,
  };
}

/** "This is…" (an ingredient we have) or "Make it a new item". Remembers the word for next time. */
export function resolveLine(db: Db, lineId: unknown, input: { supply_id?: unknown; new_item?: { name?: unknown; name_km?: unknown; unit?: unknown; confirm?: unknown } | null }, actorUserId: string) {
  return withTxn(() => {
    const line = loadLine(db, lineId);
    if (line.supply_id) throw new PurchasingError(409, 'This line already has an item');
    if (line.order_id) throw new PurchasingError(409, 'Already sent to the vendor');
    let supply: SupplyRecord;
    if (input.supply_id) {
      try { supply = getSupply(db, String(input.supply_id)); } catch { throw new PurchasingError(400, 'Item not found'); }
    } else if (input.new_item) {
      const name = saidText(input.new_item.name);
      if (!name) throw new PurchasingError(400, 'Name the new item in English');
      const nameKm = saidText(input.new_item.name_km);
      const unit = input.new_item.unit;
      if (!isSupplyUnit(unit)) throw new PurchasingError(400, 'Choose kg, g, l, ml or each');
      const all = db.prepare('SELECT id, name, name_km FROM supplies WHERE deleted_at IS NULL').all() as Array<{ id: string; name: string; name_km: string | null }>;
      const exact = all.find((s) => normalizeName(s.name) === normalizeName(name) || (nameKm && s.name_km && normalizeName(s.name_km) === normalizeName(nameKm)));
      if (exact) throw new PurchasingError(409, `We already have “${exact.name}”. Use “This is…” instead.`, 'exists', { matches: [{ id: exact.id, name: exact.name, name_km: exact.name_km }] });
      const alike = all.filter((s) => namesLookAlike(s.name, name) || (nameKm && s.name_km && namesLookAlike(s.name_km, nameKm))).slice(0, 5);
      if (alike.length && input.new_item.confirm !== true) {
        throw new PurchasingError(409, 'These look the same. Is it one of them?', 'looks_like', { matches: alike });
      }
      supply = createSupply(db, { name, nameKm, baseUnit: unit, actorUserId } as Parameters<typeof createSupply>[1]);
    } else {
      throw new PurchasingError(400, 'Pick the item, or make a new one');
    }
    const unit = fitUnit(line.unit, supply);
    let quantity = line.quantity;
    if (unit !== line.unit) {
      try { quantity = roundQuantity(convertQuantity(line.quantity, line.unit, unit)); } catch { quantity = line.quantity; }
    }
    const at = now();
    const same = db.prepare(`
      SELECT id, quantity FROM purchase_list_lines
      WHERE list_id = ? AND area = ? AND supply_id = ? AND unit = ? AND removed_at IS NULL AND order_id IS NULL AND id <> ? LIMIT 1
    `).get(line.list_id, line.area, supply.id, unit, line.id) as { id: number; quantity: number } | undefined;
    if (same) {
      db.prepare('UPDATE purchase_list_lines SET quantity = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(roundQuantity(same.quantity + quantity), actorUserId, at, same.id);
      db.prepare('UPDATE purchase_list_lines SET removed_at = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(at, actorUserId, at, line.id);
    } else {
      db.prepare('UPDATE purchase_list_lines SET supply_id = ?, unit = ?, quantity = ?, updated_by = ?, updated_at = ? WHERE id = ?')
        .run(supply.id, unit, quantity, actorUserId, at, line.id);
    }
    if (line.said && normalizeName(line.said).length <= 80) rememberWord(db, line.said, supply.id, line.added_by || actorUserId);
    return { supply_id: supply.id, name: supply.name };
  });
}

/** Another vendor for this line: only this list, or from now on (the item's usual vendor). */
export function moveLine(db: Db, lineId: unknown, vendor: unknown, always: unknown, _actorUserId: string) {
  withTxn(() => {
    const line = loadLine(db, lineId);
    if (line.order_id) throw new PurchasingError(409, 'Already sent to the vendor');
    let target: string;
    if (vendor === MARKET) target = MARKET;
    else {
      const row = db.prepare('SELECT id FROM vendors WHERE id = ? AND deleted_at IS NULL').get(String(vendor ?? '')) as { id: string } | undefined;
      if (!row) throw new PurchasingError(400, 'Vendor not found');
      target = row.id;
    }
    const at = now();
    if (always === true) {
      if (!line.supply_id) throw new PurchasingError(409, 'Tidy the new word first');
      db.prepare('UPDATE supplies SET vendor_id = ?, updated_at = ? WHERE id = ?').run(target === MARKET ? null : target, at, line.supply_id);
      // Moving to another supplier is not changing the amount: the line keeps following sales.
      db.prepare(`UPDATE purchase_list_lines SET vendor_choice = NULL, updated_at = ?
        WHERE list_id = ? AND supply_id = ? AND order_id IS NULL AND removed_at IS NULL`).run(at, line.list_id, line.supply_id);
    } else {
      db.prepare('UPDATE purchase_list_lines SET vendor_choice = ?, updated_at = ? WHERE id = ?').run(target, at, line.id);
    }
  });
}

/** One draft order per vendor, and one Market list. New words must be tidied first. */
/**
 * Sent one supplier at a time: items already sent while the rest of that list waits. Sales keep counting
 * from the same starting point until the whole list is sent, so these must not be put back on it.
 * { kitchen: [supply_id, …], bar: […] }; cleared for an area when its list is all sent.
 */
const PARTIAL_KEY = 'purchase_list_partial';
/** Items sent while the rest of their area's list waits: { kitchen: { supplyId: sent at (UTC) } }. Each such item
 * counts its sales from that moment, so it comes back with new sales and nothing is counted twice. */
function partialSent(): Partial<Record<Area, Record<string, string>>> {
  try {
    const v = JSON.parse(getSettingValue(PARTIAL_KEY) || '{}');
    if (!v || typeof v !== 'object') return {};
    const out: Partial<Record<Area, Record<string, string>>> = {};
    for (const a of ['kitchen', 'bar'] as Area[]) {
      const x = (v as Record<string, unknown>)[a];
      // Older lists kept only the ids: those count from when the area last started (nothing double-counted).
      if (Array.isArray(x)) out[a] = Object.fromEntries(x.map((id) => [String(id), cuts()[a] ?? now()]));
      else if (x && typeof x === 'object') out[a] = x as Record<string, string>;
    }
    return out;
  } catch { return {}; }
}

/** Send: one supplier (vendor = its key, or 'market'), or everything when no vendor is given. */
export function sendList(db: Db, actorUserId: string, vendor?: unknown) {
  return withTxn(() => {
    const date = businessToday(db);
    const id = listId(db, date);
    const only = typeof vendor === 'string' && vendor ? vendor : null;
    const lines = readLines(db, id, null).filter((l) => !l.sent && l.picked && (only === null || l.vendor_key === only));
    if (lines.length === 0) throw new PurchasingError(400, 'Nothing ticked to send');
    // Where each area counts from now, kept before the orders are made (with no cut yet, the window would jump to this send).
    const fromBefore = Object.fromEntries((['kitchen', 'bar'] as Area[]).map((a) => [a, salesWindow(db, a).from])) as Record<Area, string>;
    const unknown = lines.filter((l) => l.is_new);
    if (unknown.length) throw new PurchasingError(409, `Tidy the new words first: ${unknown.map((l) => l.name).slice(0, 5).join(', ')}`);
    const byVendor = new Map<string, ListLine[]>();
    for (const line of lines) {
      if (!byVendor.has(line.vendor_key)) byVendor.set(line.vendor_key, []);
      byVendor.get(line.vendor_key)!.push(line);
    }
    const made: Array<{ id: number; number: string; vendor_name: string; items: number }> = [];
    // The next list counts sales from now on, so nothing is ordered twice and nothing is missed.
    // The next list starts where this one stopped counting: when the kitchen (or bar) tapped Send to the
    // manager, else now. Sales after that go on the next list, so nothing is missed or counted twice.
    // The area's list opens again (not 'sent to the manager' any more) and keeps up with sales.
    // Sent one supplier at a time: an area starts its next list only when nothing of it is left to send.
    const leftAfter = readLines(db, id, null).filter((l) => !l.sent && !lines.some((x) => x.id === l.id));
    const touchedAreas = [...new Set(lines.map((l) => l.area))];
    const sentAreas = touchedAreas.filter((a) => !leftAfter.some((l) => l.area === a));
    const doneAt = (area: Area) => (db.prepare('SELECT done_at FROM purchase_list_areas WHERE list_id = ? AND area = ?').get(id, area) as { done_at: string | null } | undefined)?.done_at ?? null;
    const partial = partialSent();
    const sentAt = now();
    for (const a of touchedAreas) {
      if (sentAreas.includes(a)) delete partial[a];
      else partial[a] = { ...(partial[a] ?? {}), ...Object.fromEntries(lines.filter((l) => l.area === a && l.supply_id).map((l) => [l.supply_id as string, sentAt])) };
    }
    upsertSettings({
      [CUT_KEY]: JSON.stringify({
        ...Object.fromEntries(touchedAreas.filter((a) => !sentAreas.includes(a)).map((a) => [a, fromBefore[a]])),
        ...cuts(),
        ...Object.fromEntries(sentAreas.map((a) => [a, doneAt(a) ?? now()])),
      }),
      [PARTIAL_KEY]: JSON.stringify(partial),
    });
    for (const a of sentAreas) db.prepare('UPDATE purchase_list_areas SET done_at = NULL, done_by = NULL WHERE list_id = ? AND area = ?').run(id, a);
    const mark = db.prepare('UPDATE purchase_list_lines SET order_id = ?, updated_by = ?, updated_at = ? WHERE id = ?');
    for (const [key, group] of byVendor) {
      // Kitchen and bar asking for the same thing in the same unit become one line for the vendor.
      const merged = new Map<string, { supply_id: string; quantity: number; unit: string }>();
      for (const line of group) {
        const k = `${line.supply_id}|${line.unit}`;
        const m = merged.get(k);
        if (m) m.quantity = roundQuantity(m.quantity + line.quantity);
        else merged.set(k, { supply_id: line.supply_id as string, quantity: line.quantity, unit: line.unit });
      }
      const order = createPurchaseOrder(db, {
        vendor_id: key === MARKET ? null : key,
        note: `List ${date}`,
        lines: [...merged.values()],
      }, actorUserId);
      if (key === MARKET) {
        // The Market list goes straight to the buyer's phone (no supplier to send it to).
        db.prepare('UPDATE purchase_orders SET vendor_name = ? WHERE id = ?').run(MARKET_VENDOR_NAME, order.id);
        markOrdered(db, order.id, 'other');
      }
      const at = now();
      for (const line of group) mark.run(order.id, actorUserId, at, line.id);
      made.push({ id: order.id, number: order.number, vendor_name: key === MARKET ? MARKET_VENDOR_NAME : group[0].vendor_name, items: merged.size });
    }
    return { orders: made };
  });
}

/* ── short or cancelled: back on the next list ─────────────────────────── */

/**
 * After a delivery (or a cancel): whatever did not come goes back on today's list of the area that asked
 * for it (the kitchen's or the bar's), merged into an unsent line for the same item, so nobody has to
 * remember it. Orders that did not come from a list (no list line points at them) are left alone.
 */
export function returnMissingToList(db: Db, orderId: number, actorUserId: string): number {
  const lines = db.prepare(`
    SELECT ol.supply_id, ol.quantity, ol.unit, COALESCE(ol.received_quantity, 0) AS got, o.status
    FROM purchase_order_lines ol JOIN purchase_orders o ON o.id = ol.order_id
    WHERE ol.order_id = ? AND ol.supply_id IS NOT NULL AND ol.quantity IS NOT NULL
  `).all(orderId) as Array<{ supply_id: string; quantity: number; unit: string | null; got: number; status: string }>;
  if (lines.length === 0) return 0;
  const areaOfLine = db.prepare('SELECT area FROM purchase_list_lines WHERE order_id = ? AND supply_id = ? ORDER BY id LIMIT 1');
  const id = listId(db, businessToday(db));
  let added = 0;
  for (const l of lines) {
    const missing = roundQuantity(Number(l.quantity) - (l.status === 'cancelled' ? 0 : Number(l.got)));
    if (!(missing > 0)) continue;
    const row = areaOfLine.get(orderId, l.supply_id) as { area: Area } | undefined;
    if (!row) continue;
    let supply: SupplyRecord;
    try { supply = getSupply(db, l.supply_id); } catch { continue; }
    areaRow(db, id, row.area);
    addOne(db, id, row.area, supply, null, missing, l.unit ?? orderUnitOf(supply.base_unit), actorUserId);
    added += 1;
  }
  return added;
}
