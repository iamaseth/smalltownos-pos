/**
 * BackStreet Riverside: Events → Acts (the event coordinator's month timetable).
 *
 * - One acts list (event_talent) shared by both places: Riverside and Bassac Lane.
 * - A booking = one act on one night at one place, with its own time, price, poster, invoice and posts.
 *   The price starts as the last price for that act at that place (else the act's usual fee).
 * - Bassac Lane is a different bar and is NOT connected to this till: its bookings are only kept here.
 *   Nothing in this file is read by Riverside's sales, shift, P&L or Promotions reports (they read the
 *   events / event_lineup tables of the week schedule, not event_bookings).
 * - Checks only WARN (never block): same act twice on one night, overlapping times, less than 40 minutes
 *   between the two places, no time yet. Times after midnight belong to the night they start in.
 * - Posts: the coordinator adds each post time herself (no defaults) and ticks the channels. Until
 *   Postiz is connected they wait here as "Posts to make" with the poster and text to copy.
 * - Talent pay (events · pay: the owner, and whoever she allows): Riverside's acts to pay. The performer
 *   must give an invoice first (photo or PDF, added in Events or right in Pay). From the drawer: the
 *   cashier (anyone with cash · movements · manage) types their PIN, and it goes on the shift as a pay-out
 *   with the invoice photo, so it shows in today's spending at closing. Or bank, or other. Bassac Lane is
 *   only planned here, never paid.
 *
 * Tables are made here with CREATE TABLE IF NOT EXISTS (no numbered migration), like Events.
 * Files (posters, invoices) live on the data volume, never in SQLite.
 */
import { randomUUID, createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { app } from 'electron';
import { getDatabase, localDateInTimezone, now, withTxn } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { getOpenSession } from './shift-session-gate';
import { recordTillPayOut } from './till-payout';
import bcrypt from 'bcryptjs';
import { hasPermission } from './authorization';

type Db = ReturnType<typeof getDatabase>;

export class ActsError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}
const bad = (message: string, code = 'bad_input'): never => { throw new ActsError(400, code, message); };

export const VENUES = ['riverside', 'bassac'] as const;
export type Venue = typeof VENUES[number];
export const VENUE_NAME: Record<Venue, string> = { riverside: 'Riverside', bassac: 'Bassac Lane' };
export const CHANNELS = ['facebook', 'instagram', 'tiktok', 'telegram'] as const;
export type Channel = typeof CHANNELS[number];
/** When a post goes out, counted from the act's start. Day offsets also take a clock time. */
export const POST_WHEN = ['3d', '2d', '1d', 'same', '2h', '1h'] as const;
export type PostWhen = typeof POST_WHEN[number];
export const POST_WHEN_NAME: Record<PostWhen, string> = { '3d': '3 days before', '2d': '2 days before', '1d': '1 day before', same: 'Same day', '2h': '2 hours before', '1h': '1 hour before' };
export const GAP_MINUTES = 40;
/** A night runs from 06:00 to 06:00 the next morning: 01:00 on the 12th's line is the 12th's night. */
const NIGHT_STARTS = 6 * 60;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_CENTS = 1_000_000;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const FILE_MIME = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['application/pdf', 'pdf']]);

