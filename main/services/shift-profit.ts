/**
 * BackStreet Riverside — Shift profit: is each shift (morning / evening) paying for itself?
 *
 * Morning = 08:00 to 17:00, evening = 17:00 to close (the same split as Events: Day and Night rows).
 * For each business day and shift:
 *   sales (paid bills), bills, discounts (already taken off sales), free items,
 *   food and drink cost (an estimated % of sales and of free items until the recipes are confirmed),
 *   labour (each person's daily cost = salary ÷ 26, by their usual shift, until the fingerprint
 *   machine gives real hours; "Both" counts half in each shift),
 *   events (talent fees from the event line-up, free drinks for performers, cash paid to a DJ/band),
 *   staff food (staff meals given free, and cash paid out for staff food),
 *   fixed costs (Payables entries paid a fixed amount each month: per day, split by hours open),
 *   and what is left.
 * Cash paid out for the market and supplies is listed but not taken off again: it buys the food that
 * the food cost already counts. Staff wages and advances paid from the drawer are in labour; tip jar
 * pay-outs are the staff's tips, not a cost.
 *
 * Who: Office, and managers with "reports · shift". Each person's daily cost only with "staff · pay".
 * Times in the database are UTC; shifts are cut in the shop's time zone.
 */
import { getDatabase, getSettingValue, tenantBusinessDayStartTime, upsertSettings, dayBoundsInTimezone } from '../db';
import { tenantTimezone } from '../routes/cash-closures';

type Db = ReturnType<typeof getDatabase>;
export type Shift = 'morning' | 'evening';
export type Usual = 'morning' | 'evening' | 'both' | 'off';

export class ShiftProfitError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export interface ShiftSettings { morningStart: string; morningEnd: string; closeAt: string; foodPct: number; redLabourPct: number }
const DEFAULTS: ShiftSettings = { morningStart: '08:00', morningEnd: '17:00', closeAt: '02:00', foodPct: 30, redLabourPct: 33 };
const KEY = 'shift_profit_settings';
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const EVENT_COMPS = new Set(['entertainer', 'event', 'event_person']);
const STAFF_COMPS = new Set(['staff_meal', 'manager_meal']);
export const WORK_DAYS_PER_MONTH = 26;

const r2 = (n: number) => Math.round(n * 100) / 100;

export function shiftSettings(): ShiftSettings {
  try {
    const raw = JSON.parse(getSettingValue(KEY) || '{}') as Partial<ShiftSettings>;
    return { ...DEFAULTS, ...raw };
  } catch { return { ...DEFAULTS }; }
}

export function saveShiftSettings(input: Record<string, unknown>): ShiftSettings {
  const next: ShiftSettings = { ...shiftSettings() };
  for (const k of ['morningStart', 'morningEnd', 'closeAt'] as const) {
    if (input[k] === undefined) continue;
    const v = String(input[k]);
    if (!HM.test(v)) throw new ShiftProfitError(400, 'Times look like 08:00.');
    next[k] = v;
  }
  for (const k of ['foodPct', 'redLabourPct'] as const) {
    if (input[k] === undefined) continue;
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new ShiftProfitError(400, 'A percentage between 0 and 100.');
    next[k] = n;
  }
  if (next.morningEnd <= next.morningStart) throw new ShiftProfitError(400, 'Morning must end after it starts.');
  upsertSettings({ [KEY]: JSON.stringify(next) });
  return next;
}

