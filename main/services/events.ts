/**
 * BackStreet Riverside: Office → Events (owner only, v1).
 *
 * - Event types (Yoga, Tai chi, Open mic…): a colour, a usual time and so a usual row. Day = starts
 *   before 17:00, Night = 17:00 and later. Turned-off types are an archive: kept, not draggable.
 * - Talent: name, kind, colour, usual fee (planned, in cents) and a note. Turned-off talent goes to the
 *   bottom as an archive. No ID numbers, home addresses or bank details here.
 * - Events: a type on a date at a time, with a line-up of talent and their planned fees. Cancel keeps the
 *   event on the week (struck through); Delete removes a mistake. Moving keeps the time, so an event stays
 *   in its own row.
 * - Not here yet (waiting for the event coordinator's answers): Who we pay, Close shift, the performer tab,
 *   the P&L line, Promote and Postiz. Fees here are PLANNED only; nothing is paid or booked from them.
 *
 * Tables are made here with CREATE TABLE IF NOT EXISTS (no numbered migration), like Staff access.
 */
import { randomUUID } from 'crypto';
import { getDatabase, now, withTxn } from '../db';

type Db = ReturnType<typeof getDatabase>;

export class EventsError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}
const bad = (message: string, code = 'bad_input'): never => { throw new EventsError(400, code, message); };

export const COLOURS = ['green', 'teal', 'blue', 'indigo', 'purple', 'pink', 'orange', 'yellow'] as const;
export type Colour = typeof COLOURS[number];
export const NIGHT_FROM = '17:00';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_FEE_CENTS = 1_000_000;

/** Offered with a button, never added on their own. */
export const SUGGESTED_TYPES: { name: string; colour: Colour; start: string }[] = [
  { name: 'Tai chi', colour: 'green', start: '06:30' },
  { name: 'Yoga', colour: 'teal', start: '06:30' },
  { name: 'Aerobics', colour: 'green', start: '18:00' },
  { name: 'Open mic', colour: 'purple', start: '20:00' },
  { name: 'Quiz night', colour: 'blue', start: '19:00' },
  { name: 'Language exchange', colour: 'blue', start: '18:00' },
  { name: 'AI builders night', colour: 'indigo', start: '19:30' },
  { name: 'Live music', colour: 'pink', start: '20:00' },
  { name: 'Art show', colour: 'yellow', start: '18:00' },
  { name: 'Sunset walk', colour: 'orange', start: '17:00' },
  { name: 'Bar crawl', colour: 'orange', start: '20:00' },
];