const ready = new WeakSet<object>();
export function actsDb(): Db {
  const d = getDatabase();
  if (!ready.has(d)) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS event_talent (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT '', colour TEXT NOT NULL DEFAULT 'blue',
        usual_fee_cents INTEGER, fee_note TEXT, free_food_note TEXT, contact TEXT, note TEXT,
        active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_bookings (
        id TEXT PRIMARY KEY,
        venue TEXT NOT NULL CHECK (venue IN ('riverside', 'bassac')),
        talent_id TEXT NOT NULL,
        show_date TEXT NOT NULL,
        starts_at TEXT,
        ends_at TEXT,
        price_cents INTEGER,
        note TEXT,
        paid_at TEXT,
        paid_by TEXT,
        paid_by_name TEXT,
        paid_how TEXT,
        paid_note TEXT,
        drawer_movement_id INTEGER,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_event_bookings_date ON event_bookings(show_date);
      CREATE INDEX IF NOT EXISTS idx_event_bookings_talent ON event_bookings(talent_id);
      CREATE TABLE IF NOT EXISTS event_booking_files (
        id TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('poster', 'invoice')),
        file_path TEXT NOT NULL,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        uploaded_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_event_booking_files_booking ON event_booking_files(booking_id);
      CREATE TABLE IF NOT EXISTS event_posts (
        id TEXT PRIMARY KEY,
        booking_id TEXT NOT NULL,
        post_when TEXT NOT NULL,
        at_time TEXT,
        channels TEXT NOT NULL,
        body TEXT,
        status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'done')),
        done_by_name TEXT,
        done_at TEXT,
        postiz_id TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_event_posts_booking ON event_posts(booking_id);
    `);
    const cols = (d.prepare('PRAGMA table_info(event_bookings)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('pay_due')) d.exec('ALTER TABLE event_bookings ADD COLUMN pay_due TEXT');
    ready.add(d);
    moveWeekScheduleOnce(d);
  }
  return d;
}

/**
 * One calendar: the old week schedule (event types + line-up) moves into bookings once, at Riverside.
 * Each planned event becomes a booking per person on its line-up (with their fee), or, with no one on
 * it, a booking of an act named after the event type. The old rows are kept, marked 'moved'.
 */
function moveWeekScheduleOnce(d: Db): void {
  const has = (t: string) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (!has('events') || !has('event_lineup') || !has('event_types')) return;
  const rows = d.prepare("SELECT e.*, t.name AS type_name FROM events e LEFT JOIN event_types t ON t.id = e.type_id WHERE e.status = 'planned'").all() as { id: string; event_date: string; starts_at: string; ends_at: string | null; note: string | null; type_name: string | null; created_by: string }[];
  if (rows.length === 0) return;
  const t = now();
  const actFor = (name: string): string => {
    const hit = d.prepare('SELECT id FROM event_talent WHERE lower(name) = lower(?)').get(name) as { id: string } | undefined;
    if (hit) return hit.id;
    const id = randomUUID();
    d.prepare(`INSERT INTO event_talent (id, name, kind, colour, active, created_at, updated_at) VALUES (?, ?, '', 'pink', 1, ?, ?)`).run(id, name, t, t);
    return id;
  };
  withTxn(() => {
    const ins = d.prepare(`INSERT INTO event_bookings (id, venue, talent_id, show_date, starts_at, ends_at, price_cents, note, created_by, created_at, updated_by, updated_at)
      VALUES (?, 'riverside', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const e of rows) {
      const lineup = d.prepare('SELECT talent_id, fee_cents FROM event_lineup WHERE event_id = ? ORDER BY sort_order').all(e.id) as { talent_id: string; fee_cents: number | null }[];
      const end = e.ends_at ?? hhmm(mins(e.starts_at) + 60);
      const who = lineup.length ? lineup : [{ talent_id: actFor(e.type_name ?? 'Event'), fee_cents: null }];
      for (const l of who) ins.run(randomUUID(), l.talent_id, e.event_date, e.starts_at, end, l.fee_cents, e.note, e.created_by || 'system', t, e.created_by || 'system', t);
      d.prepare("UPDATE events SET status = 'moved', updated_at = ? WHERE id = ?").run(t, e.id);
    }
  });
}

/** Riverside's acts between two dates, for the shift report and Promotions (Bassac Lane is never in them). */
export function riversideShows(from: string, to: string): { id: string; date: string; start: string | null; end: string | null; act: string; feeCents: number; paidFromDrawer: boolean }[] {
  const d = actsDb();
  return (d.prepare(`SELECT b.id, b.show_date AS date, b.starts_at AS start, b.ends_at AS "end", COALESCE(t.name, 'Act') AS act, COALESCE(b.price_cents, 0) AS feeCents,
      b.drawer_movement_id IS NOT NULL AS paidFromDrawer
    FROM event_bookings b LEFT JOIN event_talent t ON t.id = b.talent_id WHERE b.venue = 'riverside' AND b.show_date >= ? AND b.show_date <= ? ORDER BY b.show_date, b.starts_at`)
    .all(from, to) as { id: string; date: string; start: string | null; end: string | null; act: string; feeCents: number; paidFromDrawer: number }[])
    .map((r) => ({ ...r, paidFromDrawer: !!r.paidFromDrawer }));
}

/* ── small checks ── */
const text = (v: unknown, max: number, what: string, required = false): string | null => {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : bad(`${what}: text only.`);
  if (!s) return required ? bad(`${what} is needed.`) : null;
  if (s.length > max) bad(`${what} is too long (at most ${max} letters).`);
  return s;
};
const time = (v: unknown, what: string): string | null => {
  if (v == null || v === '') return null;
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
  if (!Number.isInteger(n) || n < 0 || n > MAX_CENTS) bad(`${what}: a dollar amount up to $10,000.`);
  return n;
};
const venue = (v: unknown): Venue => ((VENUES as readonly string[]).includes(String(v)) ? (v as Venue) : bad('Pick Riverside or Bassac Lane.'));
export function addDays(d: string, n: number): string {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd + n)).toISOString().slice(0, 10);
}
const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmm = (m: number) => `${String(Math.floor((((m % 1440) + 1440) % 1440) / 60)).padStart(2, '0')}:${String((((m % 1440) + 1440) % 1440) % 60).padStart(2, '0')}`;