const ready = new WeakSet<object>();
function tables(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_usual_shift (
      user_id TEXT PRIMARY KEY,
      shift TEXT NOT NULL DEFAULT 'off',
      days_off TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT,
      updated_by_name TEXT
    );
  `);
  ready.add(db);
}

function hasTable(db: Db, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function salaries(db: Db): Map<string, number> {
  if (!hasTable(db, 'staff_pay')) return new Map();
  return new Map((db.prepare('SELECT user_id, salary_cents FROM staff_pay WHERE salary_cents > 0').all() as { user_id: string; salary_cents: number }[]).map((r) => [String(r.user_id), Number(r.salary_cents)]));
}

export interface UsualRow { userId: string; name: string; shift: Usual; daysOff: number[]; dailyCost: number | null }

/** Who usually works which shift, and their days off (0 = Monday). */
export function usualShifts(db: Db = getDatabase()): UsualRow[] {
  tables(db);
  const users = db.prepare(`
    SELECT id, name FROM users WHERE is_active = 1 AND role != 'owner'
      AND name NOT LIKE 'Register %' AND name NOT LIKE '%approval code%' ORDER BY LOWER(name)
  `).all() as { id: string; name: string }[];
  const rows = new Map((db.prepare('SELECT * FROM staff_usual_shift').all() as { user_id: string; shift: Usual; days_off: string }[]).map((r) => [String(r.user_id), r]));
  const pay = salaries(db);
  return users.map((u) => {
    const r = rows.get(String(u.id));
    let off: number[] = [];
    try { off = JSON.parse(r?.days_off || '[]'); } catch { off = []; }
    const s = pay.get(String(u.id));
    return { userId: String(u.id), name: u.name, shift: (r?.shift ?? 'off') as Usual, daysOff: off, dailyCost: s ? r2(s / 100 / WORK_DAYS_PER_MONTH) : null };
  });
}

export function setUsualShift(userId: string, input: Record<string, unknown>, byName: string, db: Db = getDatabase()): UsualRow[] {
  tables(db);
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) throw new ShiftProfitError(404, 'That person is not on the staff list.');
  const shift = String(input.shift ?? '');
  if (!['morning', 'evening', 'both', 'off'].includes(shift)) throw new ShiftProfitError(400, 'Morning, evening, both or off?');
  const raw = Array.isArray(input.daysOff) ? input.daysOff : [];
  const off = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  db.prepare(`
    INSERT INTO staff_usual_shift (user_id, shift, days_off, updated_at, updated_by_name) VALUES (?, ?, ?, datetime('now'), ?)
    ON CONFLICT(user_id) DO UPDATE SET shift = excluded.shift, days_off = excluded.days_off, updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name
  `).run(userId, shift, JSON.stringify(off), byName);
  return usualShifts(db);
}

/** Fixed monthly costs from Payables ("fixed each month"). */
function fixedMonthly(db: Db): { name: string; usd: number }[] {
  if (!hasTable(db, 'payees')) return [];
  return (db.prepare("SELECT name, fixed_cents FROM payees WHERE removed_at IS NULL AND pay_kind = 'fixed' AND fixed_cents > 0 ORDER BY name").all() as { name: string | null; fixed_cents: number }[])
    .map((p) => ({ name: p.name || 'Fixed cost', usd: Number(p.fixed_cents) / 100 }));
}

export interface ShiftNumbers {
  sales: number; bills: number; discounts: number; freeItems: number;
  food: number; labour: number; events: number; staffFood: number; fixed: number;
  costs: number; left: number; labourPct: number | null;
  /** Cash paid out for the market and supplies in this shift (shown, not taken off again). */
  marketPayouts: number;
}
export interface ShiftDay { date: string; weekday: string; morning: ShiftNumbers; evening: ShiftNumbers }
export interface ShiftProfit {
  from: string; to: string; settings: ShiftSettings;
  days: ShiftDay[];
  totals: { morning: ShiftNumbers; evening: ShiftNumbers };
  perDay: { morning: ShiftNumbers; evening: ShiftNumbers };
  byWeekday: { weekday: string; days: number; morning: ShiftNumbers; evening: ShiftNumbers }[];
  /** Average sales for each clock hour, per day. */
  byHour: { hour: number; shift: Shift; sales: number }[];
  labourSource: 'usual_shift';
  labourSetUp: boolean;
  fixedCosts: { name: string; usd: number }[];
  events: { date: string; shift: Shift; type: string; fees: number }[];
  /** Only with "staff · pay": who is counted on each shift. */
  people: UsualRow[] | null;
}

function blank(): ShiftNumbers {
  return { sales: 0, bills: 0, discounts: 0, freeItems: 0, food: 0, labour: 0, events: 0, staffFood: 0, fixed: 0, costs: 0, left: 0, labourPct: null, marketPayouts: 0 };
}
function finish(n: ShiftNumbers): ShiftNumbers {
  const costs = n.food + n.labour + n.events + n.staffFood + n.fixed;
  return {
    sales: r2(n.sales), bills: Math.round(n.bills * 10) / 10, discounts: r2(n.discounts), freeItems: r2(n.freeItems), food: r2(n.food), labour: r2(n.labour),
    events: r2(n.events), staffFood: r2(n.staffFood), fixed: r2(n.fixed), costs: r2(costs), left: r2(n.sales - costs),
    labourPct: n.sales > 0 ? Math.round((n.labour / n.sales) * 1000) / 10 : null, marketPayouts: r2(n.marketPayouts),
  };
}
const SUMMED: (keyof ShiftNumbers)[] = ['sales', 'bills', 'discounts', 'freeItems', 'food', 'labour', 'events', 'staffFood', 'fixed', 'marketPayouts'];
function add(a: ShiftNumbers, b: ShiftNumbers): ShiftNumbers {
  const out = blank();
  for (const k of SUMMED) (out[k] as number) = (a[k] as number) + (b[k] as number);
  return out;
}
function scale(a: ShiftNumbers, by: number): ShiftNumbers {
  const out = blank();
  if (!by) return out;
  for (const k of SUMMED) (out[k] as number) = (a[k] as number) / by;
  return out;
}

const minutes = (hm: string) => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${to}T12:00:00Z`);
  for (let i = 0; d <= end && i < 400; i++) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

