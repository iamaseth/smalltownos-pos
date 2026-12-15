/**
 * BackStreet Riverside: Staff → the Staff tab (one row per person) and Days off.
 *
 * - One row per person: role, job, usual shift, hours each day, salary (only for people who may pay
 *   staff: staff · pay; a manager never gets salaries from the server), on the schedule.
 * - Hours each day (Mon..Sun): 'all' (any time), 'off' (usual day off) or 'HH:MM' (only from that time,
 *   e.g. staff at school in the day). Kept in staff_usual_shift next to the usual shift; its days_off list
 *   stays in step, so the shift report keeps working.
 * - Days off: a manager enters them (no approval step). The schedule shows them as Off; putting someone on
 *   a shift that day, or before their "from" time, only warns.
 * - Salary from the row changes only the salary (savePay would reset phone, Telegram and pay day).
 *
 * Tables are made here with CREATE TABLE IF NOT EXISTS (no numbered migration), like Staff access.
 */
import { randomUUID } from 'crypto';
import { getDatabase, localDateInTimezone, now } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { listPay } from './staff-pay';

type Db = ReturnType<typeof getDatabase>;

export class StaffBoardError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}
const bad = (message: string, code = 'bad_input'): never => { throw new StaffBoardError(400, code, message); };

export type Shift = 'morning' | 'evening' | 'both' | 'off';
const SHIFTS: Shift[] = ['morning', 'evening', 'both', 'off'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SALARY_CENTS = 10_000_000;

const ready = new WeakSet<object>();
function tables(d: Db): Db {
  if (ready.has(d)) return d;
  d.exec(`
    CREATE TABLE IF NOT EXISTS staff_usual_shift (
      user_id TEXT PRIMARY KEY,
      shift TEXT NOT NULL DEFAULT 'off',
      days_off TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT,
      updated_by_name TEXT
    );
    CREATE TABLE IF NOT EXISTS staff_days_off (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      from_date TEXT NOT NULL,
      to_date TEXT NOT NULL,
      reason TEXT,
      created_by_name TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_staff_days_off_dates ON staff_days_off(from_date, to_date);
  `);
  const cols = (d.prepare('PRAGMA table_info(staff_usual_shift)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('hours')) d.exec("ALTER TABLE staff_usual_shift ADD COLUMN hours TEXT");
  ready.add(d);
  return d;
}
const hasTable = (d: Db, name: string) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const hasCol = (d: Db, table: string, col: string) => hasTable(d, table) && (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);

/** Mon..Sun. From the saved hours, else from the old days-off list (everything else: any time). */
export function hoursOf(raw: { hours: string | null; days_off: string | null } | undefined): string[] {
  try {
    const h = raw?.hours ? JSON.parse(raw.hours) : null;
    if (Array.isArray(h) && h.length === 7 && h.every((x) => x === 'all' || x === 'off' || TIME.test(String(x)))) return h.map(String);
  } catch { /* fall back */ }
  let off: number[] = [];
  try { off = JSON.parse(raw?.days_off || '[]'); } catch { off = []; }
  return Array.from({ length: 7 }, (_, i) => (off.includes(i) ? 'off' : 'all'));
}

export interface BoardRow {
  id: string; name: string; role: string; active: boolean; hasPin: boolean; scheduleOnly: boolean;
  job: string | null; onSchedule: boolean; shift: Shift; hours: string[]; salaryCents?: number;
}

/** The Staff tab. Salaries only when withSalary (the caller checked staff · pay). */
export function board(withSalary: boolean, db: Db = getDatabase()): { rows: BoardRow[]; withSalary: boolean } {
  const d = tables(db);
  const settings = hasTable(d, 'staff_schedule_settings');
  const onSched = settings && hasCol(d, 'staff_schedule_settings', 'on_schedule');
  const users = d.prepare(`
    SELECT u.id, u.name, u.role, u.is_active, u.pin_hash IS NOT NULL AS has_pin, COALESCE(u.schedule_only, 0) AS schedule_only,
      ${settings ? 'st.job_label' : 'NULL'} AS job, ${onSched ? 'COALESCE(st.on_schedule, 1)' : '1'} AS on_schedule,
      us.shift, us.days_off, us.hours
    FROM users u
    ${settings ? 'LEFT JOIN staff_schedule_settings st ON st.user_id = u.id' : ''}
    LEFT JOIN staff_usual_shift us ON us.user_id = u.id
    WHERE u.id NOT IN ('register-ipad', 'staff-phone') AND COALESCE(u.email, '') NOT LIKE '%@device.local'
      AND u.name NOT LIKE 'Register %' AND u.name NOT LIKE '%approval code%'
    ORDER BY u.is_active DESC, LOWER(u.name)
  `).all() as { id: string; name: string; role: string; is_active: number; has_pin: number; schedule_only: number; job: string | null; on_schedule: number; shift: string | null; days_off: string | null; hours: string | null }[];
  const pay = withSalary && hasTable(d, 'staff_pay')
    ? new Map((d.prepare('SELECT user_id, salary_cents FROM staff_pay').all() as { user_id: string; salary_cents: number }[]).map((r) => [String(r.user_id), Number(r.salary_cents)]))
    : null;
  const rows = users.map((u) => {
    const row: BoardRow = {
      id: String(u.id), name: u.name, role: u.role, active: u.is_active === 1, hasPin: !!u.has_pin, scheduleOnly: !!u.schedule_only,
      job: u.job, onSchedule: u.on_schedule !== 0, shift: (SHIFTS.includes(u.shift as Shift) ? u.shift : 'off') as Shift,
      hours: hoursOf({ hours: u.hours, days_off: u.days_off }),
    };
    if (pay) row.salaryCents = pay.get(String(u.id)) ?? 0;
    return row;
  });
  return { rows, withSalary };
}

function person(d: Db, id: unknown): { id: string; name: string } {
  const p = d.prepare('SELECT id, name FROM users WHERE id = ?').get(String(id ?? '')) as { id: string; name: string } | undefined;
  if (!p) throw new StaffBoardError(404, 'not_found', 'That person is not on the staff list.');
  return p;
}

/** Usual shift and hours each day. Off days also go to days_off (the shift report reads that). */
export function saveHours(id: unknown, input: Record<string, unknown>, byName: string, db: Db = getDatabase()): void {
  const d = tables(db);
  const p = person(d, id);
  const cur = d.prepare('SELECT shift, days_off, hours FROM staff_usual_shift WHERE user_id = ?').get(p.id) as { shift: string; days_off: string; hours: string | null } | undefined;
  const shift = 'shift' in input ? (SHIFTS.includes(input.shift as Shift) ? input.shift as Shift : bad('Morning, evening, both or off?')) : ((cur?.shift as Shift) ?? 'off');
  let hours = hoursOf(cur);
  if ('hours' in input) {
    const h = input.hours;
    if (!Array.isArray(h) || h.length !== 7) bad('Seven days, Monday to Sunday.');
    hours = (h as unknown[]).map((x) => (x === 'all' || x === 'off' ? x : TIME.test(String(x)) ? String(x) : bad('Each day: All, Off or a time like 17:00.')));
  }
  const off = hours.map((x, i) => (x === 'off' ? i : -1)).filter((i) => i >= 0);
  d.prepare(`
    INSERT INTO staff_usual_shift (user_id, shift, days_off, hours, updated_at, updated_by_name) VALUES (?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(user_id) DO UPDATE SET shift = excluded.shift, days_off = excluded.days_off, hours = excluded.hours, updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name
  `).run(p.id, shift, JSON.stringify(off), JSON.stringify(hours), byName);
}

/** Only the salary: phone, Telegram, QR, pay day and papers stay as they are. */
export function saveSalary(id: unknown, rawCents: unknown, byName: string, db: Db = getDatabase()): void {
  const d = db;
  const p = person(d, id);
  const c = Number(rawCents);
  if (!Number.isInteger(c) || c < 0 || c > MAX_SALARY_CENTS) bad('Salary: a dollar amount per month.');
  listPay(d); // makes the staff_pay table (staff-pay.ts) if it is not there yet
  const before = d.prepare('SELECT salary_cents, tracked_from FROM staff_pay WHERE user_id = ?').get(p.id) as { salary_cents: number; tracked_from: string | null } | undefined;
  if (!before) {
    d.prepare('INSERT INTO staff_pay (user_id, salary_cents, updated_at, updated_by_name) VALUES (?, 0, ?, ?)').run(p.id, now(), byName);
  }
  // Like savePay: wages count as owed from the month before the salary is first entered.
  if (c > 0 && !before?.tracked_from) {
    const month = localDateInTimezone(new Date(), tenantTimezone()).slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    d.prepare('UPDATE staff_pay SET tracked_from = ? WHERE user_id = ?').run(prev, p.id);
  }
  d.prepare('UPDATE staff_pay SET salary_cents = ?, updated_at = ?, updated_by_name = ? WHERE user_id = ?').run(c, now(), byName, p.id);
}

/* ── days off ── */
export interface DayOff { id: string; userId: string; name: string; from: string; to: string; reason: string | null; by: string | null }
/** Days off between two dates; with nothing given, from today on. */
export function daysOff(rawFrom?: unknown, rawTo?: unknown, db: Db = getDatabase()): DayOff[] {
  const d = tables(db);
  const today = localDateInTimezone(new Date(), tenantTimezone());
  const from = rawFrom && DATE.test(String(rawFrom)) ? String(rawFrom) : today;
  const to = rawTo && DATE.test(String(rawTo)) ? String(rawTo) : '9999-12-31';
  return (d.prepare(`SELECT o.*, u.name FROM staff_days_off o JOIN users u ON u.id = o.user_id WHERE o.to_date >= ? AND o.from_date <= ? ORDER BY o.from_date, u.name`).all(from, to) as { id: string; user_id: string; name: string; from_date: string; to_date: string; reason: string | null; created_by_name: string | null }[])
    .map((r) => ({ id: r.id, userId: r.user_id, name: r.name, from: r.from_date, to: r.to_date, reason: r.reason, by: r.created_by_name }));
}
export function addDayOff(input: Record<string, unknown>, byName: string, db: Db = getDatabase()): { id: string } {
  const d = tables(db);
  const p = person(d, input.userId);
  const from = DATE.test(String(input.from ?? '')) ? String(input.from) : bad('Pick the first day off.');
  const to = input.to ? (DATE.test(String(input.to)) ? String(input.to) : bad('Pick the last day off.')) : from;
  if (to < from) bad('The last day is before the first day.');
  if (addDays(from, 60) < to) bad('At most two months at once.');
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 80) : null;
  const id = randomUUID();
  d.prepare('INSERT INTO staff_days_off (id, user_id, from_date, to_date, reason, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, p.id, from, to, reason, byName, now());
  return { id };
}
export function removeDayOff(id: unknown, db: Db = getDatabase()): void {
  const r = tables(db).prepare('DELETE FROM staff_days_off WHERE id = ?').run(String(id ?? ''));
  if (r.changes === 0) throw new StaffBoardError(404, 'not_found', 'That day off is gone.');
}

/** Days off that ended before today, the last three months, newest first. */
export function pastDaysOff(db: Db = getDatabase()): DayOff[] {
  const today = localDateInTimezone(new Date(), tenantTimezone());
  return daysOff(addDays(today, -92), '9999-12-31', db).filter((o) => o.to < today).reverse();
}

/* ── the schedule: who is off, and who may only work from a time ── */
export function addDays(dt: string, n: number): string {
  const [y, m, dd] = dt.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}
const weekday = (dt: string) => (new Date(`${dt}T12:00:00Z`).getUTCDay() + 6) % 7;
/** For the schedule between two dates: days off (by person and date) and each person's hours. */
export function scheduleLimits(from: string, to: string, db: Db = getDatabase()): { off: Record<string, Record<string, string>>; hours: Record<string, string[]> } {
  const d = tables(db);
  const off: Record<string, Record<string, string>> = {};
  for (const o of daysOff(from, to, d)) {
    for (let x = o.from < from ? from : o.from; x <= o.to && x <= to; x = addDays(x, 1)) {
      (off[o.userId] ??= {})[x] = o.reason ?? 'Day off';
    }
  }
  const hours: Record<string, string[]> = {};
  for (const r of d.prepare('SELECT user_id, days_off, hours FROM staff_usual_shift').all() as { user_id: string; days_off: string; hours: string | null }[]) hours[String(r.user_id)] = hoursOf(r);
  return { off, hours };
}
/** A warning (never a block) for putting someone on a shift. */
export function shiftWarning(staffId: string, date: string, start: string | null, db: Db = getDatabase()): string | null {
  const lim = scheduleLimits(date, date, db);
  const off = lim.off[staffId]?.[date];
  if (off) return `Day off that day (${off}).`;
  const h = lim.hours[staffId]?.[weekday(date)];
  if (h === 'off') return 'That is their usual day off.';
  if (h && h !== 'all' && start && start < h) return `Only from ${h} that day.`;
  return null;
}