/* ── checks (warnings only) ── */
export interface Slot { id: string; talentId: string; venue: Venue; date: string; start: string | null; end: string | null }
/** Minutes from the start of the night (06:00): after-midnight times count as later the same night. */
export function nightSpan(start: string, end: string | null): [number, number] {
  let a = mins(start);
  if (a < NIGHT_STARTS) a += 1440;
  if (!end) return [a, a + 120];
  let b = mins(end);
  if (b < NIGHT_STARTS) b += 1440;
  if (b <= a) b += 1440;
  return [a, b];
}
const showTime = (s: Slot) => (s.start ? `${s.start}${s.end ? `–${s.end}` : ''}` : 'time not set');
/** Plain-language warnings for one booking, checked against the other bookings of that night (both places). */
export function slotWarnings(target: Slot, others: Slot[], actName: string): string[] {
  const out: string[] = [];
  if (!target.start) out.push('No time yet: its posts wait until it has one.');
  for (const o of others) {
    if (o.id === target.id || o.talentId !== target.talentId || o.date !== target.date) continue;
    const where = VENUE_NAME[o.venue];
    if (!target.start || !o.start) {
      out.push(`${actName} is also booked this night at ${where} (${showTime(o)}).`);
      continue;
    }
    const [a1, a2] = nightSpan(target.start, target.end);
    const [b1, b2] = nightSpan(o.start, o.end);
    if (a1 < b2 && b1 < a2) {
      out.push(`${actName} is at ${where} ${showTime(o)} that night: the times overlap.`);
    } else {
      const gap = a1 >= b2 ? a1 - b2 : b1 - a2;
      if (o.venue !== target.venue && gap < GAP_MINUTES) out.push(`Only ${gap} min between ${where} (${showTime(o)}) and here.`);
      else out.push(`${actName} is also booked this night at ${where} (${showTime(o)}).`);
    }
  }
  return out;
}

/** When a post goes out, as local 'YYYY-MM-DD HH:MM', or null while the act has no time. */
export function postSendAt(show: { date: string; start: string | null }, when: PostWhen, at: string | null): string | null {
  if (!show.start) return null;
  const startMin = mins(show.start);
  const day = startMin < NIGHT_STARTS ? addDays(show.date, 1) : show.date;
  if (when === '2h' || when === '1h') {
    const m = startMin - (when === '2h' ? 120 : 60);
    return `${m < 0 ? addDays(day, -1) : day} ${hhmm(m)}`;
  }
  const back = when === '3d' ? 3 : when === '2d' ? 2 : when === '1d' ? 1 : 0;
  return `${addDays(show.date, -back)} ${at ?? '12:00'}`;
}

/* ── rows ── */
interface TalentRow { id: string; name: string; kind: string; colour: string; usual_fee_cents: number | null; active: number }
interface BookingRow {
  id: string; venue: Venue; talent_id: string; show_date: string; starts_at: string | null; ends_at: string | null; price_cents: number | null; note: string | null;
  paid_at: string | null; paid_by_name: string | null; paid_how: string | null; paid_note: string | null;
}
interface FileRow { id: string; booking_id: string; kind: 'poster' | 'invoice'; file_path: string; mime: string; bytes: number; created_at: string }
interface PostRow { id: string; booking_id: string; post_when: PostWhen; at_time: string | null; channels: string; body: string | null; status: 'waiting' | 'done'; done_by_name: string | null; done_at: string | null }

const slotOf = (b: BookingRow): Slot => ({ id: b.id, talentId: b.talent_id, venue: b.venue, date: b.show_date, start: b.starts_at, end: b.ends_at });

function lastPrice(d: Db, talentId: string, v: Venue): number | null {
  const r = d.prepare('SELECT price_cents FROM event_bookings WHERE talent_id = ? AND venue = ? AND price_cents IS NOT NULL ORDER BY show_date DESC, updated_at DESC LIMIT 1').get(talentId, v) as { price_cents: number } | undefined;
  if (r) return r.price_cents;
  const t = d.prepare('SELECT usual_fee_cents FROM event_talent WHERE id = ?').get(talentId) as { usual_fee_cents: number | null } | undefined;
  return t?.usual_fee_cents ?? null;
}

function monthBounds(raw: unknown): { month: string; from: string; to: string } {
  const m = raw ? String(raw) : new Date().toISOString().slice(0, 7);
  if (!MONTH.test(m)) bad('Pick a month.');
  const from = `${m}-01`;
  const to = addDays(`${addDays(`${m}-28`, 4).slice(0, 7)}-01`, -1);
  return { month: m, from, to };
}

