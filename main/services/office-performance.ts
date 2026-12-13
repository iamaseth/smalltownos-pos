/**
 * BackStreet Riverside — Office → Cashiers: how each person's shifts went in a month.
 *
 * Built from the same day checks as Sales check (officeDay), so the numbers always agree:
 * - Shifts: the shifts they opened (as cashier), sales rung on them, and the drawer over/short.
 *   A drawer difference explained as a loss (money missing, wrong change) still counts; one
 *   explained otherwise (a counting mistake, QR rung as cash…) is shown but not counted.
 * - QR not received: QR tickets they rang where no money arrived (by who took the order). Explained
 *   as "Loss: QR not received" or not explained at all, they count; explained as found
 *   (paid another way, came another day) they do not.
 * - Payment changes: tickets they rang whose payment was changed later (rung QR, paid cash…).
 *   Counted to show who rings the wrong way; never money lost.
 * Days without bank messages cannot show QR losses yet; the page says how many such days there are.
 */
import { getDatabase } from '../db';
import { LOSS_REASONS, officeDay, officeDayBounds } from './office-day';
import { paymentChangesBetween } from './payment-change';
import { LONG_SHIFT_HOURS, shiftStats, type ShiftStats } from './cashier-shifts';

type Db = ReturnType<typeof getDatabase>;

export interface PerformanceIncident { date: string; time: string; kind: 'drawer_short' | 'drawer_over' | 'qr_not_received' | 'payment_changed'; amount: number; note: string | null; counted: boolean }
/** One shift they opened: the row on the person's list (click it for shiftDetail). */
export interface PerformanceShift extends ShiftStats {
  sessionId: number; date: string; opened: string | null; closed: string | null;
  bills: number; salesUsd: number;
  /** Drawer difference (null = not counted yet). */
  drawerUsd: number | null;
  qrNotReceived: number; qrNotReceivedUsd: number;
  /** short, over (5 dollars or more), long (over 12 hours), others (someone else paid cash out of the drawer), qr. */
  flags: string[];
}
export interface PerformanceRow {
  name: string;
  shifts: number;
  salesUsd: number;
  drawerOverUsd: number;
  drawerShortUsd: number;
  qrNotReceived: number;
  qrNotReceivedUsd: number;
  /** Paid tickets they rang whose payment was changed later (e.g. rung QR, guest paid cash). Not money lost. */
  paymentChanges: number;
  /** Money lost: drawer short (counted) + QR not received, minus nothing (over is shown, never offsets). */
  lossUsd: number;
  incidents: PerformanceIncident[];
  shiftList: PerformanceShift[];
}
export interface PerformanceMonth { month: string; days: number; daysWithoutBank: number; people: PerformanceRow[] }

const round2 = (n: number) => Math.round(n * 100) / 100;

