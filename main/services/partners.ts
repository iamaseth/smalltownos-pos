/**
 * BackStreet Riverside — Office → Partners: profit split, partner loans, asking partners for money.
 *
 * Owner's rules (12 Dec 2026):
 * - Month by month. A month's profit comes from Reports → Profit and loss.
 * - From each month's profit, in this order: cover losses carried forward; pay back partner loans
 *   (oldest first); keep the reserve (10%, can change); split the rest by ownership
 *   (Thida 46%, Ashik 44%, Davidas 10%).
 * - No profit = nobody is paid and nobody is owed. A loss is carried forward.
 * - All money from a partner's own pocket or account is a loan, paid back before the split.
 *   Money that bought ownership (Davidas' $16,300 for 10%) is never paid back.
 * - Asking partners for money: shares by ownership; whatever each one actually puts in is their
 *   loan; anyone who puts in less is shown as "not paid in yet" (not a debt to the business).
 * - Nothing is paid by itself: the owner approves each month. Approved months are kept as they
 *   were (later changes don't rewrite them).
 */
import { getDatabase, getSettingValue, now, upsertSettings, withTxn } from '../db';
import { profitAndLoss } from './office-books';

type Db = ReturnType<typeof getDatabase>;

export class PartnersError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

const ready = new WeakSet<object>();
function ensureTables(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS partners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      share_bp INTEGER NOT NULL,
      bought_in_cents INTEGER NOT NULL DEFAULT 0,
      bought_in_note TEXT,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS partner_loans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      partner_id INTEGER NOT NULL REFERENCES partners(id),
      amount_cents INTEGER NOT NULL,
      lent_on TEXT NOT NULL,
      came_in TEXT NOT NULL,
      note TEXT,
      photo TEXT,
      call_id INTEGER,
      created_at TEXT NOT NULL,
      created_by_name TEXT
    );
    CREATE TABLE IF NOT EXISTS partner_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      amount_cents INTEGER NOT NULL,
      reason TEXT NOT NULL,
      asked_on TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by_name TEXT
    );
    CREATE TABLE IF NOT EXISTS partner_months (
      month TEXT PRIMARY KEY,
      detail_json TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      approved_by_name TEXT
    );
    CREATE TABLE IF NOT EXISTS partner_repayments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loan_id INTEGER NOT NULL REFERENCES partner_loans(id),
      month TEXT NOT NULL,
      amount_cents INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS partner_payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      month TEXT NOT NULL,
      partner_id INTEGER NOT NULL REFERENCES partners(id),
      amount_cents INTEGER NOT NULL,
      paid_at TEXT NOT NULL,
      paid_by_name TEXT
    );
  `);
  const n = (db.prepare('SELECT COUNT(*) AS n FROM partners').get() as { n: number }).n;
  if (n === 0) {
    const ins = db.prepare('INSERT INTO partners (name, share_bp, bought_in_cents, bought_in_note, sort, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('Thida', 4600, 0, null, 1, now());
    ins.run('Ashik', 4400, 0, null, 2, now());
    ins.run('Davidas', 1000, 1_630_000, 'Bought 10% ownership', 3, now());
  }
  ready.add(db);
}

const CAME_IN: Record<string, string> = {
  bank: 'Bank transfer to the shop',
  drawer: 'Cash into the drawer',
  paid_bill: 'Paid a bill themselves',
  call: 'Asked for money',
  other: 'Other',
};

export function reservePct(): number {
  const v = Number(getSettingValue('partners_reserve_pct') ?? '10');
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : 10;
}

interface PartnerRow { id: number; name: string; share_bp: number; bought_in_cents: number; bought_in_note: string | null }
interface LoanRow { id: number; partner_id: number; amount_cents: number; lent_on: string; came_in: string; note: string | null; call_id: number | null; created_by_name: string | null }

export interface MonthLine {
  month: string;
  status: 'not_ready' | 'costs_missing' | 'nothing' | 'ready' | 'paid';
  profitCents: number;
  lossCoveredCents: number; lossCarriedCents: number;
  loansBack: { loanId: number; partnerId: number; cents: number }[];
  loansBackCents: number;
  reserveCents: number;
  splitCents: number;
  shares: { partnerId: number; cents: number }[];
  approvedAt?: string; approvedBy?: string | null;
}

/** Cents split by basis points; the leftover cents go to the biggest remainders so it adds up exactly. */
function splitByShare(cents: number, partners: PartnerRow[]): { partnerId: number; cents: number }[] {
  const raw = partners.map((p) => ({ partnerId: p.id, exact: (cents * p.share_bp) / 10000 }));
  const out = raw.map((r) => ({ partnerId: r.partnerId, cents: Math.floor(r.exact), rest: r.exact - Math.floor(r.exact) }));
  let left = cents - out.reduce((a, o) => a + o.cents, 0);
  for (const o of [...out].sort((a, b) => b.rest - a.rest)) { if (left <= 0) break; o.cents += 1; left -= 1; }
  return out.map((o) => ({ partnerId: o.partnerId, cents: o.cents }));
}

const monthAdd = (m: string, n: number) => { const d = new Date(`${m}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
const lastDay = (m: string) => { const d = new Date(`${monthAdd(m, 1)}-01T12:00:00Z`); d.setUTCDate(0); return d.toISOString().slice(0, 10); };

