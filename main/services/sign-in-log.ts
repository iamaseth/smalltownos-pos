/**
 * BackStreet Riverside sign-in log (Office → Staff access → Sign-ins, owner only).
 *
 * Saved: every email-and-password sign-in on the till (right or wrong), and every PIN on a staff phone app
 * (Deposit, Payables, Purchasing). Never the password or the PIN. Shown with the register's own PIN record
 * (register_access_events): wrong PINs, and any unlock or lock from an address that is not the usual one.
 *
 * "Usual" = the restaurant's internet: an address whose first two parts (like 152.233.x.x) had register
 * unlocks on 3 or more different days. Anything else is flagged, e.g. a VPN or a phone on another network.
 */
import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { getDatabase, now } from '../db';

type Db = ReturnType<typeof getDatabase>;
export type SignInKind = 'email' | 'deposit' | 'payables' | 'purchasing';

const KIND_LABEL: Record<string, string> = {
  email: 'Email and password',
  deposit: 'Deposit phone · PIN',
  payables: 'Payables phone · PIN',
  purchasing: 'Purchasing phone · PIN',
  register: 'Register · PIN',
};
const REASON_LABEL: Record<string, string> = {
  wrong_password: 'Wrong password',
  unknown_email: 'No one with this email',
  inactive: 'Account turned off',
  pin_only: 'This person signs in with a PIN only',
  blocked: 'Too many tries: blocked',
  wrong_pin: 'Wrong PIN',
  phone_removed: 'Too many wrong PINs: phone removed',
  pin_failed: 'Wrong PIN',
  not_allowed: 'Not allowed for this person',
  unknown_phone: 'Phone not connected (old or removed)',
};

function ipOf(req: Request): string | null {
  return req.ip || req.socket?.remoteAddress || null;
}

