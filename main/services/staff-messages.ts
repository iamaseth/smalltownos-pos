import { randomUUID } from 'crypto';
import { getDatabase, withTxn } from '../db';
import { hiddenIds } from './staff-access';

/**
 * BackStreet Riverside: messages from the owner to chosen staff (Office → Messages).
 * The message opens on the till as soon as that person types their PIN; they tap "Got it" and the
 * owner sees who has read it. A message can also show once a day until a date (a standing reminder).
 * Own tables, made on first use (nothing else in the database changes).
 */
type Db = ReturnType<typeof getDatabase>;
const MAX_TEXT = 500;
const MAX_PEOPLE = 60;

export class StaffMessageError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const ready = new WeakSet<object>();
function table(db: Db): Db {
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff_messages (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        created_by TEXT,
        created_by_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        daily_until TEXT,
        cancelled_at TEXT
      );
      CREATE TABLE IF NOT EXISTS staff_message_people (
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL DEFAULT '',
        read_at TEXT,
        last_shown_day TEXT,
        PRIMARY KEY (message_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_staff_message_people_user ON staff_message_people(user_id);
    `);
    ready.add(db);
  }
  return db;
}

const now = () => new Date().toISOString();
/** Today in Cambodia (UTC+7, no summer time). */
export function cambodiaDay(at = Date.now()): string {
  return new Date(at + 7 * 3600_000).toISOString().slice(0, 10);
}

interface PersonRow { id: string; name: string; role: string }
/** Staff who can get a message: active, a till PIN, not a shop device, not the owner, not a login
 *  hidden in Staff access as shared (e.g. a "void approval code" login). */
export function recipients(): PersonRow[] {
  const hidden = hiddenIds();
  return (getDatabase().prepare(`SELECT id, name, role FROM users
    WHERE is_active = 1 AND role != 'owner' AND pin_hash IS NOT NULL AND pin_hash != ''
      AND COALESCE(email, '') NOT LIKE '%@device.local'
    ORDER BY name COLLATE NOCASE`).all() as PersonRow[]).filter((p) => !hidden.has(p.id));
}

export interface MessageView {
  id: string; text: string; createdAt: string; createdBy: string; dailyUntil: string | null; cancelledAt: string | null;
  people: { id: string; name: string; readAt: string | null; lastShownDay: string | null }[];
}

export function listMessages(limit = 50): MessageView[] {
  const db = table(getDatabase());
  const rows = db.prepare('SELECT * FROM staff_messages ORDER BY created_at DESC LIMIT ?').all(limit) as {
    id: string; text: string; created_at: string; created_by_name: string; daily_until: string | null; cancelled_at: string | null;
  }[];
  const people = db.prepare('SELECT user_id, user_name, read_at, last_shown_day FROM staff_message_people WHERE message_id = ? ORDER BY user_name COLLATE NOCASE');
  return rows.map((r) => ({
    id: r.id, text: r.text, createdAt: r.created_at, createdBy: r.created_by_name, dailyUntil: r.daily_until, cancelledAt: r.cancelled_at,
    people: (people.all(r.id) as { user_id: string; user_name: string; read_at: string | null; last_shown_day: string | null }[])
      .map((p) => ({ id: p.user_id, name: p.user_name, readAt: p.read_at, lastShownDay: p.last_shown_day })),
  }));
}

export function createMessage(input: { text?: unknown; userIds?: unknown; dailyUntil?: unknown }, actor: { id: string; name: string }): MessageView {
  const text = String(input.text ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new StaffMessageError(400, 'Write the message.');
  if (text.length > MAX_TEXT) throw new StaffMessageError(400, `Keep it under ${MAX_TEXT} letters.`);
  const ids = Array.isArray(input.userIds) ? [...new Set(input.userIds.filter((x): x is string => typeof x === 'string'))] : [];
  if (ids.length === 0) throw new StaffMessageError(400, 'Choose who gets it.');
  if (ids.length > MAX_PEOPLE) throw new StaffMessageError(400, 'Too many people.');
  let dailyUntil: string | null = null;
  if (input.dailyUntil != null && input.dailyUntil !== '') {
    const d = String(input.dailyUntil);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new StaffMessageError(400, 'Pick a date.');
    if (d < cambodiaDay()) throw new StaffMessageError(400, 'That date is already past.');
    dailyUntil = d;
  }
  const allowed = new Map(recipients().map((p) => [p.id, p]));
  const people = ids.map((id) => allowed.get(id));
  if (people.some((p) => !p)) throw new StaffMessageError(400, 'Someone on the list cannot get messages (no till PIN or not active).');
  const db = table(getDatabase());
  const id = randomUUID();
  withTxn(() => {
    db.prepare('INSERT INTO staff_messages (id, text, created_by, created_by_name, created_at, daily_until) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, text, actor.id, actor.name, now(), dailyUntil);
    const add = db.prepare('INSERT INTO staff_message_people (message_id, user_id, user_name) VALUES (?, ?, ?)');
    for (const p of people as PersonRow[]) add.run(id, p.id, p.name);
  });
  return listMessages(200).find((m) => m.id === id)!;
}

export function cancelMessage(id: unknown): void {
  const db = table(getDatabase());
  const changed = db.prepare('UPDATE staff_messages SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL').run(now(), String(id ?? '')).changes;
  if (changed !== 1) throw new StaffMessageError(404, 'Message not found.');
}

export interface MyMessage { id: string; text: string; from: string; createdAt: string; daily: boolean }
/** What this person should see now: unread ones, and daily reminders not yet shown today. */
export function myMessages(userId: string, day = cambodiaDay()): MyMessage[] {
  const db = table(getDatabase());
  const rows = db.prepare(`SELECT m.id, m.text, m.created_by_name, m.created_at, m.daily_until
    FROM staff_messages m JOIN staff_message_people p ON p.message_id = m.id
    WHERE p.user_id = ? AND m.cancelled_at IS NULL
      AND ((m.daily_until IS NULL AND p.read_at IS NULL)
        OR (m.daily_until IS NOT NULL AND m.daily_until >= ? AND COALESCE(p.last_shown_day, '') != ?))
    ORDER BY m.created_at`).all(userId, day, day) as { id: string; text: string; created_by_name: string; created_at: string; daily_until: string | null }[];
  return rows.map((r) => ({ id: r.id, text: r.text, from: r.created_by_name || 'Owner', createdAt: r.created_at, daily: r.daily_until != null }));
}

/** "Got it": first read time is kept; a daily reminder is done for today. */
export function markRead(userId: string, messageId: unknown, day = cambodiaDay()): void {
  const db = table(getDatabase());
  const changed = db.prepare(`UPDATE staff_message_people SET read_at = COALESCE(read_at, ?), last_shown_day = ?
    WHERE message_id = ? AND user_id = ?`).run(now(), day, String(messageId ?? ''), userId).changes;
  if (changed !== 1) throw new StaffMessageError(404, 'Message not found.');
}
