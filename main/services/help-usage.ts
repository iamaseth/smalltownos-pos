/**
 * BackStreet Riverside — what the Help tab is used for, so the owner sees where staff get stuck
 * and can fix the till itself, not only the help.
 *
 * Saved for each use: when, who (the person logged in), which screen, and what happened: the tab
 * opened, a topic read, a manager-only topic tapped ("ask a manager"), Take me there, search words,
 * and a search that found nothing. Only help use is saved, never what staff type anywhere else.
 * Search words are cut to 80 characters and long numbers (a phone, a card) are replaced with #.
 * Office → Help: where staff get stuck, searches with no answer (mark each as handled), topics read
 * most, screens and people. Kept 180 days.
 */
import { getDatabase } from '../db';

type Db = ReturnType<typeof getDatabase>;

export const HELP_KINDS = ['open', 'topic', 'ask_manager', 'take_me', 'search', 'no_result'] as const;
export type HelpKind = typeof HELP_KINDS[number];
const KEEP_DAYS = 180;

export class HelpUsageError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const ready = new WeakSet<object>();
function table(db: Db): Db {
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS help_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        user_id TEXT,
        user_name TEXT NOT NULL DEFAULT '',
        screen TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        topic INTEGER,
        query TEXT,
        handled_at TEXT,
        handled_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_help_events_at ON help_events(at);
      CREATE INDEX IF NOT EXISTS idx_help_events_kind ON help_events(kind, at);
    `);
    ready.add(db);
  }
  return db;
}

/** Search words as they are kept: one line, no long numbers, at most 80 characters. */
export function cleanQuery(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\d[\d\s-]{5,}\d/g, '#')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 80);
}

/** The screen as a short path: /pos, /cash, /office. Anything else is "". */
export function cleanScreen(raw: unknown): string {
  const first = String(raw ?? '').split('?')[0].split('/').filter(Boolean)[0] ?? '';
  return /^[a-z0-9-]{1,30}$/.test(first) ? `/${first}` : '';
}

let inserts = 0;
export function recordHelp(input: { kind?: unknown; screen?: unknown; topic?: unknown; query?: unknown }, who: { id: string | null; name: string }, db: Db = getDatabase()): { ok: true } {
  table(db);
  const kind = String(input.kind ?? '') as HelpKind;
  if (!HELP_KINDS.includes(kind)) throw new HelpUsageError(400, 'Unknown help event.');
  const topicNum = Number(input.topic);
  const topic = Number.isInteger(topicNum) && topicNum > 0 && topicNum < 1000 ? topicNum : null;
  if ((kind === 'topic' || kind === 'ask_manager' || kind === 'take_me') && topic === null) throw new HelpUsageError(400, 'Which topic?');
  const query = kind === 'search' || kind === 'no_result' ? cleanQuery(input.query) : '';
  if ((kind === 'search' || kind === 'no_result') && query.length < 2) throw new HelpUsageError(400, 'Search words are missing.');
  db.prepare(`INSERT INTO help_events (at, user_id, user_name, screen, kind, topic, query) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(new Date().toISOString(), who.id, who.name.slice(0, 60), cleanScreen(input.screen), kind, topic, query || null);
  inserts += 1;
  if (inserts % 200 === 1) db.prepare(`DELETE FROM help_events WHERE at < ?`).run(new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());
  return { ok: true };
}

export interface HelpReport {
  days: number;
  totals: { opens: number; topics: number; askManager: number; takeMe: number; searches: number; noAnswer: number; people: number };
  stuck: { topic: number; reads: number; askManager: number; people: string[]; screens: string[] }[];
  noAnswer: { query: string; count: number; lastAt: string; people: string[]; screens: string[] }[];
  handled: { query: string; count: number; handledAt: string; handledBy: string }[];
  screens: { screen: string; opens: number }[];
  people: { name: string; opens: number; topics: number; noAnswer: number }[];
}

const list = (s: string | null) => (s ? [...new Set(s.split('|').filter(Boolean))] : []);