export function cashierPerformance(month: string, today: string, db: Db = getDatabase()): PerformanceMonth {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Object.assign(new Error('Choose a month.'), { statusCode: 400 });
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const people = new Map<string, PerformanceRow>();
  const row = (name: string) => {
    const key = (name || '—').trim() || '—';
    let r = people.get(key.toLowerCase());
    if (!r) { r = { name: key, shifts: 0, salesUsd: 0, drawerOverUsd: 0, drawerShortUsd: 0, qrNotReceived: 0, qrNotReceivedUsd: 0, paymentChanges: 0, lossUsd: 0, incidents: [], shiftList: [] }; people.set(key.toLowerCase(), r); }
    return r;
  };
  let days = 0;
  let daysWithoutBank = 0;
  for (let d = 1; d <= last; d += 1) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    if (date > today) break;
    const day = officeDay(date, db);
    // Payment changes count on the day they were made, even if that day's shift opened the day before.
    const { startUtc, endUtc, tz } = officeDayBounds(date, db);
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    for (const c of paymentChangesBetween(db, startUtc, endUtc)) {
      const who = row(c.takenBy || c.changedBy);
      who.paymentChanges += 1;
      const label = (k: string) => (k === 'qr' ? 'QR' : k === 'cash' ? 'Cash' : k === 'card' ? 'Card' : k);
      const by = c.changedBy && c.changedBy !== who.name ? ` (changed by ${c.changedBy})` : '';
      who.incidents.push({ date, time: hm.format(new Date(c.at.replace(' ', 'T') + 'Z')), kind: 'payment_changed', amount: round2(c.amount), note: `${label(c.from)} → ${label(c.to)}${by}`, counted: false });
    }
    if (!day.shifts.length) continue;
    days += 1;
    const qrRung = day.shifts.some((sh) => sh.tickets.some((t) => t.method === 'qr'));
    if (qrRung && day.shifts.some((sh) => sh.tickets.some((t) => t.status === 'not_uploaded'))) daysWithoutBank += 1;
    for (const sh of day.shifts) {
      if (sh.sessionId === null) continue;
      const r = row(sh.cashier);
      r.shifts += 1;
      r.salesUsd += sh.totals.cash + sh.totals.card + sh.totals.qr + sh.totals.other;
      const diff = sh.cash.differenceUsd;
      const stats = shiftStats(sh.sessionId, db);
      const noMoney = sh.tickets.filter((t) => t.status === 'no_money' && (!t.explanation || LOSS_REASONS.has(t.explanation.reason)));
      const flags: string[] = [];
      if (diff !== null && diff <= -0.5) flags.push('short');
      if (diff !== null && diff >= 5) flags.push('over');
      if (stats?.hours != null && stats.hours > LONG_SHIFT_HOURS) flags.push('long');
      if (stats?.paidOutBy.length) flags.push('others');
      if (noMoney.length) flags.push('qr');
      r.shiftList.push({
        sessionId: sh.sessionId, date, opened: sh.opened, closed: sh.closed,
        bills: sh.tickets.length, salesUsd: round2(sh.totals.cash + sh.totals.card + sh.totals.qr + sh.totals.other),
        drawerUsd: diff === null ? null : round2(diff),
        qrNotReceived: noMoney.length, qrNotReceivedUsd: round2(noMoney.reduce((a, t) => a + t.amount, 0)),
        hours: stats?.hours ?? null,
        removed: stats?.removed ?? { count: 0, usd: 0 }, free: stats?.free ?? { count: 0, usd: 0 },
        discounts: stats?.discounts ?? { count: 0, usd: 0 }, refunds: stats?.refunds ?? { count: 0, usd: 0 },
        others: stats?.others ?? [], paidOutBy: stats?.paidOutBy ?? [], flags,
      });
      if (diff !== null && Math.abs(diff) >= 0.01) {
        const counted = !sh.explanation || LOSS_REASONS.has(sh.explanation.reason);
        const note = sh.explanation ? `${sh.explanation.reasonLabel}${sh.explanation.note ? `: ${sh.explanation.note}` : ''}` : null;
        if (diff > 0) {
          if (counted) r.drawerOverUsd += diff;
          r.incidents.push({ date, time: sh.closed ?? '', kind: 'drawer_over', amount: round2(diff), note, counted });
        } else {
          if (counted) r.drawerShortUsd += -diff;
          r.incidents.push({ date, time: sh.closed ?? '', kind: 'drawer_short', amount: round2(-diff), note, counted });
        }
      }
      for (const t of sh.tickets) {
        if (t.status !== 'no_money') continue;
        const counted = !t.explanation || LOSS_REASONS.has(t.explanation.reason);
        const who = row(t.takenBy || sh.cashier);
        if (counted) { who.qrNotReceived += 1; who.qrNotReceivedUsd += t.amount; }
        who.incidents.push({ date, time: t.time, kind: 'qr_not_received', amount: t.amount, note: t.explanation ? `${t.explanation.reasonLabel}${t.explanation.note ? `: ${t.explanation.note}` : ''}` : null, counted });
      }
    }
  }
  const list = [...people.values()].map((r) => ({
    ...r,
    salesUsd: round2(r.salesUsd), drawerOverUsd: round2(r.drawerOverUsd), drawerShortUsd: round2(r.drawerShortUsd),
    qrNotReceivedUsd: round2(r.qrNotReceivedUsd), lossUsd: round2(r.drawerShortUsd + r.qrNotReceivedUsd),
    incidents: r.incidents.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)),
  })).sort((a, b) => b.lossUsd - a.lossUsd || b.shifts - a.shifts);
  return { month, days, daysWithoutBank, people: list };
}