function firstMonth(db: Db): string | null {
  const r = db.prepare("SELECT MIN(COALESCE(paid_at, created_at)) AS f FROM bills WHERE payment_status IN ('paid','partial','partially_paid','refunded','partially_refunded')").get() as { f: string | null };
  return r.f ? r.f.slice(0, 7) : null;
}

export interface PartnersPage {
  today: string; reservePct: number;
  partners: { id: number; name: string; sharePct: number; boughtInCents: number; boughtInNote: string | null; owedCents: number; lentCents: number; paidBackCents: number; payoutsCents: number }[];
  months: MonthLine[];
  /** Reserve kept in approved months only (later months are not decided yet). */
  reserveTotalCents: number; lossCarriedCents: number;
  loans: { id: number; partnerId: number; partner: string; amountCents: number; paidBackCents: number; lentOn: string; cameIn: string; cameInLabel: string; note: string | null; by: string | null; callId: number | null }[];
  calls: { id: number; amountCents: number; reason: string; askedOn: string; shares: { partnerId: number; partner: string; shareCents: number; paidInCents: number }[] }[];
  cameIn: { code: string; label: string }[];
}

/** The whole Partners page: approved months as they were approved, later months worked out now. */
export function partnersPage(today: string, db: Db = getDatabase(), profitOf?: (month: string) => { cents: number; costsMissing: boolean }): PartnersPage {
  ensureTables(db);
  const partners = db.prepare('SELECT * FROM partners ORDER BY sort, id').all() as PartnerRow[];
  const loans = db.prepare('SELECT * FROM partner_loans ORDER BY lent_on, id').all() as LoanRow[];
  const repaid = new Map<number, number>();
  for (const r of db.prepare('SELECT loan_id, SUM(amount_cents) AS c FROM partner_repayments GROUP BY loan_id').all() as { loan_id: number; c: number }[]) repaid.set(Number(r.loan_id), Number(r.c));
  const approved = new Map((db.prepare('SELECT * FROM partner_months').all() as { month: string; detail_json: string; approved_at: string; approved_by_name: string | null }[]).map((r) => [r.month, r]));
  const pct = reservePct();
  const getProfit = profitOf ?? ((month: string) => {
    const pl = profitAndLoss(`${month}-01`, lastDay(month), db);
    const cost = pl.sections.find((s) => s.key === 'cost');
    return { cents: Math.round(pl.netAsUsd * 100), costsMissing: !cost || cost.lines.length === 0 };
  });

  const thisMonth = today.slice(0, 7);
  const start = firstMonth(db);
  const months: MonthLine[] = [];
  let lossCarry = 0;
  let reserveTotal = 0;
  // Outstanding per loan while walking the months (approved months' repayments are replayed exactly).
  const outstanding = new Map(loans.map((l) => [l.id, l.amount_cents]));
  if (start) {
    for (let m = start; m <= thisMonth; m = monthAdd(m, 1)) {
      const done = approved.get(m);
      if (done) {
        const d = JSON.parse(done.detail_json) as MonthLine;
        for (const lb of d.loansBack) outstanding.set(lb.loanId, (outstanding.get(lb.loanId) ?? 0) - lb.cents);
        lossCarry = d.lossCarriedCents;
        reserveTotal += d.reserveCents;
        months.push({ ...d, status: 'paid', approvedAt: done.approved_at, approvedBy: done.approved_by_name });
        continue;
      }
      if (m >= thisMonth) {
        months.push({ month: m, status: 'not_ready', profitCents: 0, lossCoveredCents: 0, lossCarriedCents: lossCarry, loansBack: [], loansBackCents: 0, reserveCents: 0, splitCents: 0, shares: [] });
        continue;
      }
      const { cents: profit, costsMissing } = getProfit(m);
      let avail = profit;
      let lossCovered = 0;
      const loansBack: MonthLine['loansBack'] = [];
      let reserve = 0;
      let shares: MonthLine['shares'] = [];
      if (avail <= 0) {
        lossCarry += -avail;
        avail = 0;
      } else {
        lossCovered = Math.min(avail, lossCarry);
        lossCarry -= lossCovered; avail -= lossCovered;
        const end = lastDay(m);
        for (const l of loans) {
          if (avail <= 0) break;
          if (l.lent_on > end) continue;
          const left = outstanding.get(l.id) ?? 0;
          if (left <= 0) continue;
          const pay = Math.min(left, avail);
          loansBack.push({ loanId: l.id, partnerId: l.partner_id, cents: pay });
          outstanding.set(l.id, left - pay);
          avail -= pay;
        }
        reserve = Math.round((avail * pct) / 100);
        avail -= reserve;
        shares = splitByShare(avail, partners);
      }
      const loansBackCents = loansBack.reduce((a, x) => a + x.cents, 0);
      months.push({
        month: m,
        status: costsMissing && profit > 0 ? 'costs_missing' : (avail > 0 || loansBackCents > 0) ? 'ready' : 'nothing',
        profitCents: profit, lossCoveredCents: lossCovered, lossCarriedCents: lossCarry,
        loansBack, loansBackCents, reserveCents: reserve, splitCents: avail, shares,
      });
    }
  }

  const payouts = new Map<number, number>();
  for (const r of db.prepare('SELECT partner_id, SUM(amount_cents) AS c FROM partner_payouts GROUP BY partner_id').all() as { partner_id: number; c: number }[]) payouts.set(Number(r.partner_id), Number(r.c));
  const name = new Map(partners.map((p) => [p.id, p.name]));
  const calls = (db.prepare('SELECT * FROM partner_calls ORDER BY asked_on DESC, id DESC').all() as { id: number; amount_cents: number; reason: string; asked_on: string }[]).map((c) => {
    const want = splitByShare(c.amount_cents, partners);
    return {
      id: c.id, amountCents: c.amount_cents, reason: c.reason, askedOn: c.asked_on,
      shares: want.map((w) => ({
        partnerId: w.partnerId, partner: name.get(w.partnerId) ?? '', shareCents: w.cents,
        paidInCents: loans.filter((l) => l.call_id === c.id && l.partner_id === w.partnerId).reduce((a, l) => a + l.amount_cents, 0),
      })),
    };
  });

  return {
    today, reservePct: pct,
    partners: partners.map((p) => {
      const mine = loans.filter((l) => l.partner_id === p.id);
      const lent = mine.reduce((a, l) => a + l.amount_cents, 0);
      const back = mine.reduce((a, l) => a + (repaid.get(l.id) ?? 0), 0);
      return { id: p.id, name: p.name, sharePct: p.share_bp / 100, boughtInCents: p.bought_in_cents, boughtInNote: p.bought_in_note, owedCents: lent - back, lentCents: lent, paidBackCents: back, payoutsCents: payouts.get(p.id) ?? 0 };
    }),
    months: months.reverse(),
    reserveTotalCents: reserveTotal, lossCarriedCents: lossCarry,
    loans: loans.slice().reverse().map((l) => ({
      id: l.id, partnerId: l.partner_id, partner: name.get(l.partner_id) ?? '', amountCents: l.amount_cents, paidBackCents: repaid.get(l.id) ?? 0,
      lentOn: l.lent_on, cameIn: l.came_in, cameInLabel: CAME_IN[l.came_in] ?? l.came_in, note: l.note, by: l.created_by_name, callId: l.call_id,
    })),
    calls,
    cameIn: Object.entries(CAME_IN).filter(([k]) => k !== 'call').map(([code, label]) => ({ code, label })),
  };
}

