'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RefreshCw } from 'lucide-react';
import api from '@/lib/api';

/* ── Types (from GET /api/office/day) ─────────────────────────────────── */

type TicketStatus = 'ok' | 'tip' | 'no_money' | 'not_uploaded' | 'bank_got_it' | 'to_verify' | 'shift_short' | 'shift_over' | 'shift_open' | 'not_counted';
type ShiftCash = 'balanced' | 'short' | 'over' | 'open' | 'not_counted';
interface Ticket {
  billId: number; lineIndex: number; time: string; order: string; table: string; takenBy: string;
  method: 'cash' | 'card' | 'qr' | 'other'; methodLabel: string; amount: number; status: TicketStatus;
  bank?: { time: string; amount: number; currency: string };
}
interface Shift {
  sessionId: number | null; cashier: string; opened: string | null; closed: string | null;
  cash: { status: ShiftCash; expectedUsd: number | null; countedUsd: number | null; differenceUsd: number | null; differenceKhr: number | null; reviewed: boolean };
  totals: { cash: number; card: number; qr: number; other: number };
  counts: { tickets: number; ok: number; toVerify: number; notMatched: number; inShiftOff: number };
  tickets: Ticket[];
}
interface BankLine { depositId: number | null; time: string; amount: number; currency: string; status: 'bank_only' | 'large' }
interface Day {
  date: string;
  bankCoverage: { first: string | null; last: string | null; messages: number };
  summary: {
    cash: { expectedUsd: number; countedUsd: number; differenceUsd: number; shifts: number; shiftsOff: number; open: number };
    card: { total: number; tickets: number };
    qr: { total: number; tickets: number; matched: number; noMoney: number; notUploaded: number };
    bank: { noTicket: number; noTicketUsd: number; rungAsOther: number };
    tickets: { all: number; ok: number; toVerify: number; notMatched: number };
    problems: number;
  };
  shifts: Shift[];
  bankOnly: BankLine[];
}

/* ── Words (kept together so they are easy to translate later) ─────────── */

const COPY = {
  title: 'Office',
  sub: 'Owner only · day check',
  pos: 'POS',
  today: 'Today',
  yesterday: 'Yesterday',
  pickDate: 'Pick a date',
  refresh: 'Refresh',
  loading: 'Loading…',
  ownerOnly: 'Office is for the owner only.',
  backToPos: 'Back to the POS',
  couldNotLoad: 'Could not load this day.',
  cash: 'Cash',
  card: 'Card',
  qr: 'QR (ACLEDA)',
  bankNoTicket: 'Bank money with no ticket',
  toVerify: 'To verify',
  pCashShort: 'Cash short',
  pCashOver: 'Cash over',
  pNoMoney: 'QR rung, no money arrived',
  pRungAs: (m: string) => `Bank got it by QR, rung as ${m.toLowerCase()}`,
  pLarge: 'Large bank payment, no ticket',
  pBankOnly: 'Bank payment, no ticket',
  pBankWhere: 'ACLEDA',
  pShift: (who: string, o: string | null, c: string | null) => `${who}'s shift ${o ?? ''}–${c ?? ''}`,
  pTicket: (table: string, order: string, by: string) => [table, order, by].filter(Boolean).join(', '),
  noShifts: 'No sales or shifts on this day.',
  cashShort: (d: string) => `Short ${d}`,
  cashOver: (d: string) => `Over ${d}`,
  cashBalanced: 'Balanced',
  cashSales: (t: string) => `Cash sales ${t}`,
  stillOpen: (n: number) => `${n} shift${n === 1 ? '' : 's'} still open`,
  qrMatched: (m: number, n: number) => `${m} of ${n} matched`,
  qrNoMoney: (n: number) => `${n} rung but no money`,
  qrNotUploaded: (n: number) => `${n} not checked: bank messages not uploaded yet`,
  bankNone: 'None',
  bankSome: (n: number) => `${n} line${n === 1 ? '' : 's'} to look at`,
  rungAsOther: (n: number) => `${n} ticket${n === 1 ? '' : 's'} the bank paid by QR but rung as cash/card`,
  problems: (n: number) => (n === 0 ? 'Nothing to check on this day' : `${n} thing${n === 1 ? '' : 's'} to check`),
  coverage: (first: string, last: string) => `Bank messages uploaded: ${first} → ${last}`,
  noCoverage: 'No bank messages uploaded yet. Upload the ACLEDA export in Reports → Bank check.',
  shiftTimes: (o: string | null, c: string | null) => `${o ?? '—'} → ${c ?? 'still open'}`,
  tickets: (n: number) => `${n} ticket${n === 1 ? '' : 's'}`,
  showAll: (n: number) => `Show all ${n} tickets`,
  showProblems: 'Show only what needs a look',
  allFine: 'Every ticket in this shift is fine.',
  noTickets: 'No tickets in this shift.',
  cols: { time: 'Time', ticket: 'Ticket', table: 'Table', by: 'By', paid: 'Paid by', amount: 'Amount', proof: 'Proof' },
  bankLargeHint: '$100 or more: a transfer, deposit or payout, not a guest bill',
  bankOnlyHint: 'Money arrived, but no QR ticket matches it',
  large: 'Large',
  bankOnly: 'No ticket',
};