/* ── the page ── */
export function actsMonth(rawMonth: unknown, rawVenue: unknown, rawFrom?: unknown, rawTo?: unknown) {
  const d = actsDb();
  const v = rawVenue ? venue(rawVenue) : 'riverside';
  let { month, from, to } = monthBounds(rawMonth);
  if (rawFrom && rawTo) {
    from = date(rawFrom); to = date(rawTo);
    if (to < from || addDays(from, 42) < to) bad('Pick up to six weeks.');
    month = from.slice(0, 7);
  }
  const talent = (d.prepare('SELECT id, name, kind, colour, usual_fee_cents, active FROM event_talent ORDER BY active DESC, name COLLATE NOCASE').all() as TalentRow[])
    .map((t) => ({ id: t.id, name: t.name, kind: t.kind, colour: t.colour, usualFeeCents: t.usual_fee_cents, active: t.active === 1 }));
  const nameOf = new Map(talent.map((t) => [t.id, t.name]));
  // Both places for the whole month (the checks look across them); the page shows one place.
  const all = d.prepare('SELECT * FROM event_bookings WHERE show_date >= ? AND show_date <= ? ORDER BY show_date, starts_at').all(from, to) as BookingRow[];
  const slots = all.map(slotOf);
  const mine = all.filter((b) => b.venue === v);
  const ids = mine.map((b) => b.id);
  const files = ids.length ? d.prepare(`SELECT id, booking_id, kind, file_path, mime, bytes, created_at FROM event_booking_files WHERE booking_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`).all(...ids) as FileRow[] : [];
  const posts = ids.length ? d.prepare(`SELECT * FROM event_posts WHERE booking_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at`).all(...ids) as PostRow[] : [];
  const fileOf = (id: string, kind: 'poster' | 'invoice') => {
    const f = files.filter((x) => x.booking_id === id && x.kind === kind).pop();
    return f ? { id: f.id, mime: f.mime } : null;
  };
  const bookings = mine.map((b) => {
    const actName = nameOf.get(b.talent_id) ?? 'This act';
    return {
      id: b.id, venue: b.venue, talentId: b.talent_id, act: actName, date: b.show_date, start: b.starts_at, end: b.ends_at,
      priceCents: b.price_cents, note: b.note,
      paid: b.paid_at ? { at: b.paid_at, by: b.paid_by_name, how: b.paid_how } : null,
      payBy: (b as BookingRow & { pay_due?: string | null }).pay_due ?? null,
      poster: fileOf(b.id, 'poster'), invoice: fileOf(b.id, 'invoice'),
      posts: posts.filter((p) => p.booking_id === b.id).map((p) => ({
        id: p.id, when: p.post_when, whenName: POST_WHEN_NAME[p.post_when], at: p.at_time, channels: p.channels.split(',').filter(Boolean),
        body: p.body, status: p.status, doneBy: p.done_by_name, sendAt: postSendAt({ date: b.show_date, start: b.starts_at }, p.post_when, p.at_time),
      })),
      warnings: slotWarnings(slotOf(b), slots, actName),
    };
  });
  const total = (x: BookingRow[]) => x.reduce((s, b) => s + (b.price_cents ?? 0), 0);
  const days: string[] = [];
  for (let x = from; x <= to; x = addDays(x, 1)) days.push(x);
  const lastPrices: Record<string, number | null> = {};
  for (const t of talent) lastPrices[t.id] = lastPrice(d, t.id, v);
  return {
    month, venue: v, venueName: VENUE_NAME[v], venues: VENUES.map((x) => ({ id: x, name: VENUE_NAME[x] })), days, talent, bookings, lastPrices,
    channels: CHANNELS, postWhen: POST_WHEN.map((w) => ({ id: w, name: POST_WHEN_NAME[w], needsTime: !w.endsWith('h') })),
    totals: {
      riversideCents: total(all.filter((b) => b.venue === 'riverside')),
      bassacCents: total(all.filter((b) => b.venue === 'bassac')),
      toPayCents: total(mine.filter((b) => !b.paid_at)),
      acts: mine.length,
      postsWaiting: bookings.reduce((s, b) => s + b.posts.filter((p) => p.status === 'waiting').length, 0),
      postersMissing: bookings.filter((b) => !b.poster).length,
    },
  };
}

/** An end before the start only makes sense after midnight (before 06:00), e.g. 23:40–02:40. */
function checkEnd(start: string, end: string): void {
  if (mins(end) <= mins(start) && mins(end) >= NIGHT_STARTS) bad(`It ends (${end}) before it starts (${start}). Check the end time.`, 'end_before_start');
}

/* ── bookings ── */
function bookingOrFail(d: Db, id: unknown): BookingRow {
  const b = d.prepare('SELECT * FROM event_bookings WHERE id = ?').get(String(id ?? '')) as BookingRow | undefined;
  if (!b) throw new ActsError(404, 'not_found', 'That booking is gone.');
  return b;
}
function warningsFor(d: Db, id: string): string[] {
  const b = bookingOrFail(d, id);
  const others = (d.prepare('SELECT * FROM event_bookings WHERE show_date = ?').all(b.show_date) as BookingRow[]).map(slotOf);
  const name = (d.prepare('SELECT name FROM event_talent WHERE id = ?').get(b.talent_id) as { name: string } | undefined)?.name ?? 'This act';
  return slotWarnings(slotOf(b), others, name);
}

