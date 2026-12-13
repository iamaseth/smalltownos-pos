/**
 * BackStreet Riverside — Office → Cashiers, shift by shift.
 *
 * shiftStats: for each shift (cash session), what happened while it was open: hours, removed items,
 * free items, bill discounts, refunds, and other people who took payments or paid cash out of the
 * same drawer. Everything is counted by time (from the shift opening to its closing), so a
 * removal made by another person during the shift shows on that shift.
 *
 * shiftDetail: one shift opened up: how the drawer adds up (float, cash sales, pay-outs, should be,
 * counted), payments by method, and each thing worth a look (removed, free, discount, refund, QR
 * with no money, payment changed), with who did it and why. Emails and phone numbers in notes are hidden.
 */
import { getDatabase } from '../db';
import { officeDay, officeDayBounds } from './office-day';
import { paymentChangesBetween } from './payment-change';
import { cleanText, reasonWord } from './promotions-report';

type Db = ReturnType<typeof getDatabase>;

export interface ShiftCount { count: number; usd: number }
export interface ShiftStats {
  hours: number | null;
  removed: ShiftCount; free: ShiftCount; discounts: ShiftCount; refunds: ShiftCount;
  /** Other people who took payments or paid cash out of this drawer. */
  others: string[];
  /** Of those, the ones who paid cash out of it (the "shared drawer" flag). */
  paidOutBy: string[];
}
export const LONG_SHIFT_HOURS = 12;

const r2 = (n: number) => Math.round(n * 100) / 100;
const NOW = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

interface SessionRow { id: number; opened_by: string | null; opened_by_name: string | null; opened_at: string; closed_at: string | null }

function sessionRow(db: Db, id: number): SessionRow | undefined {
  return db.prepare('SELECT id, opened_by, opened_by_name, opened_at, closed_at FROM cash_sessions WHERE id = ?').get(id) as SessionRow | undefined;
}