export function shiftProfit(input: { from: unknown; to: unknown; withPeople?: boolean }, db: Db = getDatabase()): ShiftProfit {
  tables(db);
  const from = String(input.from ?? ''); const to = String(input.to ?? '');
  if (!DATE.test(from) || !DATE.test(to) || to < from) throw new ShiftProfitError(400, 'Choose the dates.');
  const dates = eachDate(from, to);
  if (dates.length > 366) throw new ShiftProfitError(400, 'Choose a year or less.');
  const s = shiftSettings();
  const tz = tenantTimezone();
  const dayStart = tenantBusinessDayStartTime(db);
  const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const localHM = (utc: string) => hourFmt.format(new Date(utc.replace(' ', 'T') + 'Z'));
  const mStart = minutes(s.morningStart); const mEnd = minutes(s.morningEnd);
  const bdStart = minutes(dayStart);
  // Minutes counted from the business-day start, so 00:30 stays in the evening of the day before.
  // Anything from the start of the business day (e.g. 07:00 early coffee) until the end of the morning is morning.
  const morningFrom = Math.min(mStart, bdStart);
  const inMorning = (hm: string) => {
    const m = (minutes(hm) - bdStart + 1440) % 1440 + bdStart;
    return m >= morningFrom && m < mEnd;
  };
  const shiftOf = (utc: string): Shift => (inMorning(localHM(utc)) ? 'morning' : 'evening');
  const morningHours = (mEnd - mStart) / 60;
  const closeRaw = minutes(s.closeAt);
  const closeM = closeRaw <= mEnd ? closeRaw + 1440 : closeRaw;
  const eveningHours = Math.max(1, (closeM - mEnd) / 60);
  const morningShare = morningHours / (morningHours + eveningHours);

  const people = usualShifts(db);
  const fixed = fixedMonthly(db);
  const fixedTotal = fixed.reduce((a, f) => a + f.usd, 0);
  const hourly = new Map<string, number>();
  const events: ShiftProfit['events'] = [];
  const hasMoves = hasTable(db, 'cash_drawer_movements');
  const hasEvents = hasTable(db, 'events') && hasTable(db, 'event_lineup') && hasTable(db, 'event_types');

  const days: ShiftDay[] = [];
  for (const date of dates) {
    const [startUtc, endUtc] = dayBoundsInTimezone(date, tz, dayStart);
    const wd = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
    const n: Record<Shift, ShiftNumbers> = { morning: blank(), evening: blank() };

    for (const b of db.prepare(`SELECT paid_at, total, COALESCE(discount_amount, 0) AS disc FROM bills WHERE payment_status = 'paid' AND paid_at >= ? AND paid_at < ?`).all(startUtc, endUtc) as { paid_at: string; total: number; disc: number }[]) {
      const sh = shiftOf(b.paid_at);
      n[sh].sales += Number(b.total) || 0; n[sh].bills += 1; n[sh].discounts += Number(b.disc) || 0;
      const key = `${Number(localHM(b.paid_at).slice(0, 2))}|${sh}`;
      hourly.set(key, (hourly.get(key) ?? 0) + (Number(b.total) || 0));
    }
    for (const c of db.prepare(`SELECT comped_at, comp_reason, unit_price, quantity FROM order_items WHERE comped_at IS NOT NULL AND comped_at >= ? AND comped_at < ?`).all(startUtc, endUtc) as { comped_at: string; comp_reason: string | null; unit_price: number; quantity: number }[]) {
      const sh = shiftOf(c.comped_at);
      const value = (Number(c.unit_price) || 0) * (Number(c.quantity) || 0);
      const cost = value * (s.foodPct / 100);
      if (EVENT_COMPS.has(String(c.comp_reason))) n[sh].events += cost;
      else if (STAFF_COMPS.has(String(c.comp_reason))) n[sh].staffFood += cost;
      else { n[sh].freeItems += value; n[sh].food += cost; }
    }
    if (hasMoves) {
      for (const m of db.prepare(`SELECT created_at, amount_cents, reason FROM cash_drawer_movements WHERE movement_type = 'pay_out' AND voided_at IS NULL AND created_at >= ? AND created_at < ?`).all(startUtc, endUtc) as { created_at: string; amount_cents: number; reason: string | null }[]) {
        const why = String(m.reason || '');
        if (/^tip jar/i.test(why) || /^staff (wages|advance)/i.test(why)) continue;
        const sh = shiftOf(m.created_at);
        const usd = (Number(m.amount_cents) || 0) / 100;
        if (/staff/i.test(why)) n[sh].staffFood += usd;
        else if (/\b(dj|band|singer|show|talent|performer|musician)\b/i.test(why)) n[sh].events += usd;
        else n[sh].marketPayouts += usd;
      }
    }
    if (hasEvents) {
      for (const e of db.prepare(`
        SELECT e.starts_at, COALESCE(t.name, 'Event') AS type, COALESCE((SELECT SUM(fee_cents) FROM event_lineup l WHERE l.event_id = e.id), 0) AS fee
        FROM events e LEFT JOIN event_types t ON t.id = e.type_id WHERE e.event_date = ? AND e.status != 'cancelled'
      `).all(date) as { starts_at: string; type: string; fee: number }[]) {
        const sh: Shift = inMorning(e.starts_at) ? 'morning' : 'evening';
        const fees = (Number(e.fee) || 0) / 100;
        n[sh].events += fees;
        events.push({ date, shift: sh, type: e.type, fees: r2(fees) });
      }
    }
    for (const p of people) {
      if (!p.dailyCost || p.shift === 'off' || p.daysOff.includes(wd)) continue;
      if (p.shift === 'both') { n.morning.labour += p.dailyCost / 2; n.evening.labour += p.dailyCost / 2; } else n[p.shift].labour += p.dailyCost;
    }
    const [y, mo] = date.split('-').map(Number);
    const fixedDay = fixedTotal / new Date(Date.UTC(y, mo, 0)).getUTCDate();
    n.morning.fixed += fixedDay * morningShare; n.evening.fixed += fixedDay * (1 - morningShare);
    for (const sh of ['morning', 'evening'] as Shift[]) n[sh].food += n[sh].sales * (s.foodPct / 100);
    days.push({ date, weekday: WEEKDAYS[wd], morning: finish(n.morning), evening: finish(n.evening) });
  }

  const sum = (list: ShiftDay[], sh: Shift) => list.reduce((a, d) => add(a, d[sh]), blank());
  const byWeekday = WEEKDAYS.map((w) => {
    const list = days.filter((d) => d.weekday === w);
    return { weekday: w, days: list.length, morning: finish(scale(sum(list, 'morning'), list.length)), evening: finish(scale(sum(list, 'evening'), list.length)) };
  });
  const firstHour = Math.floor(bdStart / 60);
  const byHour = [...hourly.entries()].map(([k, v]) => { const [h, sh] = k.split('|'); return { hour: Number(h), shift: sh as Shift, sales: r2(v / dates.length) }; })
    .sort((a, b) => ((a.hour - firstHour + 24) % 24) - ((b.hour - firstHour + 24) % 24));
  return {
    from, to, settings: s, days,
    totals: { morning: finish(sum(days, 'morning')), evening: finish(sum(days, 'evening')) },
    perDay: { morning: finish(scale(sum(days, 'morning'), days.length)), evening: finish(scale(sum(days, 'evening'), days.length)) },
    byWeekday, byHour, labourSource: 'usual_shift', labourSetUp: people.some((p) => !!p.dailyCost && p.shift !== 'off'),
    fixedCosts: fixed.map((f) => ({ name: f.name, usd: r2(f.usd) })), events,
    people: input.withPeople ? people : null,
  };
}