const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`));
function cents(v: unknown, what: string): number {
  const n = Math.round(Number(v) * 100);
  if (!Number.isFinite(n) || n <= 0 || n > 100_000_000) throw new PartnersError(400, `Type ${what}.`);
  return n;
}

export function addPartnerLoan(input: Record<string, unknown>, by: string, today: string, db: Db = getDatabase()): void {
  ensureTables(db);
  const partnerId = Number(input.partnerId);
  if (!db.prepare('SELECT 1 FROM partners WHERE id = ?').get(partnerId)) throw new PartnersError(400, 'Choose whose money it is.');
  const amount = cents(input.amount, 'how much');
  const cameIn = typeof input.cameIn === 'string' && CAME_IN[input.cameIn] ? input.cameIn : 'other';
  const lentOn = isDate(input.date) && input.date <= today ? input.date : today;
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 200) : '';
  if (!note) throw new PartnersError(400, 'Write what the money was for.');
  let callId: number | null = null;
  if (input.callId != null) {
    callId = Number(input.callId);
    if (!db.prepare('SELECT 1 FROM partner_calls WHERE id = ?').get(callId)) throw new PartnersError(400, 'That request for money was not found.');
  }
  db.prepare('INSERT INTO partner_loans (partner_id, amount_cents, lent_on, came_in, note, call_id, created_at, created_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(partnerId, amount, lentOn, callId ? 'call' : cameIn, note, callId, now(), by);
}

export function removePartnerLoan(id: number, db: Db = getDatabase()): void {
  ensureTables(db);
  if ((db.prepare('SELECT COUNT(*) AS n FROM partner_repayments WHERE loan_id = ?').get(id) as { n: number }).n > 0) {
    throw new PartnersError(409, 'Part of this loan was already paid back in an approved month. It can\'t be removed.');
  }
  db.prepare('DELETE FROM partner_loans WHERE id = ?').run(id);
}

export function askPartners(input: Record<string, unknown>, by: string, today: string, db: Db = getDatabase()): void {
  ensureTables(db);
  const amount = cents(input.amount, 'how much is needed');
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 200) : '';
  if (!reason) throw new PartnersError(400, 'Write why the money is needed.');
  db.prepare('INSERT INTO partner_calls (amount_cents, reason, asked_on, created_at, created_by_name) VALUES (?, ?, ?, ?, ?)').run(amount, reason, today, now(), by);
}

export function setReserve(pct: unknown): void {
  const n = Number(pct);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new PartnersError(400, 'Reserve must be 0 to 100%.');
  upsertSettings({ partners_reserve_pct: String(Math.round(n * 10) / 10) });
}

/** Approve a finished month: its payouts and loan paybacks are recorded as paid, as shown. */
export function approveMonth(month: string, by: string, today: string, opts: { costsChecked?: boolean } = {}, db: Db = getDatabase(), profitOf?: (m: string) => { cents: number; costsMissing: boolean }): void {
  ensureTables(db);
  withTxn(() => {
    const page = partnersPage(today, db, profitOf);
    const line = page.months.find((m) => m.month === month);
    if (!line) throw new PartnersError(404, 'Month not found.');
    if (line.status === 'paid') throw new PartnersError(409, 'This month is already approved.');
    if (line.status === 'not_ready') throw new PartnersError(409, 'This month is not over yet.');
    if (line.status === 'costs_missing' && !opts.costsChecked) throw new PartnersError(409, 'Food and drink costs are missing for this month, so the profit is too high. Record the purchases first.');
    const earlier = page.months.filter((m) => m.month < month && m.status !== 'paid' && m.status !== 'nothing' && m.status !== 'not_ready');
    if (earlier.length) throw new PartnersError(409, `Approve ${earlier[earlier.length - 1].month} first (months go in order).`);
    // Months before this one with nothing to pay are approved too, so the order stays exact.
    for (const m of page.months.filter((x) => x.month <= month && x.status === 'nothing').sort((a, b) => a.month.localeCompare(b.month))) {
      db.prepare('INSERT INTO partner_months (month, detail_json, approved_at, approved_by_name) VALUES (?, ?, ?, ?)').run(m.month, JSON.stringify(m), now(), by);
    }
    if (line.status === 'nothing') return;
    db.prepare('INSERT INTO partner_months (month, detail_json, approved_at, approved_by_name) VALUES (?, ?, ?, ?)').run(month, JSON.stringify(line), now(), by);
    for (const lb of line.loansBack) db.prepare('INSERT INTO partner_repayments (loan_id, month, amount_cents) VALUES (?, ?, ?)').run(lb.loanId, month, lb.cents);
    for (const s of line.shares) if (s.cents > 0) db.prepare('INSERT INTO partner_payouts (month, partner_id, amount_cents, paid_at, paid_by_name) VALUES (?, ?, ?, ?, ?)').run(month, s.partnerId, s.cents, now(), by);
  });
}

/** Undo the latest approved month (a mistake): its payouts and paybacks are taken off again. */
export function undoMonth(month: string, db: Db = getDatabase()): void {
  ensureTables(db);
  const latest = (db.prepare('SELECT MAX(month) AS m FROM partner_months').get() as { m: string | null }).m;
  if (latest !== month) throw new PartnersError(409, 'Only the latest approved month can be undone.');
  withTxn(() => {
    db.prepare('DELETE FROM partner_repayments WHERE month = ?').run(month);
    db.prepare('DELETE FROM partner_payouts WHERE month = ?').run(month);
    db.prepare('DELETE FROM partner_months WHERE month = ?').run(month);
  });
}