/** Never blocks a sign-in: a failure to write is only logged on the server. */
export function recordSignIn(req: Request, e: { kind: SignInKind; ok: boolean; userId?: string | null; emailTried?: string | null; reason?: string | null }): void {
  try {
    getDatabase().prepare(`
      INSERT INTO sign_in_events (kind, email_tried, user_id, ok, reason, source_ip, user_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(e.kind, e.emailTried ? String(e.emailTried).slice(0, 120) : null, e.userId ?? null, e.ok ? 1 : 0, e.reason ?? null,
      ipOf(req), String(req.get('user-agent') || '').slice(0, 300), now());
  } catch (error) {
    console.error('[SignInLog] Could not record a sign-in', error);
  }
}

/** "Chrome on Mac", "Safari on iPhone"… from the browser's user agent. */
export function deviceText(ua: string | null | undefined): string {
  const u = String(ua || '');
  if (!u) return '';
  const os = /iPad/.test(u) ? 'iPad' : /iPhone/.test(u) ? 'iPhone' : /Android/.test(u) ? 'Android' : /Mac OS X|Macintosh/.test(u) ? 'Mac'
    : /Windows/.test(u) ? 'Windows' : /CrOS/.test(u) ? 'Chromebook' : /Linux/.test(u) ? 'Linux' : 'unknown';
  const br = /Edg\//.test(u) ? 'Edge' : /OPR\/|Opera/.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung Internet' : /Firefox\//.test(u) ? 'Firefox'
    : /Chrome\/|CriOS/.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : /curl|python|node|axios|Go-http/i.test(u) ? 'a script' : 'a browser';
  return `${br} on ${os}`;
}

const prefix = (ip: string | null) => {
  const v = String(ip || '').replace(/^::ffff:/, '');
  if (v.includes(':')) return v.split(':').slice(0, 3).join(':');
  return v.split('.').slice(0, 2).join('.');
};
const isInternal = (ip: string | null) => {
  const v = String(ip || '').replace(/^::ffff:/, '');
  return !v || v.startsWith('127.') || v === '::1' || v.startsWith('10.') || v.startsWith('192.168.') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(v);
};

/** The restaurant's usual internet: address starts seen at the register on 3 or more days. */
export function usualPrefixes(db: Db = getDatabase()): Set<string> {
  const rows = db.prepare(`
    SELECT source_ip AS ip, substr(created_at, 1, 10) AS day FROM register_access_events
    WHERE event_type = 'unlock' AND source_ip IS NOT NULL AND created_at >= datetime('now', '-90 days')
  `).all() as Array<{ ip: string; day: string }>;
  const days = new Map<string, Set<string>>();
  for (const r of rows) {
    const p = prefix(r.ip);
    if (!days.has(p)) days.set(p, new Set());
    days.get(p)!.add(r.day);
  }
  return new Set([...days].filter(([, d]) => d.size >= 3).map(([p]) => p));
}

export interface SignInRow {
  at: string; kind: string; what: string; who: string | null; email_tried: string | null; ok: boolean; result: string;
  address: string | null; usual: boolean; device: string;
}

export function listSignIns(db: Db = getDatabase(), days = 30) {
  const d = Math.max(1, Math.min(365, Math.floor(Number(days) || 30)));
  const usual = usualPrefixes(db);
  const isUsual = (ip: string | null) => isInternal(ip) || usual.has(prefix(ip));
  const since = `-${d} days`;
  const own = db.prepare(`
    SELECT e.created_at AS at, e.kind, e.email_tried, e.ok, e.reason, e.source_ip, e.user_agent, u.name AS who
    FROM sign_in_events e LEFT JOIN users u ON u.id = e.user_id
    WHERE e.created_at >= datetime('now', ?) ORDER BY e.created_at DESC, e.id DESC LIMIT 2000
  `).all(since) as Array<{ at: string; kind: string; email_tried: string | null; ok: number; reason: string | null; source_ip: string | null; user_agent: string | null; who: string | null }>;
  const reg = db.prepare(`
    SELECT e.created_at AS at, e.event_type, e.source_ip, e.user_agent, o.name AS who, a.name AS login
    FROM register_access_events e LEFT JOIN users o ON o.id = e.operator_user_id LEFT JOIN users a ON a.id = e.actor_user_id
    WHERE e.created_at >= datetime('now', ?) AND e.event_type IN ('unlock', 'lock', 'pin_failed')
    ORDER BY e.created_at DESC, e.id DESC LIMIT 5000
  `).all(since) as Array<{ at: string; event_type: string; source_ip: string | null; user_agent: string | null; who: string | null; login: string | null }>;
  const rows: SignInRow[] = [
    ...own.map((r) => ({
      at: r.at, kind: r.kind, what: KIND_LABEL[r.kind] ?? r.kind, who: r.who, email_tried: r.ok ? null : r.email_tried, ok: r.ok === 1,
      result: r.ok ? 'Signed in' : (REASON_LABEL[r.reason ?? ''] ?? 'Refused'), address: r.source_ip, usual: isUsual(r.source_ip), device: deviceText(r.user_agent),
    })),
    // The register: wrong PINs always; unlocks and locks only when they come from somewhere unusual.
    ...reg.filter((r) => r.event_type === 'pin_failed' || !isUsual(r.source_ip)).map((r) => ({
      at: r.at, kind: 'register', what: `${KIND_LABEL.register}${r.login && r.event_type === 'unlock' ? ` (login ${r.login})` : ''}`, who: r.event_type === 'pin_failed' ? null : r.who, email_tried: null,
      ok: r.event_type !== 'pin_failed', result: r.event_type === 'pin_failed' ? REASON_LABEL.pin_failed : r.event_type === 'unlock' ? 'Unlocked' : 'Locked',
      address: r.source_ip, usual: isUsual(r.source_ip), device: deviceText(r.user_agent),
    })),
  ].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  return {
    days: d,
    rows,
    totals: {
      signIns: own.filter((r) => r.ok === 1).length,
      failed: rows.filter((r) => !r.ok).length,
      unusual: rows.filter((r) => !r.usual).length,
    },
  };
}

/** The person a phone's new PIN session belongs to (read only, the token was just made here). */
export function tokenUser(token: unknown): string | null {
  try { return ((jwt.decode(String(token)) as { userId?: string } | null)?.userId) ?? null; } catch { return null; }
}

/** A refused phone PIN: wrong PIN, phone removed after too many, or a person without that app. Typos in the PIN format are not saved. */
export function recordPhoneFailure(req: Request, kind: SignInKind, error: unknown): void {
  const code = String((error as { code?: string } | null)?.code ?? '');
  const reason = /removed/.test(code) ? 'phone_removed' : /wrong_pin/.test(code) ? 'wrong_pin' : /not_allowed/.test(code) ? 'not_allowed' : /unknown|not_found|no_phone/.test(code) ? 'unknown_phone' : null;
  if (reason) recordSignIn(req, { kind, ok: false, reason });
}