function hasTable(db: Db, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function hoursOf(s: SessionRow): number | null {
  if (!s.opened_at) return null;
  const a = Date.parse(s.opened_at.replace(' ', 'T') + 'Z');
  const b = Date.parse((s.closed_at || NOW()).replace(' ', 'T') + 'Z');
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round(((b - a) / 3600000) * 10) / 10 : null;
}

export function shiftStats(sessionId: number, db: Db = getDatabase()): ShiftStats | null {
  const s = sessionRow(db, sessionId);
  if (!s) return null;
  const from = s.opened_at; const to = s.closed_at || NOW();
  const audit = (action: string) => db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(oi.unit_price * oi.quantity), 0) AS v
    FROM order_audit_log a JOIN order_items oi ON oi.id = a.order_item_id
    WHERE a.action = ? AND a.created_at >= ? AND a.created_at < ?
  `).get(action, from, to) as { n: number; v: number };
  const rem = audit('item_cancelled'); const fre = audit('item_comped');
  const disc = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(discount_amount), 0) AS v FROM bills WHERE discount_amount > 0 AND paid_at >= ? AND paid_at < ?').get(from, to) as { n: number; v: number };
  const ref = hasTable(db, 'refunds')
    ? db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) / 100.0 AS v FROM refunds WHERE (cash_session_id = ? OR (cash_session_id IS NULL AND created_at >= ? AND created_at < ?))').get(sessionId, from, to) as { n: number; v: number }
    : { n: 0, v: 0 };
  const names = new Set<string>();
  const payers = new Set<string>();
  for (const r of db.prepare(`
    SELECT DISTINCT u.name FROM order_audit_log a JOIN users u ON u.id = a.actor_user_id
    WHERE a.action = 'payment_recorded' AND a.created_at >= ? AND a.created_at < ?
  `).all(from, to) as { name: string | null }[]) if (r.name) names.add(r.name);
  if (hasTable(db, 'cash_drawer_movements')) {
    for (const r of db.prepare(`
      SELECT DISTINCT u.name FROM cash_drawer_movements m JOIN users u ON u.id = m.created_by
      WHERE m.cash_session_id = ? AND m.voided_at IS NULL AND m.movement_type <> 'opening_float'
    `).all(sessionId) as { name: string | null }[]) if (r.name) { names.add(r.name); payers.add(r.name); }
  }
  const me = (s.opened_by_name || '').trim().toLowerCase();
  return {
    hours: hoursOf(s),
    removed: { count: rem.n, usd: r2(rem.v) }, free: { count: fre.n, usd: r2(fre.v) },
    discounts: { count: disc.n, usd: r2(disc.v) }, refunds: { count: ref.n, usd: r2(ref.v) },
    others: [...names].filter((n) => n.trim().toLowerCase() !== me).sort(),
    paidOutBy: [...payers].filter((n) => n.trim().toLowerCase() !== me).sort(),
  };
}

export interface ShiftEvent {
  time: string; kind: 'removed' | 'free' | 'discount' | 'refund' | 'qr_no_money' | 'payment_changed';
  what: string; amount: number; reason: string | null; note: string | null; by: string | null; approvedBy: string | null; table: string | null;
}
export interface ShiftDetail {
  sessionId: number; date: string; cashier: string; opened: string | null; closed: string | null; hours: number | null;
  drawer: {
    float: number; cashSales: ShiftCount;
    movements: { time: string; kind: string; reason: string | null; by: string | null; usd: number }[];
    shouldBe: number | null; counted: number | null; difference: number | null; explanation: string | null;
  };
  payments: { method: string; count: number; usd: number }[];
  others: string[];
  paidOutBy: string[];
  events: ShiftEvent[];
  flags: string[];
}

export class ShiftDetailError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

export function shiftDetail(sessionId: number, date: string, db: Db = getDatabase()): ShiftDetail {
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new ShiftDetailError('Choose a shift.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ShiftDetailError('Choose a day.');
  const s = sessionRow(db, sessionId);
  if (!s) throw new ShiftDetailError('That shift was not found.', 404);
  const day = officeDay(date, db);
  const sh = day.shifts.find((x) => x.sessionId === sessionId);
  if (!sh) throw new ShiftDetailError('That shift is not on that day.', 404);
  const { tz } = officeDayBounds(date, db);
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const clock = (utc: string) => hm.format(new Date(utc.replace(' ', 'T') + 'Z'));
  const users = new Map((db.prepare('SELECT id, name FROM users').all() as { id: string; name: string }[]).map((u) => [u.id, u.name]));
  const who = (id: unknown) => (id ? users.get(String(id)) ?? null : null);
  const from = s.opened_at; const to = s.closed_at || NOW();

  // Drawer: float, cash sales, money paid in or out, should be, counted.
  const movements: ShiftDetail['drawer']['movements'] = [];
  let float = 0;
  if (hasTable(db, 'cash_drawer_movements')) {
    for (const m of db.prepare(`SELECT movement_type, amount_cents, reason, created_by, created_at FROM cash_drawer_movements WHERE cash_session_id = ? AND voided_at IS NULL ORDER BY created_at`).all(sessionId) as { movement_type: string; amount_cents: number; reason: string | null; created_by: string | null; created_at: string }[]) {
      const usd = (Number(m.amount_cents) || 0) / 100;
      if (m.movement_type === 'opening_float') { float += usd; continue; }
      const out = /out|drop|withdraw/.test(m.movement_type);
      movements.push({ time: clock(m.created_at), kind: m.movement_type === 'pay_out' ? 'Paid out' : m.movement_type === 'safe_drop' ? 'To the safe' : m.movement_type.replace(/_/g, ' '), reason: cleanText(m.reason), by: who(m.created_by), usd: r2(out ? -usd : usd) });
    }
  }
  const cashTickets = sh.tickets.filter((t) => t.method === 'cash');
  const methods = new Map<string, { method: string; count: number; usd: number }>();
  for (const t of sh.tickets) {
    const m = methods.get(t.methodLabel) ?? { method: t.methodLabel, count: 0, usd: 0 };
    m.count += 1; m.usd += t.amount; methods.set(t.methodLabel, m);
  }
  const explanation = sh.explanation ? `${sh.explanation.reasonLabel}${sh.explanation.note ? `: ${cleanText(sh.explanation.note) ?? ''}` : ''}` : null;

  // Things worth a look while the shift was open.
  const events: ShiftEvent[] = [];
  const tableOf = (orderId: number) => {
    const r = db.prepare('SELECT t.number AS n FROM orders o LEFT JOIN tables t ON t.id = o.table_id WHERE o.id = ?').get(orderId) as { n: string | number | null } | undefined;
    return r?.n != null ? String(r.n) : null;
  };
  for (const r of db.prepare(`
    SELECT a.action, a.order_id, a.actor_user_id, a.details_json, a.created_at, oi.product_name, oi.quantity, oi.unit_price, oi.comp_reason, oi.comp_approved_by
    FROM order_audit_log a JOIN order_items oi ON oi.id = a.order_item_id
    WHERE a.action IN ('item_cancelled', 'item_comped') AND a.created_at >= ? AND a.created_at < ? ORDER BY a.created_at
  `).all(from, to) as { action: string; order_id: number; actor_user_id: string | null; details_json: string | null; created_at: string; product_name: string; quantity: number; unit_price: number; comp_reason: string | null; comp_approved_by: string | null }[]) {
    let d: Record<string, unknown> = {};
    try { d = JSON.parse(r.details_json || '{}') as Record<string, unknown>; } catch { d = {}; }
    const removed = r.action === 'item_cancelled';
    const swapped = d.reason === 'customer_changed_mind' && typeof d.note === 'string' && d.note.startsWith('Changed to ');
    events.push({
      time: clock(r.created_at), kind: removed ? 'removed' : 'free',
      what: `${Number(r.quantity) > 1 ? `${r.quantity} × ` : ''}${r.product_name}`, amount: r2((Number(r.unit_price) || 0) * (Number(r.quantity) || 0)),
      reason: reasonWord(removed ? (swapped ? 'changed_order' : d.reason) : (d.reason ?? r.comp_reason)), note: cleanText(d.note),
      by: who(r.actor_user_id), approvedBy: who(d.approved_by ?? (removed ? null : r.comp_approved_by)), table: tableOf(r.order_id),
    });
  }
  for (const b of db.prepare(`
    SELECT b.order_id, b.discount_amount, b.discount_reason, b.paid_at, o.user_id FROM bills b LEFT JOIN orders o ON o.id = b.order_id
    WHERE b.discount_amount > 0 AND b.paid_at >= ? AND b.paid_at < ? ORDER BY b.paid_at
  `).all(from, to) as { order_id: number; discount_amount: number; discount_reason: string | null; paid_at: string; user_id: string | null }[]) {
    const coupon = (b.discount_reason || '').startsWith('Coupon ');
    events.push({ time: clock(b.paid_at), kind: 'discount', what: coupon ? 'Coupon on a bill' : 'Discount on a bill', amount: r2(Number(b.discount_amount) || 0), reason: cleanText(b.discount_reason) ?? 'No reason given', note: null, by: who(b.user_id), approvedBy: null, table: tableOf(b.order_id) });
  }
  if (hasTable(db, 'refunds')) {
    for (const f of db.prepare(`
      SELECT f.amount_cents, f.method, f.reason, f.created_by, f.approved_by, f.created_at, b.order_id FROM refunds f LEFT JOIN bills b ON b.id = f.bill_id
      WHERE (f.cash_session_id = ? OR (f.cash_session_id IS NULL AND f.created_at >= ? AND f.created_at < ?)) ORDER BY f.created_at
    `).all(sessionId, from, to) as { amount_cents: number; method: string | null; reason: string | null; created_by: string | null; approved_by: string | null; created_at: string; order_id: number | null }[]) {
      events.push({ time: clock(f.created_at), kind: 'refund', what: `Refund${f.method ? ` (${f.method})` : ''}`, amount: r2((Number(f.amount_cents) || 0) / 100), reason: cleanText(f.reason), note: null, by: who(f.created_by), approvedBy: who(f.approved_by), table: f.order_id ? tableOf(f.order_id) : null });
    }
  }
  for (const t of sh.tickets) {
    if (t.status !== 'no_money') continue;
    events.push({ time: t.time, kind: 'qr_no_money', what: `QR payment, no money in the bank · order ${t.order}`, amount: t.amount, reason: t.explanation ? t.explanation.reasonLabel : null, note: t.explanation ? cleanText(t.explanation.note) : null, by: t.takenBy || null, approvedBy: null, table: t.table || null });
  }
  for (const c of paymentChangesBetween(db, from, to)) {
    const label = (k: string) => (k === 'qr' ? 'QR' : k === 'cash' ? 'Cash' : k === 'card' ? 'Card' : k);
    events.push({ time: clock(c.at), kind: 'payment_changed', what: `Payment changed ${label(c.from)} → ${label(c.to)}`, amount: r2(c.amount), reason: null, note: null, by: c.changedBy || null, approvedBy: null, table: null });
  }
  // Night shifts cross midnight: order by the real time, not the clock text.
  const orderKey = (e: ShiftEvent) => { const [h, m] = e.time.split(':').map(Number); const openH = Number((hm.format(new Date(from.replace(' ', 'T') + 'Z'))).slice(0, 2)); return ((h - openH + 24) % 24) * 60 + m; };
  events.sort((a, b) => orderKey(a) - orderKey(b));

  const stats = shiftStats(sessionId, db);
  const diff = sh.cash.differenceUsd;
  const flags: string[] = [];
  if (diff !== null && diff <= -0.5) flags.push('short');
  if (diff !== null && diff >= 5) flags.push('over');
  if (stats?.hours != null && stats.hours > LONG_SHIFT_HOURS) flags.push('long');
  if (stats?.paidOutBy.length) flags.push('others');
  return {
    sessionId, date, cashier: sh.cashier, opened: sh.opened, closed: sh.closed, hours: stats?.hours ?? null,
    drawer: {
      float: r2(float), cashSales: { count: cashTickets.length, usd: r2(cashTickets.reduce((a, t) => a + t.amount, 0)) },
      movements, shouldBe: sh.cash.expectedUsd, counted: sh.cash.countedUsd, difference: diff, explanation,
    },
    payments: [...methods.values()].map((m) => ({ ...m, usd: r2(m.usd) })).sort((a, b) => b.usd - a.usd),
    others: stats?.others ?? [], paidOutBy: stats?.paidOutBy ?? [], events, flags,
  };
}