const ready = new WeakSet<object>();
function db(): Db {
  const d = getDatabase();
  if (!ready.has(d)) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS event_types (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        colour TEXT NOT NULL DEFAULT 'green',
        default_start TEXT NOT NULL DEFAULT '19:00',
        default_end TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_talent (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT '',
        colour TEXT NOT NULL DEFAULT 'blue',
        usual_fee_cents INTEGER,
        fee_note TEXT,
        free_food_note TEXT,
        contact TEXT,
        note TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        type_id TEXT NOT NULL,
        event_date TEXT NOT NULL,
        starts_at TEXT NOT NULL,
        ends_at TEXT,
        place TEXT,
        note TEXT,
        status TEXT NOT NULL DEFAULT 'planned',
        cancel_reason TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
      CREATE TABLE IF NOT EXISTS event_lineup (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        talent_id TEXT NOT NULL,
        role TEXT,
        fee_cents INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_event_lineup_event ON event_lineup(event_id);
    `);
    ready.add(d);
  }
  return d;
}

/* ── small checks ── */
const text = (v: unknown, max: number, what: string, required = false): string | null => {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : bad(`${what}: text only.`);
  if (!s) return required ? bad(`${what} is needed.`) : null;
  if (s.length > max) bad(`${what} is too long (at most ${max} letters).`);
  return s;
};
const colour = (v: unknown): Colour => (COLOURS as readonly string[]).includes(String(v)) ? (v as Colour) : bad('Pick one of the colours.');
const time = (v: unknown, what: string, required = true): string | null => {
  if (v == null || v === '') return required ? bad(`${what} is needed.`) : null;
  return TIME.test(String(v)) ? String(v) : bad(`${what}: use a time like 19:30.`);
};
const date = (v: unknown): string => {
  const s = String(v ?? '');
  if (!DATE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) bad('Pick a date.');
  return s;
};
const cents = (v: unknown, what: string): number | null => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > MAX_FEE_CENTS) bad(`${what}: a dollar amount up to $10,000.`);
  return n;
};
export const rowOf = (start: string): 'day' | 'night' => (start < NIGHT_FROM ? 'day' : 'night');
export function addDays(d: string, n: number): string {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}
/** Monday of the week that holds this date. */
export function mondayOf(d: string): string {
  const day = new Date(`${date(d)}T00:00:00Z`).getUTCDay();
  return addDays(d, -((day + 6) % 7));
}

/* ── rows ── */
interface TypeRow { id: string; name: string; colour: Colour; default_start: string; default_end: string | null; active: number; sort_order: number }
interface TalentRow { id: string; name: string; kind: string; colour: Colour; usual_fee_cents: number | null; fee_note: string | null; free_food_note: string | null; contact: string | null; note: string | null; active: number }
interface EventRow { id: string; type_id: string; event_date: string; starts_at: string; ends_at: string | null; place: string | null; note: string | null; status: 'planned' | 'cancelled'; cancel_reason: string | null }
interface LineupRow { id: string; event_id: string; talent_id: string; role: string | null; fee_cents: number | null; sort_order: number }

const typeOut = (t: TypeRow) => ({ id: t.id, name: t.name, colour: t.colour, start: t.default_start, end: t.default_end, row: rowOf(t.default_start), active: t.active === 1 });
const talentOut = (t: TalentRow) => ({ id: t.id, name: t.name, kind: t.kind, colour: t.colour, usualFeeCents: t.usual_fee_cents, feeNote: t.fee_note, freeFoodNote: t.free_food_note, contact: t.contact, note: t.note, active: t.active === 1 });

function lineupOf(d: Db, ids: string[]): Map<string, LineupRow[]> {
  const out = new Map<string, LineupRow[]>();
  if (ids.length === 0) return out;
  const rows = d.prepare(`SELECT * FROM event_lineup WHERE event_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order`).all(...ids) as LineupRow[];
  for (const r of rows) out.set(r.event_id, [...(out.get(r.event_id) ?? []), r]);
  return out;
}
const eventOut = (e: EventRow, lineup: LineupRow[]) => ({
  id: e.id, typeId: e.type_id, date: e.event_date, start: e.starts_at, end: e.ends_at, row: rowOf(e.starts_at), place: e.place, note: e.note,
  status: e.status, cancelReason: e.cancel_reason,
  lineup: lineup.map((l) => ({ id: l.id, talentId: l.talent_id, role: l.role, feeCents: l.fee_cents })),
  feeCents: lineup.some((l) => l.fee_cents != null) ? lineup.reduce((s, l) => s + (l.fee_cents ?? 0), 0) : null,
});
function feesBetween(d: Db, from: string, to: string): number {
  const r = d.prepare(`SELECT COALESCE(SUM(l.fee_cents), 0) AS c FROM event_lineup l JOIN events e ON e.id = l.event_id
    WHERE e.status = 'planned' AND e.event_date >= ? AND e.event_date <= ?`).get(from, to) as { c: number };
  return r.c;
}

/* ── the page ── */
export function weekPage(rawStart: unknown) {
  const d = db();
  const start = mondayOf(rawStart ? String(rawStart) : new Date().toISOString().slice(0, 10));
  const end = addDays(start, 6);
  const types = (d.prepare('SELECT * FROM event_types ORDER BY active DESC, sort_order, name COLLATE NOCASE').all() as TypeRow[]).map(typeOut);
  const talent = (d.prepare('SELECT * FROM event_talent ORDER BY active DESC, name COLLATE NOCASE').all() as TalentRow[]).map(talentOut);
  const rows = d.prepare('SELECT * FROM events WHERE event_date >= ? AND event_date <= ? ORDER BY event_date, starts_at').all(start, end) as EventRow[];
  const lineup = lineupOf(d, rows.map((r) => r.id));
  const events = rows.map((r) => eventOut(r, lineup.get(r.id) ?? []));
  const month = start.slice(0, 7);
  const monthEnd = addDays(`${addDays(`${month}-28`, 4).slice(0, 7)}-01`, -1);
  return {
    start, end, days: Array.from({ length: 7 }, (_, i) => addDays(start, i)), nightFrom: NIGHT_FROM,
    colours: COLOURS, types, talent, events,
    suggested: SUGGESTED_TYPES.filter((s) => !types.some((t) => t.name.toLowerCase() === s.name.toLowerCase())).map((s) => s.name),
    metrics: {
      eventsThisWeek: events.filter((e) => e.status === 'planned').length,
      cancelledThisWeek: events.filter((e) => e.status === 'cancelled').length,
      feesThisWeekCents: feesBetween(d, start, end),
      feesThisMonthCents: feesBetween(d, `${month}-01`, monthEnd),
      month,
    },
  };
}

/* ── event types ── */
export function saveType(b: Record<string, unknown>): void {
  const d = db();
  const name = text(b.name, 40, 'Name', true) as string;
  const c = colour(b.colour);
  const start = time(b.start, 'Usual start') as string;
  const end = time(b.end, 'Usual end', false);
  const active = b.active === false ? 0 : 1;
  const t = now();
  const clash = d.prepare('SELECT id FROM event_types WHERE lower(name) = lower(?) AND id <> ?').get(name, String(b.id ?? '')) as { id: string } | undefined;
  if (clash) bad('There is already an event type with that name.', 'duplicate');
  if (b.id) {
    const r = d.prepare('UPDATE event_types SET name = ?, colour = ?, default_start = ?, default_end = ?, active = ?, updated_at = ? WHERE id = ?').run(name, c, start, end, active, t, String(b.id));
    if (r.changes === 0) throw new EventsError(404, 'not_found', 'That event type is gone.');
    return;
  }
  const order = (d.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM event_types').get() as { n: number }).n;
  d.prepare('INSERT INTO event_types (id, name, colour, default_start, default_end, active, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), name, c, start, end, active, order, t, t);
}
export function addSuggestedTypes(names: unknown): number {
  const want = Array.isArray(names) ? new Set(names.map(String)) : null;
  let n = 0;
  withTxn(() => {
    for (const s of SUGGESTED_TYPES) {
      if (want && !want.has(s.name)) continue;
      if (db().prepare('SELECT 1 FROM event_types WHERE lower(name) = lower(?)').get(s.name)) continue;
      saveType({ name: s.name, colour: s.colour, start: s.start });
      n += 1;
    }
  });
  return n;
}

/* ── talent ── */
export function saveTalent(b: Record<string, unknown>): { id: string } {
  const d = db();
  const name = text(b.name, 60, 'Name', true) as string;
  const kind = text(b.kind, 40, 'Kind') ?? '';
  const c = colour(b.colour);
  const fee = cents(b.usualFeeCents, 'Usual fee');
  const feeNote = text(b.feeNote, 40, 'Fee note');
  const food = text(b.freeFoodNote, 80, 'Free food and drinks');
  const contact = text(b.contact, 80, 'Contact');
  const note = text(b.note, 300, 'Note');
  const active = b.active === false ? 0 : 1;
  const t = now();
  if (b.id) {
    const r = d.prepare(`UPDATE event_talent SET name = ?, kind = ?, colour = ?, usual_fee_cents = ?, fee_note = ?, free_food_note = ?, contact = ?, note = ?, active = ?, updated_at = ? WHERE id = ?`)
      .run(name, kind, c, fee, feeNote, food, contact, note, active, t, String(b.id));
    if (r.changes === 0) throw new EventsError(404, 'not_found', 'That person is gone.');
    return { id: String(b.id) };
  }
  const id = randomUUID();
  d.prepare(`INSERT INTO event_talent (id, name, kind, colour, usual_fee_cents, fee_note, free_food_note, contact, note, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, name, kind, c, fee, feeNote, food, contact, note, active, t, t);
  return { id };
}
export function talentHistory(id: unknown) {
  const d = db();
  const rows = d.prepare(`SELECT e.id, e.event_date AS date, e.starts_at AS start, e.status, t.name AS type, l.fee_cents AS feeCents, l.role
    FROM event_lineup l JOIN events e ON e.id = l.event_id LEFT JOIN event_types t ON t.id = e.type_id
    WHERE l.talent_id = ? ORDER BY e.event_date DESC, e.starts_at DESC LIMIT 60`).all(String(id ?? ''));
  return { events: rows };
}

/* ── events ── */
function activeType(d: Db, id: unknown): TypeRow {
  const t = d.prepare('SELECT * FROM event_types WHERE id = ?').get(String(id ?? '')) as TypeRow | undefined;
  if (!t) bad('Pick an event type.');
  return t as TypeRow;
}
export function saveEvent(b: Record<string, unknown>, actor: string): { id: string } {
  const d = db();
  const type = activeType(d, b.typeId);
  if (!b.id && type.active !== 1) bad('That event type is turned off. Turn it on in Edit list first.', 'type_off');
  const day = date(b.date);
  const start = (time(b.start ?? type.default_start, 'Start') as string);
  const end = time(b.end, 'End', false);
  if (end && end <= start && rowOf(start) === 'day') bad('A day event has to end after it starts.');
  const place = text(b.place, 60, 'Place');
  const note = text(b.note, 300, 'Note for staff');
  const lineIn = Array.isArray(b.lineup) ? b.lineup : [];
  if (lineIn.length > 20) bad('At most 20 people on one event.');
  const lines = lineIn.map((raw, i) => {
    const l = (raw ?? {}) as Record<string, unknown>;
    const talent = d.prepare('SELECT id FROM event_talent WHERE id = ?').get(String(l.talentId ?? '')) as { id: string } | undefined;
    if (!talent) bad('Pick a person from the talent list.');
    return { talentId: (talent as { id: string }).id, role: text(l.role, 40, 'Role'), fee: cents(l.feeCents, 'Fee'), order: i };
  });
  const t = now();
  const id = b.id ? String(b.id) : randomUUID();
  withTxn(() => {
    if (b.id) {
      const r = d.prepare('UPDATE events SET type_id = ?, event_date = ?, starts_at = ?, ends_at = ?, place = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?')
        .run(type.id, day, start, end, place, note, actor, t, id);
      if (r.changes === 0) throw new EventsError(404, 'not_found', 'That event is gone.');
      d.prepare('DELETE FROM event_lineup WHERE event_id = ?').run(id);
    } else {
      d.prepare(`INSERT INTO events (id, type_id, event_date, starts_at, ends_at, place, note, status, created_by, created_at, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?)`).run(id, type.id, day, start, end, place, note, actor, t, actor, t);
    }
    const ins = d.prepare('INSERT INTO event_lineup (id, event_id, talent_id, role, fee_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?)');
    for (const l of lines) ins.run(randomUUID(), id, l.talentId, l.role, l.fee, l.order);
  });
  return { id };
}
function eventOrFail(d: Db, id: unknown): EventRow {
  const e = d.prepare('SELECT * FROM events WHERE id = ?').get(String(id ?? '')) as EventRow | undefined;
  if (!e) throw new EventsError(404, 'not_found', 'That event is gone.');
  return e;
}
/** Drag to another day: the time stays, so the event stays in its row. A drop on the other row is refused. */
export function moveEvent(b: Record<string, unknown>, actor: string): void {
  const d = db();
  const e = eventOrFail(d, b.id);
  const day = date(b.date);
  if (b.row && b.row !== rowOf(e.starts_at)) {
    bad(rowOf(e.starts_at) === 'day' ? 'Day events stay in the Day row. Change the time in the event to make it a night event.' : 'Night events stay in the Night row. Change the time in the event to make it a day event.', 'wrong_row');
  }
  d.prepare('UPDATE events SET event_date = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(day, actor, now(), e.id);
}
export function cancelEvent(b: Record<string, unknown>, actor: string): void {
  const d = db();
  const e = eventOrFail(d, b.id);
  const reason = text(b.reason, 120, 'Reason');
  d.prepare("UPDATE events SET status = 'cancelled', cancel_reason = ?, updated_by = ?, updated_at = ? WHERE id = ?").run(reason, actor, now(), e.id);
}
export function restoreEvent(b: Record<string, unknown>, actor: string): void {
  const d = db();
  const e = eventOrFail(d, b.id);
  d.prepare("UPDATE events SET status = 'planned', cancel_reason = NULL, updated_by = ?, updated_at = ? WHERE id = ?").run(actor, now(), e.id);
}
export function deleteEvent(b: Record<string, unknown>): void {
  const d = db();
  const e = eventOrFail(d, b.id);
  withTxn(() => {
    d.prepare('DELETE FROM event_lineup WHERE event_id = ?').run(e.id);
    d.prepare('DELETE FROM events WHERE id = ?').run(e.id);
  });
}
/** Copies last week's planned events (with their line-up) into this week. Skips what is already there. */
export function copyLastWeek(rawStart: unknown, actor: string): { copied: number; skipped: number } {
  const d = db();
  const start = mondayOf(String(rawStart ?? ''));
  const from = addDays(start, -7);
  const src = d.prepare("SELECT * FROM events WHERE status = 'planned' AND event_date >= ? AND event_date <= ? ORDER BY event_date, starts_at").all(from, addDays(from, 6)) as EventRow[];
  const lineup = lineupOf(d, src.map((e) => e.id));
  let copied = 0;
  let skipped = 0;
  withTxn(() => {
    for (const e of src) {
      const day = addDays(e.event_date, 7);
      if (d.prepare("SELECT 1 FROM events WHERE type_id = ? AND event_date = ? AND starts_at = ? AND status = 'planned'").get(e.type_id, day, e.starts_at)) { skipped += 1; continue; }
      const id = randomUUID();
      const t = now();
      d.prepare(`INSERT INTO events (id, type_id, event_date, starts_at, ends_at, place, note, status, created_by, created_at, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?)`).run(id, e.type_id, day, e.starts_at, e.ends_at, e.place, e.note, actor, t, actor, t);
      const ins = d.prepare('INSERT INTO event_lineup (id, event_id, talent_id, role, fee_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?)');
      for (const l of lineup.get(e.id) ?? []) ins.run(randomUUID(), id, l.talent_id, l.role, l.fee_cents, l.sort_order);
      copied += 1;
    }
  });
  return { copied, skipped };
}