const STATUS: Record<TicketStatus, { label: string; tone: string }> = {
  ok: { label: 'Proven', tone: 'bg-green-100 text-green-800' },
  tip: { label: 'Proven + tip', tone: 'bg-green-100 text-green-800' },
  no_money: { label: 'No money arrived', tone: 'bg-red-100 text-red-800' },
  not_uploaded: { label: 'Bank not uploaded', tone: 'bg-neutral-200 text-neutral-700' },
  bank_got_it: { label: 'Bank got it by QR', tone: 'bg-amber-100 text-amber-900' },
  to_verify: { label: 'To verify', tone: 'bg-neutral-200 text-neutral-700' },
  shift_short: { label: 'In a short shift', tone: 'bg-amber-50 text-amber-800' },
  shift_over: { label: 'In an over shift', tone: 'bg-amber-50 text-amber-800' },
  shift_open: { label: 'Shift still open', tone: 'bg-neutral-200 text-neutral-700' },
  not_counted: { label: 'No count on record', tone: 'bg-neutral-200 text-neutral-700' },
};
const NEEDS_LOOK: TicketStatus[] = ['no_money', 'bank_got_it'];

const CASH: Record<ShiftCash, { label: (d: number | null) => string; tone: string }> = {
  balanced: { label: () => 'Cash balanced', tone: 'bg-green-100 text-green-800' },
  short: { label: (d) => `Cash short ${usd(Math.abs(d ?? 0))}`, tone: 'bg-red-100 text-red-800' },
  over: { label: (d) => `Cash over ${usd(Math.abs(d ?? 0))}`, tone: 'bg-amber-100 text-amber-900' },
  open: { label: () => 'Shift open', tone: 'bg-neutral-200 text-neutral-700' },
  not_counted: { label: () => 'No cash count', tone: 'bg-neutral-200 text-neutral-700' },
};

/* ── Helpers ──────────────────────────────────────────────────────────── */

const usd = (n: number) => `$${n.toFixed(2)}`;
const money = (n: number, cur: string) => (cur === 'KHR' ? `${Math.round(n).toLocaleString('en-US')}៛` : usd(n));
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function errorText(error: unknown): string {
  const e = error as { response?: { data?: { error?: string } } };
  return e.response?.data?.error || COPY.couldNotLoad;
}

/* ── Pieces ───────────────────────────────────────────────────────────── */

function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <span className={`inline-flex items-center whitespace-nowrap rounded-full px-3 py-1 text-sm font-bold ${tone}`}>{children}</span>;
}

function LedgerRow({ label, amount, result, tone }: { label: string; amount: string; result: string; tone: string }) {
  return (
    <tr className="border-t border-neutral-200 first:border-t-0">
      <th scope="row" className="py-2.5 pr-4 text-left font-bold">{label}</th>
      <td className="py-2.5 pr-4 text-right tabular-nums text-neutral-800">{amount}</td>
      <td className={`py-2.5 font-bold ${tone}`}>{result}</td>
    </tr>
  );
}

