/**
 * BackStreet Riverside — Office → Reports → Promotions and free items (owner only).
 *
 * Everything sold cheaper, given free or taken off, for any period, each one and grouped by day and hour:
 * - Happy hour: the automatic special price (the draft buttons at the happy-hour price) and the old
 *   separate "… Happy Hour" buttons. Shows glasses, money taken, full price, given up, by hour/weekday/day,
 *   and the old buttons rung outside the happy-hour hours once the automatic price existed.
 * - Discounts on bills (coupons split out): each bill, by weekday/hour/person/reason.
 * - Coupons: each coupon code (also the ones set up and not used yet).
 * - Free items: each item, by reason/person/weekday/day-night/item.
 * - Removed after ordering: each item with its reason and approver, by reason/person/how long after ordering.
 * - Events (from Office → Events): sales while each event was on vs a normal same weekday, fees, free items.
 *
 * Days follow the till's business day (a sale at 00:45 counts for the evening before). Free text typed by
 * staff is never shown raw: anything that looks like an email or phone number is hidden.
 */
import { dayBoundsInTimezone, getDatabase, parseDbTimestamp, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { readSpecialPriceEvents } from './special-prices';
import { COUPON_REASON_PREFIX, readCoupons } from './coupons';

type Db = ReturnType<typeof getDatabase>;
const PAID_BILL = "('paid', 'partial', 'partially_paid', 'refunded', 'partially_refunded')";
const DONE_ORDER = "('completed', 'paid', 'closed')";
const r2 = (n: number) => Math.round(n * 100) / 100;
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const NIGHT_FROM = 17;
const MAX_DAYS = 400;
const MAX_ROWS = 500;

export class PromotionsReportError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000) + 1;

/** Hide anything typed that looks like an email address or a phone number (bill numbers like INV-20261208-0050 stay). */
export function cleanText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '').replace(/(?<![\w-])\+?\d[\d\s-]{7,}\d/g, '').trim();
  return s ? s.slice(0, 80) : null;
}

const REASON_WORDS: Record<string, string> = {
  owner_comp: 'Owner', event: 'Event', event_person: 'Event person', entertainer: 'Entertainer', friends_owner: "Owner's friends",
  wrong_item: 'Wrong item', complaint: 'Complaint', manager_meal: 'Manager meal', staff_meal: 'Staff meal', too_slow: 'Took too long',
  customer_changed_mind: 'Customer changed mind', customer_left: 'Customer left', duplicate: 'Rung in twice', changed_order: 'Changed order', other: 'Other',
};
export const reasonWord = (r: unknown): string => {
  const s = typeof r === 'string' ? r.trim() : '';
  if (!s) return 'No reason';
  return REASON_WORDS[s] ?? cleanText(s) ?? 'No reason';
};

interface Clock { date: string; time: string; hour: number; weekday: number; minutes: number; order: number }
interface Group { name: string; count: number; amount: number }
const bump = (m: Map<string, Group>, name: string, count: number, amount: number) => {
  const g = m.get(name) ?? { name, count: 0, amount: 0 };
  g.count += count; g.amount += amount; m.set(name, g);
};
const sorted = (m: Map<string, Group>) => [...m.values()].map((g) => ({ ...g, amount: r2(g.amount) })).sort((a, b) => b.amount - a.amount || b.count - a.count);
const weekdayRows = (m: Map<string, Group>) => WEEKDAYS.map((name) => { const g = m.get(name); return { name, count: g?.count ?? 0, amount: r2(g?.amount ?? 0) }; });
const hourRows = (m: Map<string, Group>) => [...m.values()].map((g) => ({ ...g, amount: r2(g.amount) })).sort((a, b) => Number(a.name) - Number(b.name));

function clockMaker(db: Db, tz: string) {
  const startTime = tenantBusinessDayStartTime(db);
  const [sh, sm] = startTime.split(':').map(Number);
  const startMin = (sh || 0) * 60 + (sm || 0);
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return (utc: string): Clock => {
    const p = Object.fromEntries(fmt.formatToParts(parseDbTimestamp(utc)).map((x) => [x.type, x.value]));
    const hour = Number(p.hour); const minute = Number(p.minute);
    const minutes = hour * 60 + minute;
    let date = `${p.year}-${p.month}-${p.day}`;
    if (minutes < startMin) date = addDays(date, -1); // before the business day starts: belongs to the day before
    const wd = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    return { date, time: `${p.hour}:${p.minute}`, hour, weekday: wd, minutes, order: (minutes - startMin + 1440) % 1440 };
  };
}