/** Drop an act on a day (new booking), or save the booking's details. Answers with its warnings. */
export function saveBooking(b: Record<string, unknown>, actor: string): { id: string; warnings: string[] } {
  const d = actsDb();
  const t = now();
  if (b.id) {
    const cur = bookingOrFail(d, b.id);
    const start = 'start' in b ? time(b.start, 'Start') : cur.starts_at;
    const end = 'end' in b ? time(b.end, 'End') : cur.ends_at;
    if (end && !start) bad('Put the start time first.');
    if (start && end) checkEnd(start, end);
    const price = 'priceCents' in b ? cents(b.priceCents, 'Price') : cur.price_cents;
    const note = 'note' in b ? text(b.note, 300, 'Note') : cur.note;
    const day = 'date' in b ? date(b.date) : cur.show_date;
    const v = 'venue' in b ? venue(b.venue) : cur.venue;
    if (cur.paid_at && v !== cur.venue) bad('This act is already paid, so it stays at its place.', 'paid');
    if (cur.paid_at && price !== cur.price_cents) bad('This act is already paid, so the price stays.', 'paid');
    d.prepare('UPDATE event_bookings SET venue = ?, show_date = ?, starts_at = ?, ends_at = ?, price_cents = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(v, day, start, end, price, note, actor, t, cur.id);
    return { id: cur.id, warnings: warningsFor(d, cur.id) };
  }
  const v = venue(b.venue);
  const talent = d.prepare('SELECT id, active FROM event_talent WHERE id = ?').get(String(b.talentId ?? '')) as { id: string; active: number } | undefined;
  if (!talent) bad('Pick an act from the list.');
  if ((talent as { active: number }).active !== 1) bad('That act is turned off. Turn it on in Talent first.', 'talent_off');
  const day = date(b.date);
  const start = time(b.start, 'Start');
  const end = time(b.end, 'End');
  if (start && end) checkEnd(start, end);
  const price = 'priceCents' in b && b.priceCents !== undefined ? cents(b.priceCents, 'Price') : lastPrice(d, (talent as { id: string }).id, v);
  const id = randomUUID();
  d.prepare(`INSERT INTO event_bookings (id, venue, talent_id, show_date, starts_at, ends_at, price_cents, note, created_by, created_at, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(id, v, (talent as { id: string }).id, day, start, end, price, actor, t, actor, t);
  return { id, warnings: warningsFor(d, id) };
}

export function removeBooking(b: Record<string, unknown>): void {
  const d = actsDb();
  const cur = bookingOrFail(d, b.id);
  if (cur.paid_at) bad('This act is already paid, so the booking stays. Ask the owner.', 'paid');
  const files = d.prepare('SELECT file_path FROM event_booking_files WHERE booking_id = ?').all(cur.id) as { file_path: string }[];
  withTxn(() => {
    d.prepare('DELETE FROM event_posts WHERE booking_id = ?').run(cur.id);
    d.prepare('DELETE FROM event_booking_files WHERE booking_id = ?').run(cur.id);
    d.prepare('DELETE FROM event_bookings WHERE id = ?').run(cur.id);
  });
  for (const f of files) { try { fs.unlinkSync(f.file_path); } catch { /* already gone */ } }
}

/** A new act for the bar on top: just a name and (optional) usual price. */
export function addAct(b: Record<string, unknown>): { id: string } {
  const d = actsDb();
  const name = text(b.name, 60, 'Name', true) as string;
  if (d.prepare('SELECT 1 FROM event_talent WHERE lower(name) = lower(?)').get(name)) bad('There is already an act with that name.', 'duplicate');
  const fee = cents(b.usualFeeCents, 'Usual price');
  const id = randomUUID();
  const t = now();
  d.prepare(`INSERT INTO event_talent (id, name, kind, colour, usual_fee_cents, active, created_at, updated_at) VALUES (?, ?, '', 'pink', ?, 1, ?, ?)`).run(id, name, fee, t, t);
  return { id };
}

/* ── files: poster and invoice ── */
export function filesDir(): string {
  return path.join(app.getPath('userData'), 'uploads', 'events');
}
/** One poster and one invoice per booking: a new one replaces the old. Invoices may be a PDF. */
export function saveFile(b: Record<string, unknown>, actor: string): { id: string } {
  const d = actsDb();
  const cur = bookingOrFail(d, b.bookingId);
  const kind = b.kind === 'poster' || b.kind === 'invoice' ? b.kind : bad('Poster or invoice?');
  if (kind === 'invoice' && cur.paid_at) bad('This act is already paid, so its invoice stays (it is with the payment).', 'paid');
  const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(typeof b.data === 'string' ? b.data : '');
  if (!m) bad('That file could not be read. Try again.');
  const mime = (m as RegExpExecArray)[1].toLowerCase();
  const ext = FILE_MIME.get(mime);
  if (!ext || (kind === 'poster' && mime === 'application/pdf')) bad(kind === 'poster' ? 'The poster has to be a photo (JPEG, PNG or WebP).' : 'The invoice has to be a photo or a PDF.');
  const bytes = Buffer.from((m as RegExpExecArray)[2], 'base64');
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) bad('The file is empty or larger than 12 MB.');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const dir = path.join(filesDir(), cur.show_date.slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const filePath = path.join(dir, `${kind}-${id}.${ext}`);
  fs.writeFileSync(filePath, bytes, { flag: 'wx' });
  const old = d.prepare('SELECT id, file_path FROM event_booking_files WHERE booking_id = ? AND kind = ?').all(cur.id, kind) as { id: string; file_path: string }[];
  withTxn(() => {
    d.prepare('DELETE FROM event_booking_files WHERE booking_id = ? AND kind = ?').run(cur.id, kind);
    d.prepare('INSERT INTO event_booking_files (id, booking_id, kind, file_path, mime, bytes, sha256, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, cur.id, kind, filePath, mime, bytes.length, sha256, actor, now());
  });
  for (const f of old) { try { fs.unlinkSync(f.file_path); } catch { /* already gone */ } }
  return { id };
}
export function fileFor(id: unknown): { path: string; mime: string } {
  const f = actsDb().prepare('SELECT file_path, mime FROM event_booking_files WHERE id = ?').get(String(id ?? '')) as { file_path: string; mime: string } | undefined;
  if (!f || !fs.existsSync(f.file_path)) throw new ActsError(404, 'not_found', 'That file is gone.');
  return { path: f.file_path, mime: f.mime };
}

/* ── posts ── */
export function addPost(b: Record<string, unknown>, actor: string): { id: string } {
  const d = actsDb();
  const cur = bookingOrFail(d, b.bookingId);
  const when = (POST_WHEN as readonly string[]).includes(String(b.when)) ? (b.when as PostWhen) : bad('Pick when the post goes out.');
  const at = when.endsWith('h') ? null : (time(b.at, 'Post time') ?? bad('Pick the time of day for this post.'));
  const raw = Array.isArray(b.channels) ? b.channels.map(String) : [];
  const channels = raw.includes('all') ? [...CHANNELS] : CHANNELS.filter((c) => raw.includes(c));
  if (channels.length === 0) bad('Tick at least one: Facebook, Instagram, TikTok or Telegram.');
  const body = text(b.body, 2000, 'Post text');
  if ((d.prepare('SELECT COUNT(*) AS n FROM event_posts WHERE booking_id = ?').get(cur.id) as { n: number }).n >= 10) bad('At most 10 posts for one act.');
  const id = randomUUID();
  d.prepare(`INSERT INTO event_posts (id, booking_id, post_when, at_time, channels, body, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`)
    .run(id, cur.id, when, at, channels.join(','), body, actor, now());
  return { id };
}
export function removePost(b: Record<string, unknown>): void {
  const r = actsDb().prepare('DELETE FROM event_posts WHERE id = ?').run(String(b.id ?? ''));
  if (r.changes === 0) throw new ActsError(404, 'not_found', 'That post is gone.');
}
/** Posted by hand (before Postiz is connected), or undo. */
export function markPost(b: Record<string, unknown>, actorName: string): void {
  const done = b.done !== false;
  const r = actsDb().prepare('UPDATE event_posts SET status = ?, done_by_name = ?, done_at = ? WHERE id = ?')
    .run(done ? 'done' : 'waiting', done ? actorName : null, done ? now() : null, String(b.id ?? ''));
  if (r.changes === 0) throw new ActsError(404, 'not_found', 'That post is gone.');
}

/* ── Talent pay ── */
export const PAY_HOW = ['drawer', 'bank', 'other'] as const;
export type PayHow = typeof PAY_HOW[number];
const PAY_HOW_NAME: Record<PayHow, string> = { drawer: 'Riverside drawer', bank: 'Bank', other: 'Other' };
interface PayRow extends BookingRow { act: string | null; drawer_movement_id: number | null; pay_due: string | null }

/** Riverside's acts to pay (all dates, oldest first) and the last ones paid. Bassac Lane is not paid here. */
export function payList() {
  const d = actsDb();
  const v: Venue = 'riverside';
  const tz = tenantTimezone();
  const today = localDateInTimezone(new Date(), tz);
  // The night we are in now (06:00 to 06:00) and its minute, so an act counts as played once it has started.
  const night = localDateInTimezone(new Date(Date.now() - NIGHT_STARTS * 60_000), tz);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
  const nowM = mins(hm) < NIGHT_STARTS ? mins(hm) + 1440 : mins(hm);
  const started = (date: string, start: string | null) => date < night || (date === night && !!start && nightSpan(start, null)[0] <= nowM);
  const files = d.prepare("SELECT id, booking_id, mime FROM event_booking_files WHERE kind = 'invoice'").all() as { id: string; booking_id: string; mime: string }[];
  const inv = new Map(files.map((f) => [f.booking_id, { id: f.id, mime: f.mime }]));
  const out = (b: PayRow) => ({
    id: b.id, act: b.act ?? 'Act', date: b.show_date, start: b.starts_at, end: b.ends_at, priceCents: b.price_cents, invoice: inv.get(b.id) ?? null,
    paid: b.paid_at ? { at: b.paid_at, by: b.paid_by_name, how: b.paid_how, howName: PAY_HOW_NAME[b.paid_how as PayHow] ?? b.paid_how, note: b.paid_note, fromDrawer: b.drawer_movement_id != null } : null,
    done: started(b.show_date, b.starts_at),
    payBy: b.pay_due,
  });
  const toPay = (d.prepare(`SELECT b.*, t.name AS act FROM event_bookings b LEFT JOIN event_talent t ON t.id = b.talent_id
    WHERE b.venue = ? AND b.paid_at IS NULL ORDER BY COALESCE(b.pay_due, b.show_date), b.show_date, b.starts_at`).all(v) as PayRow[]).map(out);
  const paid = (d.prepare(`SELECT b.*, t.name AS act FROM event_bookings b LEFT JOIN event_talent t ON t.id = b.talent_id
    WHERE b.venue = ? AND b.paid_at IS NOT NULL ORDER BY b.paid_at DESC LIMIT 60`).all(v) as PayRow[]).map(out);
  const sum = (x: { priceCents: number | null }[]) => x.reduce((s, b) => s + (b.priceCents ?? 0), 0);
  const played = toPay.filter((b) => b.done);
  return {
    today,
    hows: PAY_HOW.map((h) => ({ id: h, name: PAY_HOW_NAME[h] })),
    toPay, paid,
    totals: { playedNotPaidCents: sum(played), playedNotPaid: played.length, comingCents: sum(toPay.filter((b) => !b.done)), noInvoice: toPay.filter((b) => !b.invoice).length },
  };
}

const wrongPins = new Map<string, { n: number; until: number }>();
/** The cashier who hands over the cash: a PIN of anyone allowed to take cash out of the drawer. */
function cashierByPin(d: Db, pin: unknown, payerId: string): { id: string; name: string } {
  const lock = wrongPins.get(payerId);
  if (lock && lock.until > Date.now() && lock.n >= 5) throw new ActsError(429, 'too_many_pins', 'Too many wrong PINs. Wait 10 minutes.');
  const p = String(pin ?? '');
  if (!/^\d{4,8}$/.test(p)) bad('The cashier types their PIN.', 'no_pin');
  const people = d.prepare('SELECT id, name, pin_hash FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL').all() as { id: string; name: string; pin_hash: string }[];
  const hit = people.find((u) => { try { return bcrypt.compareSync(p, u.pin_hash); } catch { return false; } });
  if (!hit || !hasPermission(hit.id, 'cash.movements.manage')) {
    const cur = lock && lock.until > Date.now() ? lock : { n: 0, until: Date.now() + 10 * 60_000 };
    wrongPins.set(payerId, { n: cur.n + 1, until: cur.until });
    throw new ActsError(400, 'wrong_pin', hit ? 'That person cannot take cash from the drawer. The cashier types their PIN.' : 'Wrong PIN. The cashier types their PIN.');
  }
  wrongPins.delete(payerId);
  return { id: hit.id, name: hit.name };
}

/** The invoice as a receipt photo on the shift (closing shows it with the pay-out). Photos only, not PDF. */
function invoiceAsReceipt(d: Db, bookingId: string, sessionId: number, userId: string): number | null {
  const f = d.prepare("SELECT file_path, mime, bytes, sha256 FROM event_booking_files WHERE booking_id = ? AND kind = 'invoice'").get(bookingId) as { file_path: string; mime: string; bytes: number; sha256: string } | undefined;
  if (!f || !f.mime.startsWith('image/')) return null;
  return Number(d.prepare(`INSERT INTO media_uploads (kind, idempotency_key, file_path, mime, bytes, sha256, session_id, uploaded_by, created_at)
    VALUES ('purchase_receipt', NULL, ?, ?, ?, ?, ?, ?, ?)`).run(f.file_path, f.mime, f.bytes, f.sha256, sessionId, userId, now()).lastInsertRowid);
}

/** Mark an act paid. Needs its invoice. From the drawer: an open shift and the cashier's PIN; a pay-out on the shift. */
export function markPaid(b: Record<string, unknown>, actor: { id: string; name: string }): { warnings: string[] } {
  const d = actsDb();
  const cur = bookingOrFail(d, b.id) as PayRow;
  if (cur.paid_at) throw new ActsError(409, 'already_paid', 'This act is already paid.');
  if (cur.venue !== 'riverside') bad('Bassac Lane acts are not paid here (only planned in Events).', 'not_here');
  const how = (PAY_HOW as readonly string[]).includes(String(b.how)) ? (b.how as PayHow) : bad('Choose how it was paid.');
  if (!cur.price_cents) bad('Put the price first (in Events → Calendar).', 'no_price');
  if (!d.prepare("SELECT 1 FROM event_booking_files WHERE booking_id = ? AND kind = 'invoice'").get(cur.id)) bad('The performer must give an invoice first. Take a photo of it or upload it.', 'no_invoice');
  const note = text(b.note, 120, 'Note');
  if (!actor.id) throw new ActsError(401, 'no_user', 'Sign in again.');
  const act = (d.prepare('SELECT name FROM event_talent WHERE id = ?').get(cur.talent_id) as { name: string } | undefined)?.name ?? 'Act';
  const session = how === 'drawer' ? getOpenSession(d) : undefined;
  if (how === 'drawer' && !session) throw new ActsError(409, 'no_shift', 'No shift is open, so nothing can come from the drawer. Choose Bank or Other.');
  const cashier = how === 'drawer' ? cashierByPin(d, b.cashierPin, actor.id) : null;
  withTxn(() => {
    let movementId: number | null = null;
    if (how === 'drawer' && session && cashier) {
      const mediaId = invoiceAsReceipt(d, cur.id, session.id, cashier.id);
      movementId = recordTillPayOut(d, { sessionId: session.id, usdCents: cur.price_cents as number, khrRiel: 0, reason: `Talent · ${act} · ${cur.show_date}`.slice(0, 120), mediaId, userId: cashier.id });
    }
    const paidNote = [cashier ? `cash given by ${cashier.name}` : null, note].filter(Boolean).join(' · ') || null;
    const r = d.prepare('UPDATE event_bookings SET paid_at = ?, paid_by = ?, paid_by_name = ?, paid_how = ?, paid_note = ?, drawer_movement_id = ?, updated_by = ?, updated_at = ? WHERE id = ? AND paid_at IS NULL')
      .run(now(), actor.id, actor.name, how, paidNote, movementId, actor.id, now(), cur.id);
    if (r.changes === 0) throw new ActsError(409, 'already_paid', 'This act is already paid.');
  });
  return { warnings: [] };
}

/** Pay later: it stays owed (Payables, Payroll and Events show it) with the date it should be paid by. */
export function payLater(b: Record<string, unknown>, actor: { id: string; name: string }): void {
  const d = actsDb();
  const cur = bookingOrFail(d, b.id);
  if (cur.venue !== 'riverside') bad('Bassac Lane acts are not paid here.', 'not_here');
  if (cur.paid_at) throw new ActsError(409, 'already_paid', 'This act is already paid.');
  const due = b.payBy == null || b.payBy === '' ? null : date(b.payBy);
  const note = text(b.note, 120, 'Note');
  d.prepare('UPDATE event_bookings SET pay_due = ?, paid_note = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(due, note, actor.id, now(), cur.id);
}

/** The invoice from the person paying (Payroll → Talent and events), before paying. */
export function payInvoice(b: Record<string, unknown>, actor: { id: string }): { id: string } {
  const d = actsDb();
  const cur = bookingOrFail(d, b.id);
  if (cur.venue !== 'riverside') bad('Bassac Lane acts are not paid here.', 'not_here');
  if (cur.paid_at) throw new ActsError(409, 'already_paid', 'This act is already paid.');
  return saveFile({ bookingId: cur.id, kind: 'invoice', data: b.data }, actor.id);
}

/** A mistake can be undone, except from the drawer: that cash really left, and it is on the shift report. */
export function undoPaid(b: Record<string, unknown>, actor: { id: string; name: string }): void {
  const d = actsDb();
  const cur = bookingOrFail(d, b.id) as PayRow;
  if (!cur.paid_at) bad('This act is not paid.');
  if (cur.drawer_movement_id != null) throw new ActsError(409, 'from_drawer', 'This was paid from the drawer and is on the shift report, so it stays.');
  d.prepare('UPDATE event_bookings SET paid_at = NULL, paid_by = NULL, paid_by_name = NULL, paid_how = NULL, paid_note = NULL, updated_by = ?, updated_at = ? WHERE id = ?').run(actor.id, now(), cur.id);
}
/** The invoice of a booking, for the person paying. */
export function invoiceFile(id: unknown): { path: string; mime: string } {
  const f = actsDb().prepare("SELECT file_path, mime FROM event_booking_files WHERE id = ? AND kind = 'invoice'").get(String(id ?? '')) as { file_path: string; mime: string } | undefined;
  if (!f || !fs.existsSync(f.file_path)) throw new ActsError(404, 'not_found', 'That invoice is gone.');
  return { path: f.file_path, mime: f.mime };
}

/** Riverside acts for Payables → Who we pay: still owed (any earlier night up to this month) and paid in this month. */
export function actsForPayables(monthStart: string, monthEnd: string): { id: string; act: string; date: string; priceCents: number; payBy: string | null; paidAt: string | null }[] {
  const d = actsDb();
  return (d.prepare(`SELECT b.id, COALESCE(t.name, 'Act') AS act, b.show_date AS date, COALESCE(b.price_cents, 0) AS priceCents, b.pay_due AS payBy, b.paid_at AS paidAt
    FROM event_bookings b LEFT JOIN event_talent t ON t.id = b.talent_id
    WHERE b.venue = 'riverside' AND ((b.paid_at IS NULL AND b.show_date < ?) OR (b.paid_at >= ? AND b.paid_at < ?))
    ORDER BY b.show_date`).all(monthEnd, monthStart, monthEnd)) as { id: string; act: string; date: string; priceCents: number; payBy: string | null; paidAt: string | null }[];
}