export function helpReport(daysRaw: unknown, db: Db = getDatabase()): HelpReport {
  table(db);
  const days = Math.min(180, Math.max(1, Math.round(Number(daysRaw) || 30)));
  const from = new Date(Date.now() - days * 86_400_000).toISOString();
  const count = (kind: HelpKind) => (db.prepare(`SELECT COUNT(*) AS n FROM help_events WHERE at >= ? AND kind = ?`).get(from, kind) as { n: number }).n;
  const totals = {
    opens: count('open'), topics: count('topic'), askManager: count('ask_manager'), takeMe: count('take_me'),
    searches: count('search'), noAnswer: count('no_result'),
    people: (db.prepare(`SELECT COUNT(DISTINCT user_name) AS n FROM help_events WHERE at >= ?`).get(from) as { n: number }).n,
  };
  const stuck = (db.prepare(`
    SELECT topic, SUM(kind = 'topic') AS reads, SUM(kind = 'ask_manager') AS askManager,
      GROUP_CONCAT(DISTINCT user_name) AS people, GROUP_CONCAT(DISTINCT screen) AS screens
    FROM help_events WHERE at >= ? AND kind IN ('topic', 'ask_manager') AND topic IS NOT NULL
    GROUP BY topic ORDER BY (reads + askManager) DESC, topic LIMIT 20`).all(from) as { topic: number; reads: number; askManager: number; people: string | null; screens: string | null }[])
    .map((r) => ({ topic: r.topic, reads: r.reads, askManager: r.askManager, people: list(r.people?.replace(/,/g, '|') ?? null), screens: list(r.screens?.replace(/,/g, '|') ?? null) }));
  const noAnswer = (db.prepare(`
    SELECT LOWER(query) AS query, COUNT(*) AS count, MAX(at) AS lastAt,
      GROUP_CONCAT(DISTINCT user_name) AS people, GROUP_CONCAT(DISTINCT screen) AS screens
    FROM help_events WHERE at >= ? AND kind = 'no_result' AND handled_at IS NULL
    GROUP BY LOWER(query) ORDER BY count DESC, lastAt DESC LIMIT 50`).all(from) as { query: string; count: number; lastAt: string; people: string | null; screens: string | null }[])
    .map((r) => ({ query: r.query, count: r.count, lastAt: r.lastAt, people: list(r.people?.replace(/,/g, '|') ?? null), screens: list(r.screens?.replace(/,/g, '|') ?? null) }));
  const handled = db.prepare(`
    SELECT LOWER(query) AS query, COUNT(*) AS count, MAX(handled_at) AS handledAt, MAX(handled_by) AS handledBy
    FROM help_events WHERE at >= ? AND kind = 'no_result' AND handled_at IS NOT NULL
    GROUP BY LOWER(query) ORDER BY handledAt DESC LIMIT 20`).all(from) as HelpReport['handled'];
  const screens = db.prepare(`SELECT screen, COUNT(*) AS opens FROM help_events WHERE at >= ? AND kind = 'open' GROUP BY screen ORDER BY opens DESC`).all(from) as HelpReport['screens'];
  const people = db.prepare(`
    SELECT user_name AS name, SUM(kind = 'open') AS opens, SUM(kind IN ('topic', 'ask_manager')) AS topics, SUM(kind = 'no_result') AS noAnswer
    FROM help_events WHERE at >= ? GROUP BY user_name ORDER BY opens DESC, name`).all(from) as HelpReport['people'];
  return { days, totals, stuck, noAnswer, handled, screens, people };
}

/** The owner has dealt with a search that found nothing (new topic written, or the till fixed). */
export function markHandled(queryRaw: unknown, by: string, db: Db = getDatabase()): { handled: number } {
  table(db);
  const query = cleanQuery(queryRaw).toLowerCase();
  if (query.length < 2) throw new HelpUsageError(400, 'Which search?');
  const r = db.prepare(`UPDATE help_events SET handled_at = ?, handled_by = ? WHERE kind = 'no_result' AND handled_at IS NULL AND LOWER(query) = ?`)
    .run(new Date().toISOString(), by.slice(0, 60), query);
  if (r.changes === 0) throw new HelpUsageError(404, 'That search is not on the list.');
  return { handled: r.changes };
}