function bounds(db: Db, from: unknown, to: unknown) {
  if (!isDate(from) || !isDate(to)) throw new PromotionsReportError(400, 'Pick a from and to date.');
  if (to < from) throw new PromotionsReportError(400, 'The end date is before the start date.');
  if (daysBetween(from, to) > MAX_DAYS) throw new PromotionsReportError(400, 'Pick at most about a year.');
  const tz = tenantTimezone();
  const startTime = tenantBusinessDayStartTime(db);
  const [startUtc] = dayBoundsInTimezone(from, tz, startTime);
  const [, endUtc] = dayBoundsInTimezone(to, tz, startTime);
  return { tz, startUtc, endUtc };
}

function tableName(db: Db): (orderId: number) => string {
  const st = db.prepare(`SELECT o.type, t.number FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?`);
  const cache = new Map<number, string>();
  return (orderId) => {
    if (!cache.has(orderId)) {
      const r = st.get(orderId) as { type?: string; number?: string | null } | undefined;
      cache.set(orderId, r?.number ? String(r.number) : r?.type === 'takeaway' || r?.type === 'to_go' ? 'To go' : r?.type ? String(r.type).replace(/_/g, ' ') : '—');
    }
    return cache.get(orderId) as string;
  };
}

export function promotionsReport(input: { from: unknown; to: unknown }, db: Db = getDatabase()) {
  const { tz, startUtc, endUtc } = bounds(db, input.from, input.to);
  const from = input.from as string; const to = input.to as string;
  const clock = clockMaker(db, tz);
  const table = tableName(db);
  const userName = (() => {
    const st = db.prepare('SELECT name FROM users WHERE id = ?');
    return (id: unknown) => (id ? ((st.get(String(id)) as { name?: string } | undefined)?.name ?? 'Not known') : 'Not known');
  })();

  /* ── sales in the period (for the share) ── */
  const sales = Number((db.prepare(`SELECT COALESCE(SUM(total), 0) AS s FROM bills WHERE payment_status IN ${PAID_BILL}
    AND COALESCE(datetime(NULLIF(paid_at, '')), datetime(created_at)) >= datetime(?) AND COALESCE(datetime(NULLIF(paid_at, '')), datetime(created_at)) < datetime(?)`).get(startUtc, endUtc) as { s: number }).s);

  /* ── happy hour ── */
  const events = readSpecialPriceEvents();
  const autoPrice = new Map<string, { price: number; event: string; start: string; end: string }>();
  for (const e of events) for (const it of e.items) autoPrice.set(it.product_id, { price: it.price, event: e.name, start: e.start, end: e.end });
  const hhEvent = events.find((e) => /happy/i.test(e.name)) ?? events[0] ?? null;
  const window = hhEvent ? { start: hhEvent.start, end: hhEvent.end, name: hhEvent.name } : null;
  const productPrice = db.prepare('SELECT price FROM products WHERE id = ?');
  const productByName = db.prepare('SELECT id, price FROM products WHERE name = ? COLLATE NOCASE AND deleted_at IS NULL ORDER BY is_active DESC LIMIT 1');
  const hhRows = db.prepare(`
    SELECT oi.id, oi.order_id, oi.product_id, oi.product_name, oi.unit_price, oi.quantity, oi.created_at
    FROM order_items oi JOIN orders o ON o.id = oi.order_id
    WHERE o.status IN ${DONE_ORDER} AND COALESCE(oi.status, '') NOT IN ('cancelled', 'voided') AND oi.comped_at IS NULL
      AND datetime(oi.created_at) >= datetime(?) AND datetime(oi.created_at) < datetime(?)
      AND (oi.product_name LIKE '%happy hour%' OR oi.product_id IN (${[...autoPrice.keys()].map(() => '?').join(',') || "''"}))
  `).all(startUtc, endUtc, ...autoPrice.keys()) as { id: number; order_id: number; product_id: string; product_name: string; unit_price: number; quantity: number; created_at: string }[];
  // The first day the automatic price was used for each drink: before it, the old buttons were the only way.
  const autoSince = new Map<string, string>();
  for (const id of autoPrice.keys()) {
    const ap = autoPrice.get(id)!;
    const r = db.prepare(`SELECT MIN(created_at) AS m FROM order_items WHERE product_id = ? AND ABS(unit_price - ?) < 0.001 AND product_name LIKE '%·%'`).get(id, ap.price) as { m: string | null };
    if (r.m) autoSince.set(id, clock(r.m).date);
  }
  const inWindow = (c: Clock) => !!window && c.time >= window.start && c.time < window.end;
  const hh = { glasses: 0, taken: 0, full: 0, byItem: new Map<string, Group>(), byHour: new Map<string, Group>(), byWeekday: new Map<string, Group>(), days: new Map<string, { date: string; glasses: number; taken: number; first: string; last: string; firstAt: number; lastAt: number; outside: number }>(), outside: { glasses: 0, givenUp: 0 } };
  for (const r of hhRows) {
    const auto = autoPrice.get(r.product_id);
    let base: string; let full: number; let isTile = false; let baseId = r.product_id;
    if (auto && Math.abs(Number(r.unit_price) - auto.price) < 0.001) {
      base = r.product_name.replace(/\s*·\s*.*$/, '').trim();
      full = Number((productPrice.get(r.product_id) as { price?: number } | undefined)?.price ?? r.unit_price);
    } else if (/happy hour/i.test(r.product_name)) {
      isTile = true;
      base = r.product_name.replace(/\s*[·-]?\s*happy hour\s*/i, '').trim();
      const b = productByName.get(base) as { id: string; price: number } | undefined;
      full = b ? Number(b.price) : Number(r.unit_price);
      if (b) baseId = b.id;
    } else continue; // a normal full-price glass
    const q = Number(r.quantity) || 0; const taken = q * Number(r.unit_price); const fullAmt = q * full;
    const c = clock(r.created_at);
    hh.glasses += q; hh.taken += taken; hh.full += fullAmt;
    bump(hh.byItem, base, q, taken);
    bump(hh.byHour, String(c.hour), q, taken);
    bump(hh.byWeekday, WEEKDAYS[c.weekday], q, taken);
    const d = hh.days.get(c.date) ?? { date: c.date, glasses: 0, taken: 0, first: c.time, last: c.time, firstAt: c.order, lastAt: c.order, outside: 0 };
    d.glasses += q; d.taken += taken; if (c.order < d.firstAt) { d.first = c.time; d.firstAt = c.order; } if (c.order > d.lastAt) { d.last = c.time; d.lastAt = c.order; }
    const since = autoSince.get(baseId);
    if (isTile && window && !inWindow(c) && since && c.date >= since) {
      hh.outside.glasses += q; hh.outside.givenUp += fullAmt - taken; d.outside += q;
    }
    hh.days.set(c.date, d);
  }
  const happyHour = {
    window, glasses: hh.glasses, taken: r2(hh.taken), fullPrice: r2(hh.full), givenUp: r2(hh.full - hh.taken),
    byItem: sorted(hh.byItem), byHour: hourRows(hh.byHour).map((g) => { const hm = `${String(g.name).padStart(2, '0')}:00`; return { ...g, inside: !!window && hm >= window.start.slice(0, 2) + ':00' && hm < window.end }; }),
    byWeekday: weekdayRows(hh.byWeekday), days: [...hh.days.values()].map(({ firstAt: _f, lastAt: _l, ...d }) => ({ ...d, taken: r2(d.taken) })).sort((a, b) => b.date.localeCompare(a.date)),
    outside: { glasses: hh.outside.glasses, givenUp: r2(hh.outside.givenUp) },
  };

  /* ── discounts on bills (and coupons) ── */
  const billRows = db.prepare(`
    SELECT b.id, b.order_id, b.subtotal, b.total, b.discount_amount, b.discount_type, b.discount_value, b.discount_reason,
      COALESCE(NULLIF(b.paid_at, ''), b.created_at) AS at, o.user_id
    FROM bills b JOIN orders o ON o.id = b.order_id
    WHERE b.discount_amount > 0 AND b.payment_status IN ${PAID_BILL}
      AND datetime(COALESCE(NULLIF(b.paid_at, ''), b.created_at)) >= datetime(?) AND datetime(COALESCE(NULLIF(b.paid_at, ''), b.created_at)) < datetime(?)
    ORDER BY at DESC
  `).all(startUtc, endUtc) as { id: number; order_id: number; subtotal: number; total: number; discount_amount: number; discount_type: string | null; discount_value: number | null; discount_reason: string | null; at: string; user_id: string | null }[];
  const discountBy = db.prepare(`SELECT actor_user_id FROM order_audit_log WHERE order_id = ? AND action IN ('order_discount_applied', 'item_discount_applied') ORDER BY created_at DESC LIMIT 1`);
  const disc = { rows: [] as unknown[], count: 0, amount: 0, byWeekday: new Map<string, Group>(), byHour: new Map<string, Group>(), byPerson: new Map<string, Group>(), byReason: new Map<string, Group>() };
  const coupons = new Map<string, { code: string; uses: number; given: number; billTotals: number }>();
  for (const b of billRows) {
    const c = clock(b.at); const amt = Number(b.discount_amount) || 0;
    const reasonRaw = String(b.discount_reason || '');
    if (reasonRaw.startsWith(COUPON_REASON_PREFIX)) {
      const code = reasonRaw.slice(COUPON_REASON_PREFIX.length).split(' · ')[0].trim() || 'Coupon';
      const g = coupons.get(code) ?? { code, uses: 0, given: 0, billTotals: 0 };
      g.uses += 1; g.given += amt; g.billTotals += Number(b.total) || 0; coupons.set(code, g);
      continue;
    }
    const who = userName((discountBy.get(b.order_id) as { actor_user_id?: string } | undefined)?.actor_user_id ?? b.user_id);
    const reason = cleanText(b.discount_reason) ?? 'No reason';
    disc.count += 1; disc.amount += amt;
    bump(disc.byWeekday, WEEKDAYS[c.weekday], 1, amt); bump(disc.byHour, String(c.hour), 1, amt); bump(disc.byPerson, who, 1, amt); bump(disc.byReason, reason, 1, amt);
    if (disc.rows.length < MAX_ROWS) disc.rows.push({ date: c.date, time: c.time, table: table(b.order_id), bill: r2(Number(b.subtotal) || 0), percent: b.discount_type === 'percentage' ? Number(b.discount_value) : null, amount: r2(amt), by: who, reason });
  }
  const discounts = { count: disc.count, amount: r2(disc.amount), rows: disc.rows, byWeekday: weekdayRows(disc.byWeekday), byHour: hourRows(disc.byHour), byPerson: sorted(disc.byPerson), byReason: sorted(disc.byReason) };
  const setUp = readCoupons();
  for (const cp of setUp) if (!coupons.has(cp.code)) coupons.set(cp.code, { code: cp.code, uses: 0, given: 0, billTotals: 0 });
  const couponList = [...coupons.values()].map((g) => {
    const cp = setUp.find((x) => x.code === g.code);
    return { code: g.code, name: cp?.name ?? null, active: cp ? (cp as { active?: boolean }).active !== false : null, uses: g.uses, given: r2(g.given), billTotals: r2(g.billTotals) };
  }).sort((a, b) => b.uses - a.uses || a.code.localeCompare(b.code));

  /* ── free items ── */
  const freeRows = db.prepare(`
    SELECT oi.order_id, oi.product_name, oi.quantity, COALESCE(oi.unit_price * oi.quantity, 0) AS value, oi.comp_reason, oi.comp_approved_by, oi.comped_by, oi.comped_at
    FROM order_items oi WHERE oi.comped_at IS NOT NULL AND datetime(oi.comped_at) >= datetime(?) AND datetime(oi.comped_at) < datetime(?)
    ORDER BY oi.comped_at DESC
  `).all(startUtc, endUtc) as { order_id: number; product_name: string; quantity: number; value: number; comp_reason: string | null; comp_approved_by: string | null; comped_by: string | null; comped_at: string }[];
  const free = { rows: [] as unknown[], count: 0, amount: 0, byReason: new Map<string, Group>(), byPerson: new Map<string, Group>(), byWeekday: new Map<string, Group>(), dayNight: new Map<string, Group>(), byItem: new Map<string, Group>() };
  for (const f of freeRows) {
    const c = clock(f.comped_at); const v = Number(f.value) || 0; const q = Number(f.quantity) || 0;
    const reason = reasonWord(f.comp_reason); const who = userName(f.comp_approved_by ?? f.comped_by);
    free.count += q; free.amount += v;
    bump(free.byReason, reason, q, v); bump(free.byPerson, who, q, v); bump(free.byWeekday, WEEKDAYS[c.weekday], q, v);
    bump(free.dayNight, c.hour >= NIGHT_FROM || c.hour < 5 ? 'Night (17:00 and later)' : 'Day (before 17:00)', q, v); bump(free.byItem, f.product_name, q, v);
    if (free.rows.length < MAX_ROWS) free.rows.push({ date: c.date, time: c.time, table: table(f.order_id), item: f.product_name, quantity: q, menuPrice: r2(v), reason, approvedBy: who });
  }
  const freeItems = { count: free.count, amount: r2(free.amount), rows: free.rows, byReason: sorted(free.byReason), byPerson: sorted(free.byPerson), byWeekday: weekdayRows(free.byWeekday), dayNight: sorted(free.dayNight), byItem: sorted(free.byItem).slice(0, 20) };

  /* ── removed after ordering ── */
  const remRows = db.prepare(`
    SELECT a.created_at AS at, a.actor_user_id, a.details_json, oi.order_id, oi.product_name, oi.quantity, COALESCE(oi.unit_price * oi.quantity, 0) AS value, oi.created_at AS ordered_at
    FROM order_audit_log a JOIN order_items oi ON oi.id = a.order_item_id
    WHERE a.action IN ('item_cancelled', 'item_voided') AND datetime(a.created_at) >= datetime(?) AND datetime(a.created_at) < datetime(?)
    ORDER BY a.created_at DESC
  `).all(startUtc, endUtc) as { at: string; actor_user_id: string | null; details_json: string | null; order_id: number; product_name: string; quantity: number; value: number; ordered_at: string }[];
  const rem = { rows: [] as unknown[], count: 0, amount: 0, byReason: new Map<string, Group>(), byPerson: new Map<string, Group>(), byWeekday: new Map<string, Group>(), after: new Map<string, Group>() };
  const AFTER = ['Under 2 minutes', '2–10 minutes', '10–30 minutes', 'Over 30 minutes'];
  for (const r of remRows) {
    let det: Record<string, unknown> = {};
    try { det = JSON.parse(r.details_json || '{}') as Record<string, unknown>; } catch { det = {}; }
    const c = clock(r.at); const v = Number(r.value) || 0; const q = Number(r.quantity) || 0;
    // Before 13 Dec the Change button saved "customer_changed_mind" with a "Changed to …" note: count those as changed orders.
    const swapped = det.reason === 'customer_changed_mind' && typeof det.note === 'string' && det.note.startsWith('Changed to ');
    const reason = reasonWord(swapped ? 'changed_order' : det.reason); const by = userName(r.actor_user_id); const approvedBy = det.approved_by ? userName(det.approved_by) : null;
    const mins = (parseDbTimestamp(r.at).getTime() - parseDbTimestamp(r.ordered_at).getTime()) / 60000;
    const bucket = mins < 2 ? AFTER[0] : mins < 10 ? AFTER[1] : mins < 30 ? AFTER[2] : AFTER[3];
    rem.count += q; rem.amount += v;
    bump(rem.byReason, reason, q, v); bump(rem.byPerson, by, q, v); bump(rem.byWeekday, WEEKDAYS[c.weekday], q, v); bump(rem.after, bucket, q, v);
    if (rem.rows.length < MAX_ROWS) rem.rows.push({ date: c.date, time: c.time, table: table(r.order_id), item: r.product_name, quantity: q, price: r2(v), by, approvedBy, reason, minutesAfter: Math.max(0, Math.round(mins)) });
  }
  const removed = { count: rem.count, amount: r2(rem.amount), rows: rem.rows, byReason: sorted(rem.byReason), byPerson: sorted(rem.byPerson), byWeekday: weekdayRows(rem.byWeekday), afterOrdering: AFTER.map((name) => { const g = rem.after.get(name); return { name, count: g?.count ?? 0, amount: r2(g?.amount ?? 0) }; }) };

  /* ── events (Office → Events) ── */
  const eventsOut = eventResults(db, from, to, clock, tz);

  const givenAway = discounts.amount + freeItems.amount + couponList.reduce((s, c) => s + c.given, 0);
  return {
    from, to, sales: r2(sales), givenAway: r2(givenAway), givenAwayShare: sales > 0 ? r2((givenAway / sales) * 100) : 0,
    happyHour, discounts, coupons: couponList, freeItems, removed, events: eventsOut,
  };
}

