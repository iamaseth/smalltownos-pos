import { actsForPayables } from './event-acts';
import { getDatabase } from '../db';
import { listPayees } from './payees';
import { salaryMonth } from './staff-pay';

/**
 * BackStreet Riverside — Who we pay, everyone on one page: bills (rent, EDC…), vendors, staff
 * salaries (only for people allowed to see salaries) and owners/partners (Thida's fee, payouts).
 * Nothing is stored twice: it reads payees, purchase bills and the salary month.
 *
 * What is known: vendor bills (open, overdue, paid this month) and salaries (paid or not).
 * Fixed bills (rent…) only have a due day until bill payments are recorded, so they show what
 * is due, never "paid" or "late" by guess.
 */
type Db = ReturnType<typeof getDatabase>;
export type PayGroup = 'bill' | 'vendor' | 'staff' | 'owner' | 'talent';

export interface OverviewRow {
  key: string; group: PayGroup; name: string; kindLabel: string;
  howMuch: string; due: string;
  status: { text: string; tone: 'ok' | 'warn' | 'neutral' };
  dueCents: number; paidCents: number; lateCents: number;
  /** Where to open the full card: a payee/vendor key, or a staff user id. */
  open: { payee?: string; staff?: string; act?: string };
}
export interface Overview {
  month: string;
  totals: { dueCents: number; paidCents: number; lateCount: number; lateCents: number };
  counts: Record<'all' | PayGroup, number>;
  rows: OverviewRow[];
  salariesHidden: boolean;
}

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const nth = (d: number) => `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;
const OWNER_KINDS = new Set(['owner', 'partners']);

export function payablesOverview(month: string, today: string, canSeeSalaries: boolean, db: Db = getDatabase()): Overview {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Object.assign(new Error('Choose a month.'), { statusCode: 400 });
  const rows: OverviewRow[] = [];
  const { payees } = listPayees(db);
  const monthStart = `${month}-01`;
  const next = new Date(`${monthStart}T12:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1);
  const monthEnd = next.toISOString().slice(0, 10);

  // Vendor bills from Purchasing: received and not paid; paid this month.
  const open = new Map<string, { n: number; cents: number; lateN: number; lateCents: number }>();
  for (const r of db.prepare(`SELECT vendor_id, total_usd_cents, due_date FROM purchase_orders WHERE status = 'received' AND payment_status = 'unpaid' AND vendor_id IS NOT NULL`).all() as { vendor_id: string; total_usd_cents: number; due_date: string | null }[]) {
    const e = open.get(String(r.vendor_id)) ?? { n: 0, cents: 0, lateN: 0, lateCents: 0 };
    e.n += 1; e.cents += Number(r.total_usd_cents || 0);
    if (r.due_date && r.due_date < today) { e.lateN += 1; e.lateCents += Number(r.total_usd_cents || 0); }
    open.set(String(r.vendor_id), e);
  }
  const paidVendor = new Map((db.prepare(`SELECT vendor_id, SUM(total_usd_cents) AS c FROM purchase_orders WHERE payment_status = 'paid' AND paid_at >= ? AND paid_at < ? AND vendor_id IS NOT NULL GROUP BY vendor_id`).all(monthStart, monthEnd) as { vendor_id: string; c: number }[]).map((r) => [String(r.vendor_id), Number(r.c || 0)]));

  for (const p of payees) {
    if (p.source === 'vendor') {
      const vendorId = p.key.slice(2);
      const o = open.get(vendorId);
      const paid = paidVendor.get(vendorId) ?? 0;
      rows.push({
        key: p.key, group: 'vendor', name: p.name, kindLabel: 'Vendor',
        howMuch: 'per order', due: p.termsDays ? `${p.termsDays} days` : 'on delivery',
        status: o?.lateN ? { text: `${o.lateN} late · ${usd(o.lateCents)}`, tone: 'warn' }
          : o ? { text: `${o.n} open · ${usd(o.cents)}`, tone: 'neutral' }
          : paid ? { text: `Paid ${usd(paid)} this month`, tone: 'ok' } : { text: 'Nothing owed', tone: 'ok' },
        dueCents: o?.cents ?? 0, paidCents: paid, lateCents: o?.lateCents ?? 0, open: { payee: p.key },
      });
      continue;
    }
    const owner = OWNER_KINDS.has(p.kind);
    const fixed = (p.payKind === 'fixed' || p.payKind === 'monthly') && p.fixedCents ? p.fixedCents : 0;
    rows.push({
      key: p.key, group: owner ? 'owner' : 'bill', name: p.name, kindLabel: p.kindLabel,
      howMuch: fixed ? `${usd(fixed)} / month` : p.kind === 'partners' ? 'from profit' : p.payKind === 'monthly' ? 'changes monthly' : 'per bill',
      due: p.dueDay ? nth(p.dueDay) : '—',
      status: fixed || (p.payKind === 'monthly' && p.dueDay) ? { text: p.dueDay ? `Due on the ${nth(p.dueDay)}` : 'Due this month', tone: 'neutral' }
        : p.kind === 'partners' ? { text: '$0 for now', tone: 'neutral' } : { text: 'When a bill comes', tone: 'neutral' },
      dueCents: fixed, paidCents: 0, lateCents: 0, open: { payee: p.key },
    });
  }

  if (canSeeSalaries) {
    for (const l of salaryMonth(month, db).lines) {
      rows.push({
        key: `s:${l.userId}`, group: 'staff', name: l.name, kindLabel: 'Staff',
        howMuch: `${usd(l.salaryCents)} salary`, due: '1st',
        status: l.paid ? { text: `Paid ${usd(l.paid.cents)}`, tone: 'ok' }
          : l.owesCents ? { text: `Advances ${usd(l.advancesCents)} (more than salary)`, tone: 'warn' }
          : l.advancesCents ? { text: `To pay ${usd(l.toPayCents)} (advance ${usd(l.advancesCents)})`, tone: 'neutral' }
          : { text: `To pay ${usd(l.toPayCents)}`, tone: 'neutral' },
        dueCents: l.paid ? 0 : l.toPayCents, paidCents: l.paid?.cents ?? 0, lateCents: 0, open: { staff: l.userId },
      });
    }
  }

  // Acts (Events → Talent pay): one row per act night at Riverside. Bassac Lane is never here.
  const day = (x: string) => new Date(`${x}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  for (const a of actsForPayables(monthStart, monthEnd)) {
    const late = !a.paidAt && !!a.payBy && a.payBy < today;
    rows.push({
      key: `t:${a.id}`, group: 'talent', name: a.act, kindLabel: `Act · ${day(a.date)}`,
      howMuch: a.priceCents ? usd(a.priceCents) : 'price?', due: a.payBy ? day(a.payBy) : '—',
      status: a.paidAt ? { text: `Paid ${usd(a.priceCents)}`, tone: 'ok' }
        : late ? { text: `Late · ${usd(a.priceCents)}`, tone: 'warn' }
        : a.payBy ? { text: `Pay later · ${usd(a.priceCents)}`, tone: 'neutral' }
        : { text: `To pay ${usd(a.priceCents)}`, tone: 'neutral' },
      dueCents: a.paidAt ? 0 : a.priceCents, paidCents: a.paidAt ? a.priceCents : 0, lateCents: late ? a.priceCents : 0, open: { act: a.id },
    });
  }

  const order: Record<PayGroup, number> = { bill: 0, owner: 1, staff: 2, talent: 3, vendor: 4 };
  rows.sort((a, b) => order[a.group] - order[b.group] || b.lateCents - a.lateCents || a.name.localeCompare(b.name));
  const counts = { all: rows.length, bill: 0, vendor: 0, staff: 0, owner: 0, talent: 0 };
  for (const r of rows) counts[r.group] += 1;
  return {
    month,
    totals: {
      dueCents: rows.reduce((a, r) => a + r.dueCents, 0), paidCents: rows.reduce((a, r) => a + r.paidCents, 0),
      lateCount: rows.filter((r) => r.lateCents > 0).length, lateCents: rows.reduce((a, r) => a + r.lateCents, 0),
    },
    counts, rows, salariesHidden: !canSeeSalaries,
  };
}