function TicketList({ tickets }: { tickets: Ticket[] }) {
  return (
    <ul className="sm:hidden">
      {tickets.map((t) => {
        const st = STATUS[t.status];
        const bad = NEEDS_LOOK.includes(t.status);
        return (
          <li key={`${t.billId}-${t.lineIndex}`} className={`border-t border-neutral-200 px-4 py-3.5 ${bad ? 'bg-red-50/60' : ''}`}>
            <div className="flex items-center gap-2">
              <span className="tabular-nums text-neutral-700">{t.time}</span>
              <span className="text-lg font-bold">{t.table || t.order || '—'}</span>
              <span className="text-neutral-800">{t.methodLabel}</span>
              <span className="ml-auto text-lg font-black tabular-nums">{usd(t.amount)}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-neutral-700">
              <Pill tone={st.tone}>{st.label}</Pill>
              {t.bank && <span>{`${t.bank.time} · ${money(t.bank.amount, t.bank.currency)}`}</span>}
              <span className="ml-auto">{[t.order, t.takenBy].filter(Boolean).join(' · ')}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function TicketTable({ tickets }: { tickets: Ticket[] }) {
  return (
    <div className="hidden overflow-x-auto sm:block">
      <table className="w-full text-base">
        <thead className="text-left text-sm uppercase text-neutral-700">
          <tr>
            <th className="px-4 py-1.5">{COPY.cols.time}</th><th className="py-1.5 pr-3">{COPY.cols.ticket}</th><th className="py-1.5 pr-3">{COPY.cols.table}</th>
            <th className="py-1.5 pr-3">{COPY.cols.by}</th><th className="py-1.5 pr-3">{COPY.cols.paid}</th><th className="py-1.5 pr-3 text-right">{COPY.cols.amount}</th>
            <th className="py-1.5 pr-4">{COPY.cols.proof}</th>
          </tr>
        </thead>
        <tbody>
          {tickets.map((t) => {
            const st = STATUS[t.status];
            const bad = NEEDS_LOOK.includes(t.status);
            return (
              <tr key={`${t.billId}-${t.lineIndex}`} className={`border-t border-neutral-200 ${bad ? 'bg-red-50/60' : ''}`}>
                <td className="whitespace-nowrap px-4 py-3 tabular-nums">{t.time}</td>
                <td className="py-3 pr-3">{t.order || '—'}</td>
                <td className="py-3 pr-3">{t.table || '—'}</td>
                <td className="py-3 pr-3">{t.takenBy || '—'}</td>
                <td className="py-3 pr-3">{t.methodLabel}</td>
                <td className="py-3 pr-3 text-right text-lg font-bold tabular-nums">{usd(t.amount)}</td>
                <td className="py-3 pr-4">
                  <Pill tone={st.tone}>{st.label}</Pill>
                  {t.bank && <span className="ml-2 whitespace-nowrap text-sm text-neutral-700">{`${t.bank.time} · ${money(t.bank.amount, t.bank.currency)}`}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ShiftCard({ shift }: { shift: Shift }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const problems = shift.tickets.filter((t) => NEEDS_LOOK.includes(t.status));
  const cash = CASH[shift.cash.status];
  const off = shift.cash.status === 'short' || shift.cash.status === 'over';
  const shown = all ? shift.tickets : problems;
  return (
    <div className={`overflow-hidden rounded-xl border border-neutral-300 border-l-[6px] bg-white ${problems.length || off ? 'border-l-red-600' : 'border-l-green-700'}`}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
        className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 text-left hover:bg-neutral-50">
        <span className="text-xl font-black capitalize">{shift.cashier}</span>
        <span className="text-base text-neutral-700">{COPY.shiftTimes(shift.opened, shift.closed)}</span>
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          <Pill tone={cash.tone}>{cash.label(shift.cash.differenceUsd)}</Pill>
          <Pill tone="bg-green-100 text-green-800">{`✓ ${shift.counts.ok}`}</Pill>
          {shift.counts.toVerify > 0 && <Pill tone="bg-neutral-200 text-neutral-700">{`⏳ ${shift.counts.toVerify}`}</Pill>}
          {shift.counts.notMatched > 0 && <Pill tone="bg-red-100 text-red-800">{`✗ ${shift.counts.notMatched}`}</Pill>}
          <span className="text-base text-neutral-700">{COPY.tickets(shift.counts.tickets)}</span>
          {open ? <ChevronUp className="size-5 text-neutral-400" /> : <ChevronDown className="size-5 text-neutral-400" />}
        </span>
      </button>
      {open && (
        <div className="border-t border-neutral-200 pb-2">
          {shift.tickets.length === 0 ? <p className="px-4 py-3 text-base text-neutral-700">{COPY.noTickets}</p> : (
            <>
              {shown.length > 0 ? <><TicketTable tickets={shown} /><TicketList tickets={shown} /></> : <p className="px-4 py-3 text-base text-neutral-700">{COPY.allFine}</p>}
              <button type="button" onClick={() => setAll((v) => !v)} className="mx-4 mt-3 mb-1 text-base font-bold text-neutral-800 underline">
                {all ? COPY.showProblems : COPY.showAll(shift.tickets.length)}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface Problem { key: string; time: string; what: string; where: string; amount: string; tone: string }

function problemsOf(day: Day): Problem[] {
  const out: Problem[] = [];
  for (const sh of day.shifts) {
    if (sh.cash.status === 'short' || sh.cash.status === 'over') {
      out.push({ key: `cash-${sh.sessionId}`, time: sh.closed ?? '', what: sh.cash.status === 'short' ? COPY.pCashShort : COPY.pCashOver,
        where: COPY.pShift(sh.cashier, sh.opened, sh.closed), amount: usd(Math.abs(sh.cash.differenceUsd ?? 0)), tone: 'text-red-700' });
    }
    for (const t of sh.tickets) {
      if (t.status === 'no_money') out.push({ key: `t-${t.billId}-${t.lineIndex}`, time: t.time, what: COPY.pNoMoney, where: COPY.pTicket(t.table, t.order, t.takenBy), amount: usd(t.amount), tone: 'text-red-700' });
      if (t.status === 'bank_got_it') out.push({ key: `t-${t.billId}-${t.lineIndex}`, time: t.time, what: COPY.pRungAs(t.methodLabel), where: COPY.pTicket(t.table, t.order, t.takenBy), amount: usd(t.amount), tone: 'text-amber-800' });
    }
  }
  for (const b of day.bankOnly) {
    out.push({ key: `b-${b.depositId}`, time: b.time, what: b.status === 'large' ? COPY.pLarge : COPY.pBankOnly, where: COPY.pBankWhere, amount: money(b.amount, b.currency), tone: b.status === 'large' ? 'text-purple-800' : 'text-amber-800' });
  }
  return out;
}

function ProblemList({ items }: { items: Problem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 divide-y divide-neutral-200 border-t border-neutral-200">
      {items.map((p) => (
        <li key={p.key} className="flex flex-wrap items-baseline gap-x-3 py-2.5">
          <span className="w-12 shrink-0 tabular-nums text-neutral-700">{p.time}</span>
          <span className={`font-bold ${p.tone}`}>{p.what}</span>
          <span className="text-neutral-700">{p.where}</span>
          <span className="ml-auto text-lg font-black tabular-nums">{p.amount}</span>
        </li>
      ))}
    </ul>
  );
}

/* ── Page ─────────────────────────────────────────────────────────────── */

export default function OfficePage() {
  const [today, setToday] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [day, setDay] = useState<Day | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    api.get('/office/me')
      .then(({ data }) => { setToday(data.today); setDate(data.today); })
      .catch(() => setDenied(true));
  }, []);

  const load = useCallback((d: string) => {
    setLoading(true);
    setError(null);
    api.get('/office/day', { params: { date: d } })
      .then(({ data }) => setDay(data))
      .catch((e) => { setDay(null); setError(errorText(e)); })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { if (date) load(date); }, [date, load]);

  const s = day?.summary;
  const cashSales = useMemo(() => (day ? day.shifts.reduce((a, sh) => a + sh.totals.cash, 0) : 0), [day]);

  if (denied) {
    return (
      <main className="mx-auto max-w-md p-6 text-center">
        <p className="text-lg font-bold">{COPY.ownerOnly}</p>
        <Link href="/dashboard" className="mt-4 inline-block underline">{COPY.backToPos}</Link>
      </main>
    );
  }
  if (!date || !today) return <main className="p-6 text-neutral-500">{COPY.loading}</main>;

  const dayBtn = (active: boolean) => `h-12 rounded-xl px-5 text-base font-bold ${active ? 'bg-neutral-900 text-white' : 'border-2 border-neutral-300 bg-white'}`;
  return (
    <main className="mx-auto max-w-4xl space-y-3 p-3 pb-16 sm:p-6">
      <header className="flex items-center gap-3">
        <div>
          <h1 className="text-3xl font-black">{COPY.title}</h1>
          <p className="text-base text-neutral-700">{COPY.sub}</p>
        </div>
        <Link href="/dashboard" className="ml-auto rounded-full border-2 border-neutral-300 bg-white px-3 py-1.5 text-xs font-bold">{COPY.pos}</Link>
      </header>

      <nav className="flex flex-wrap items-center gap-2" aria-label={COPY.pickDate}>
        <button type="button" className={dayBtn(date === today)} onClick={() => setDate(today)}>{COPY.today}</button>
        <button type="button" className={dayBtn(date === shiftDate(today, -1))} onClick={() => setDate(shiftDate(today, -1))}>{COPY.yesterday}</button>
        <div className="flex items-center gap-1 rounded-xl border-2 border-neutral-300 bg-white">
          <button type="button" aria-label="Previous day" className="flex size-10 items-center justify-center" onClick={() => setDate(shiftDate(date, -1))}><ChevronLeft className="size-5" /></button>
          <span className="min-w-32 text-center text-lg font-black">{dayLabel(date)}</span>
          <button type="button" aria-label="Next day" className="flex size-10 items-center justify-center disabled:opacity-30" disabled={date >= today} onClick={() => setDate(shiftDate(date, 1))}><ChevronRight className="size-5" /></button>
        </div>
        <label className="flex h-11 items-center gap-2 rounded-xl border-2 border-neutral-300 bg-white px-3">
          <CalendarDays className="size-5" aria-hidden />
          <input type="date" aria-label={COPY.pickDate} value={date} max={today} onChange={(e) => e.target.value && setDate(e.target.value)} className="bg-transparent text-base" />
        </label>
        <button type="button" aria-label={COPY.refresh} onClick={() => load(date)} className="ml-auto flex size-11 items-center justify-center rounded-xl border-2 border-neutral-300 bg-white">
          <RefreshCw className={`size-5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </nav>

      {error && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{error}</p>}
      {!day && !error && <p className="text-neutral-500">{COPY.loading}</p>}

      {day && s && (
        <>
          <section className="rounded-xl border border-neutral-300 bg-white px-4 py-3">
            <p className={`text-xl font-black ${s.problems ? 'text-red-700' : 'text-green-800'}`}>{COPY.problems(s.problems)}</p>
            <ProblemList items={problemsOf(day)} />
            <table className="mt-2 w-full text-base">
              <tbody>
                <LedgerRow label={COPY.cash} amount={COPY.cashSales(usd(cashSales))}
                  result={!s.cash.shifts ? '—' : s.cash.differenceUsd < 0 ? COPY.cashShort(usd(-s.cash.differenceUsd)) : s.cash.differenceUsd > 0 ? COPY.cashOver(usd(s.cash.differenceUsd)) : s.cash.open ? COPY.stillOpen(s.cash.open) : COPY.cashBalanced}
                  tone={s.cash.shiftsOff ? 'text-red-700' : s.cash.open ? 'text-neutral-700' : 'text-green-800'} />
                <LedgerRow label={COPY.card} amount={`${usd(s.card.total)} · ${s.card.tickets}`} result={COPY.toVerify} tone="text-neutral-700" />
                <LedgerRow label={COPY.qr} amount={`${usd(s.qr.total)} · ${s.qr.tickets}`}
                  result={s.qr.noMoney ? COPY.qrNoMoney(s.qr.noMoney) : s.qr.notUploaded ? COPY.qrNotUploaded(s.qr.notUploaded) : COPY.qrMatched(s.qr.matched, s.qr.tickets)}
                  tone={s.qr.noMoney ? 'text-red-700' : s.qr.notUploaded ? 'text-neutral-700' : 'text-green-800'} />
                <LedgerRow label={COPY.bankNoTicket} amount={s.bank.noTicket ? usd(s.bank.noTicketUsd) : ''}
                  result={s.bank.rungAsOther ? COPY.rungAsOther(s.bank.rungAsOther) : s.bank.noTicket ? COPY.bankSome(s.bank.noTicket) : COPY.bankNone}
                  tone={s.bank.noTicket || s.bank.rungAsOther ? 'text-amber-800' : 'text-neutral-700'} />
              </tbody>
            </table>
          </section>

          <p className="text-sm text-neutral-700">
            {day.bankCoverage.first && day.bankCoverage.last ? COPY.coverage(day.bankCoverage.first, day.bankCoverage.last) : COPY.noCoverage}
          </p>

          <section className="space-y-3">
            {day.shifts.length === 0 && <p className="text-neutral-500">{COPY.noShifts}</p>}
            {day.shifts.map((sh) => <ShiftCard key={sh.sessionId ?? 'none'} shift={sh} />)}
          </section>

          {day.bankOnly.length > 0 && (
            <section className="rounded-xl border border-neutral-300 border-l-[6px] border-l-amber-600 bg-white">
              <h2 className="px-4 pt-4 text-xl font-black">{COPY.bankNoTicket}</h2>
              <table className="mt-1 w-full text-base">
                <tbody>
                  {day.bankOnly.map((b, i) => (
                    <tr key={b.depositId ?? i} className="border-t border-neutral-200">
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums">{b.time}</td>
                      <td className="py-3 pr-3 text-right text-lg font-bold tabular-nums">{money(b.amount, b.currency)}</td>
                      <td className="py-3 pr-4">
                        <Pill tone={b.status === 'large' ? 'bg-purple-100 text-purple-800' : 'bg-amber-100 text-amber-900'}>{b.status === 'large' ? COPY.large : COPY.bankOnly}</Pill>
                        <span className="ml-2 text-sm text-neutral-700">{b.status === 'large' ? COPY.bankLargeHint : COPY.bankOnlyHint}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </main>
  );
}