/** Sales while each event was on, compared with the average of the 4 same weekdays before at the same hours. */
function eventResults(db: Db, from: string, to: string, clock: (u: string) => Clock, tz: string) {
  const hasEvents = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get();
  if (!hasEvents) return { available: false, rows: [], byType: [], byTalent: [] };
  const rows = db.prepare(`SELECT e.id, e.event_date, e.starts_at, e.ends_at, e.status, t.name AS type
    FROM events e LEFT JOIN event_types t ON t.id = e.type_id WHERE e.event_date >= ? AND e.event_date <= ? ORDER BY e.event_date DESC, e.starts_at DESC`).all(from, to) as { id: string; event_date: string; starts_at: string; ends_at: string | null; status: string; type: string | null }[];
  const fees = db.prepare('SELECT COALESCE(SUM(fee_cents), 0) AS c FROM event_lineup WHERE event_id = ?');
  const hasTalent = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_talent'").get();
  const lineup = db.prepare(hasTalent
    ? 'SELECT t.name FROM event_lineup l JOIN event_talent t ON t.id = l.talent_id WHERE l.event_id = ? ORDER BY l.rowid'
    : 'SELECT NULL AS name WHERE 0');
  const toUtc = (date: string, hm: string) => {
    // the UTC instant of a local wall-clock time on a date
    const [startUtc] = dayBoundsInTimezone(date, tz, hm);
    return startUtc;
  };
  const salesBetween = db.prepare(`SELECT COALESCE(SUM(b.total), 0) AS s, COUNT(*) AS n FROM bills b WHERE b.payment_status IN ${PAID_BILL}
    AND datetime(COALESCE(NULLIF(b.paid_at, ''), b.created_at)) >= datetime(?) AND datetime(COALESCE(NULLIF(b.paid_at, ''), b.created_at)) < datetime(?)`);
  const freeBetween = db.prepare(`SELECT COALESCE(SUM(COALESCE(unit_price * quantity, 0)), 0) AS v FROM order_items
    WHERE comped_at IS NOT NULL AND comp_reason IN ('event', 'event_person', 'entertainer') AND datetime(comped_at) >= datetime(?) AND datetime(comped_at) < datetime(?)`);
  const plusHours = (hm: string, h: number) => { const [a, b] = hm.split(':').map(Number); const m = Math.min(23 * 60 + 59, a * 60 + b + h * 60); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
  const out = rows.map((e) => {
    const end = plusHours(e.ends_at && e.ends_at > e.starts_at ? e.ends_at : plusHours(e.starts_at, 2), 1); // plus an hour after
    const a = toUtc(e.event_date, e.starts_at); const b = toUtc(e.event_date, end);
    const during = salesBetween.get(a, b) as { s: number; n: number };
    let normal = 0; let n = 0;
    for (let k = 1; k <= 4; k += 1) {
      const d = addDays(e.event_date, -7 * k);
      if (db.prepare("SELECT 1 FROM events WHERE event_date = ? AND status = 'planned' AND starts_at < ? AND COALESCE(ends_at, starts_at) >= ?").get(d, end, e.starts_at)) continue;
      normal += Number((salesBetween.get(toUtc(d, e.starts_at), toUtc(d, end)) as { s: number }).s); n += 1;
    }
    const normalAvg = n ? normal / n : 0;
    const feeD = Number((fees.get(e.id) as { c: number }).c) / 100;
    const freeV = Number((freeBetween.get(a, b) as { v: number }).v);
    const result = e.status === 'cancelled' ? 0 : Number(during.s) - normalAvg - feeD - freeV;
    const talent = (lineup.all(e.id) as { name: string | null }[]).map((x) => x.name).filter((x): x is string => !!x);
    return { id: e.id, type: e.type ?? 'Event', talent, date: e.event_date, start: e.starts_at, end, status: e.status, bills: Number(during.n), sales: r2(Number(during.s)), normal: r2(normalAvg), normalWeeks: n, fees: r2(feeD), freeItems: r2(freeV), result: r2(result) };
  });
  const byType = new Map<string, Group>();
  // By performer or teacher: each person gets the whole result of the events they were on.
  const byTalent = new Map<string, Group>();
  for (const r of out) {
    if (r.status === 'cancelled') continue;
    bump(byType, r.type, 1, r.result);
    for (const name of r.talent.length ? r.talent : ['(no one on the line-up)']) bump(byTalent, name, 1, r.result);
  }
  void clock;
  return { available: true, rows: out, byType: sorted(byType), byTalent: sorted(byTalent) };
}
