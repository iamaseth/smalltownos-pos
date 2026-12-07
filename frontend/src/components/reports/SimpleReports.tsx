'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import { CalendarCheck, CalendarDays, ChevronLeft, ChevronRight, Lock, LockOpen, Moon, Printer, Search, Send, Sun, TriangleAlert } from 'lucide-react';
import api from '@/lib/api';
import { usd, khr, type ReportAdjustmentRow, type ReportDiscountRow, type ReportOrderRow, type ReportPaymentRow, type ReportQtyRow, type ReportRefundRow, type ReportSales, type ReportVoidRow } from '@print/shift-report-text';
import { adjustmentRows, discountRows, itemsSoldRows, paymentsRows, refundRows, splitAdjustments, ticketsRows, voidRows, type ReceiptRow } from '@print/cashier-receipt';
import { printReceiptRows, printReportReceipt, sendReportTelegram } from '@/lib/printer/shift-report-print';
import { OrderList } from './OrderList';
import { CashCloseModal } from '@/components/dashboard/CashCloseModal';
import { useCashClose } from '@/hooks/useCashClose';
import { useCashSession } from '@/hooks/useCashSession';
import { tenantCan } from '@/lib/permissions';
import { useAuthStore } from '@/store/auth';
import { clock } from './DayReports';

type Period = 'today' | 'week' | 'month';
type Tab = 'summary' | 'items' | 'tickets' | 'payments' | 'voids' | 'refunds' | 'deleted' | 'free' | 'discounts';

interface Shift { id: number; cashier: string; openedAt: string; closedAt: string | null; open: boolean; part: 'day' | 'night'; varianceUsdCents?: number | null; varianceKhrRiel?: number | null; varianceCombinedCents?: number | null }
interface CashierReport {
  timezone: string; startDate: string; endDate: string; sessionId: number | null;
  shifts: Shift[];
  days: { date: string; orders: number; netCents: number }[];
  sales: ReportSales;
  payments: ReportPaymentRow[];
  items: ReportQtyRow[];
  tickets: ReportOrderRow[];
  unpaid: { count: number; totalCents: number; labels: string[] };
  adjustments?: ReportAdjustmentRow[];
  voids?: ReportVoidRow[];
  refunds?: ReportRefundRow[];
  discounts?: ReportDiscountRow[];
  cash: { openingUsdCents: number; expectedUsdCents: number; countedUsdCents: number | null; differenceUsdCents: number | null; openingKhrRiel: number; expectedKhrRiel: number; countedKhrRiel: number | null; differenceKhrRiel: number | null; differenceCombinedCents?: number | null; shiftsCounted: number; shiftsTotal: number };
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const todayIso = () => iso(new Date());

function rangeFor(period: Period, anchor: string): [string, string] {
  const a = parse(anchor);
  if (period === 'today') return [anchor, anchor];
  if (period === 'week') {
    const monday = new Date(a.getFullYear(), a.getMonth(), a.getDate() - ((a.getDay() + 6) % 7));
    return [iso(monday), iso(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6))];
  }
  return [iso(new Date(a.getFullYear(), a.getMonth(), 1)), iso(new Date(a.getFullYear(), a.getMonth() + 1, 0))];
}

function step(period: Period, anchor: string, dir: 1 | -1): string {
  const a = parse(anchor);
  if (period === 'today') return iso(new Date(a.getFullYear(), a.getMonth(), a.getDate() + dir));
  if (period === 'week') return iso(new Date(a.getFullYear(), a.getMonth(), a.getDate() + 7 * dir));
  return iso(new Date(a.getFullYear(), a.getMonth() + dir, 1));
}

function rangeLabel(period: Period, start: string, end: string): string {
  const s = parse(start);
  if (period === 'today') return s.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  if (period === 'month') return s.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const e = parse(end);
  return `${s.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} – ${e.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`;
}

const PERIODS: { key: Period; label: string; color: string; soft: string; ink: string }[] = [
  { key: 'today', label: 'TODAY', color: '#185FA5', soft: '#E6F1FB', ink: '#0C447C' },
  { key: 'week', label: 'WEEK', color: '#3B6D11', soft: '#EAF3DE', ink: '#27500A' },
  { key: 'month', label: 'MONTH', color: '#BA7517', soft: '#FAEEDA', ink: '#633806' },
];
const PART = {
  day: { color: '#BA7517', soft: '#FAEEDA', ink: '#633806', label: 'Day', Icon: Sun },
  night: { color: '#534AB7', soft: '#EEEDFE', ink: '#3C3489', label: 'Night', Icon: Moon },
};
const ALL = { color: '#3B6D11', soft: '#EAF3DE', ink: '#27500A' };
const TABS: { key: Tab; label: string }[] = [
  { key: 'summary', label: 'Summary' }, { key: 'items', label: 'Items sold' }, { key: 'tickets', label: 'Tickets' }, { key: 'payments', label: 'Payments' },
  { key: 'voids', label: 'Voids' }, { key: 'refunds', label: 'Refunds' }, { key: 'deleted', label: 'Deleted' }, { key: 'free', label: 'Free' }, { key: 'discounts', label: 'Discounts' },
];

const card = 'rounded-2xl bg-muted/60 p-4';
const rowCls = 'flex items-baseline justify-between gap-3 border-b border-border py-2.5 text-base';


/** Under this, dollars and riel together count as matched (riel rounding). */
const MATCH_CENTS = 50;

/** The one difference that matters: dollars and riel added together. */
function CountNote({ shift }: { shift: Shift }) {
  if (shift.varianceUsdCents == null) return null;
  const total = shift.varianceCombinedCents ?? shift.varianceUsdCents;
  if (Math.abs(total) < MATCH_CENTS) return <span className="text-green-800 dark:text-green-300"> · {WORDS.matched}</span>;
  return <span className="text-red-700 dark:text-red-300"> · {total < 0 ? WORDS.short : WORDS.over} {usd(Math.abs(total))}</span>;
}

const WORDS = {
  matched: 'matched',
  short: 'short',
  over: 'over',
  balanced: 'Balanced',
  swapped: (usdText: string, khrText: string) => `Dollars ${usdText} · riel ${khrText}: money changed between dollars and riel, nothing missing`,
  split: (usdText: string, khrText: string) => `Dollars ${usdText} · riel ${khrText}`,
};

/** Simple reports for cashiers: one day, week or month, by shift, with print and Telegram. */
export function SimpleReports({ canTelegram }: { canTelegram: boolean }) {
  const [period, setPeriod] = useState<Period>('today');
  const [anchor, setAnchor] = useState(todayIso);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('summary');
  const [itemSearch, setItemSearch] = useState('');
  const [busy, setBusy] = useState<'print' | 'tg' | null>(null);
  const [state, setState] = useState<{ key: string; data: CashierReport | null; error: string | null } | null>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const currentTenant = useAuthStore((st) => st.currentTenant);
  const canOpen = tenantCan(currentTenant, 'cash.shifts.open');
  const canClose = tenantCan(currentTenant, 'cash.shifts.close');
  const register = useCashSession();
  const dayClose = useCashClose();
  const [start, end] = rangeFor(period, anchor);
  const shiftForQuery = period === 'today' ? sessionId : null;
  const key = `${start}|${end}|${shiftForQuery ?? 'all'}`;

  useEffect(() => {
    let cancelled = false;
    api.get('/reports/cashier', { params: { start_date: start, end_date: end, ...(shiftForQuery != null && { session_id: shiftForQuery }) } })
      .then(({ data }) => { if (!cancelled) setState({ key, data, error: null }); })
      .catch((error) => { if (!cancelled) setState({ key, data: null, error: error?.response?.data?.error || 'Could not load the report' }); });
    return () => { cancelled = true; };
  }, [key, start, end, shiftForQuery]);

  const data = state?.key === key ? state.data : null;
  const loading = state?.key !== key;
  const tz = data?.timezone ?? 'Asia/Phnom_Penh';
  const pay = (match: RegExp) => (data?.payments ?? []).filter((p) => match.test(p.label));
  const sumPay = (rows: ReportPaymentRow[]) => rows.reduce((a, p) => ({ usd: a.usd + p.usdCents, khr: a.khr + p.khrRiel, n: a.n + p.count }), { usd: 0, khr: 0, n: 0 });
  const cash = sumPay(pay(/^cash/i));
  const qr = sumPay(pay(/aba|acleda|khqr|qr/i));
  const cardPay = sumPay(pay(/card/i));
  const other = sumPay((data?.payments ?? []).filter((p) => !/^cash|aba|acleda|khqr|qr|card/i.test(p.label)));
  const items = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    return (data?.items ?? []).filter((i) => !q || i.label.toLowerCase().includes(q));
  }, [data, itemSearch]);

  const choosePeriod = (p: Period) => { setPeriod(p); setSessionId(null); };
  const move = (dir: 1 | -1) => { setAnchor(step(period, anchor, dir)); setSessionId(null); };
  const pickDate = (value: string) => { if (value) { setAnchor(value); setSessionId(null); } };

  const title = period === 'today'
    ? (sessionId != null ? `Shift #${sessionId}` : `Day ${start}`)
    : `${period === 'week' ? 'Week' : 'Month'} ${start} to ${end}`;

  const adjustments = splitAdjustments(data?.adjustments ?? []);
  /** "Day · bobo · 25 Nov", "Wed 25 Nov (all day)" or "Week 16 – 22 Nov": what this print covers. */
  const scope = (() => {
    if (period !== 'today') return rangeLabel(period, start, end);
    const s = sessionId != null ? data?.shifts.find((x) => x.id === sessionId) : null;
    const day = parse(start).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return s ? `${PART[s.part].label} · ${s.cashier} · ${day}` : `${day} · all day`;
  })();

  const print = async () => {
    if (!data) return;
    setBusy('print');
    try {
      const stamp = new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      const biz = currentTenant?.business_name || 'BackStreet';
      let rows: ReceiptRow[] | null = null;
      if (tab === 'items') rows = itemsSoldRows(biz, scope, items, stamp);
      else if (tab === 'tickets') rows = ticketsRows(biz, scope, data.tickets, tz, stamp);
      else if (tab === 'payments') rows = paymentsRows(biz, scope, data.payments, stamp);
      else if (tab === 'voids') rows = voidRows(biz, scope, data.voids ?? [], tz, stamp);
      else if (tab === 'refunds') rows = refundRows(biz, scope, data.refunds ?? [], tz, stamp);
      else if (tab === 'deleted') rows = adjustmentRows(biz, scope, 'deleted', adjustments.deleted, tz, stamp);
      else if (tab === 'free') rows = adjustmentRows(biz, scope, 'free', adjustments.free, tz, stamp);
      else if (tab === 'discounts') rows = discountRows(biz, scope, data.discounts ?? [], tz, stamp);
      if (rows) await printReceiptRows(`${TABS.find((t) => t.key === tab)?.label ?? 'Report'} ${scope}`, rows);
      else if (period === 'today') await printReportReceipt(sessionId != null ? { kind: 'shift', sessionId } : { kind: 'daily', date: start });
      else {
        await printReceiptRows(title, [
          { kind: 'title', left: biz.toUpperCase() },
          { kind: 'heading', left: period === 'week' ? 'WEEK REPORT' : 'MONTH REPORT' },
          { kind: 'sub', left: scope },
          { kind: 'rule', left: '' },
          { kind: 'big', left: 'SALES', right: usd(data.sales.netCents) },
          { kind: 'line', left: 'Orders', right: String(data.sales.orders) },
          ...(data.sales.discountCents ? [{ kind: 'line' as const, left: 'Discounts', right: usd(-data.sales.discountCents) }] : []),
          ...(data.sales.refundCents ? [{ kind: 'line' as const, left: 'Refunds', right: usd(-data.sales.refundCents) }] : []),
          { kind: 'rule', left: '' },
          { kind: 'section', left: 'HOW CUSTOMERS PAID' },
          ...data.payments.map((p) => ({ kind: 'line' as const, left: `${p.label} (${p.count})`, right: p.khrRiel ? `${usd(p.usdCents)} + ${khr(p.khrRiel)}` : usd(p.usdCents) })),
          { kind: 'rule', left: '' },
          { kind: 'section', left: 'DAYS' },
          ...data.days.filter((d) => d.orders > 0).map((d) => ({ kind: 'line' as const, left: `${parse(d.date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} (${d.orders})`, right: usd(d.netCents) })),
          { kind: 'rule', left: '' },
          { kind: 'line', left: `Deleted (${data.sales.voidCount})`, right: usd(data.sales.voidCents) },
          { kind: 'line', left: `Free (${data.sales.compCount})`, right: usd(data.sales.compCents) },
          { kind: 'footer', left: `Printed ${stamp}` },
        ]);
      }
      toast.success('Sent to the receipt printer');
    } catch (error) {
      toast.error((error as Error)?.message || 'Could not print');
    } finally { setBusy(null); }
  };

  const telegram = async () => {
    setBusy('tg');
    try {
      const r = await sendReportTelegram(sessionId != null ? { kind: 'shift', sessionId } : { kind: 'daily', date: start });
      if (r.failed) toast.error(`Telegram: ${r.sent} sent, ${r.failed} failed`);
      else toast.success(r.pending ? `Telegram: ${r.sent} sent, ${r.pending} waiting` : `Sent to Telegram (${r.sent})`);
    } catch (error) {
      toast.error((error as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not send to Telegram');
    } finally { setBusy(null); }
  };

  /** Re-check the live shift, then go straight to the open / hand-over / close screen and come back here. */
  const goCash = async (entry: 'open' | 'close') => {
    const result = await register.refresh();
    if (result.status !== 'ok') return;
    if (result.error) { toast.error(result.error); return; }
    if (entry === 'open' && result.session) { toast('A shift is already open'); return; }
    if (entry !== 'open' && !result.session) { toast('No shift is open any more'); return; }
    router.push(`/cash?go=${entry}&from=reports`);
  };

  const bigBox = (label: string, v: { usd: number; khr: number; n: number }) => (
    <div className={card}>
      <p className="text-sm font-semibold text-muted-foreground">{label}</p>
      <p className="mt-1 text-3xl font-black tabular-nums text-foreground">{usd(v.usd)}</p>
      <p className="text-sm font-semibold text-muted-foreground">{v.n} payment{v.n === 1 ? '' : 's'}{v.khr ? ` · ${khr(v.khr)}` : ''}</p>
    </div>
  );

  const isToday = period === 'today' && anchor === todayIso();
  const shifts = period === 'today' ? (data?.shifts ?? []) : [];
  const showShiftRow = period === 'today' && (shifts.length > 0 || isToday);
  const noShiftTickets = shifts.length > 0 ? (data?.tickets ?? []).filter((t) => t.shiftId == null) : [];

  return (
    <div className="space-y-4" data-testid="simple-reports">
      {showShiftRow && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-stretch gap-2" role="group" aria-label="Shifts">
            {shifts.map((s) => {
              const tone = PART[s.part];
              const on = sessionId === s.id;
              const live = isToday && register.session?.id === s.id;
              return (
                <div key={s.id} style={{ borderColor: tone.color, backgroundColor: on || live ? tone.soft : undefined }}
                  className={`flex items-center gap-1.5 rounded-xl border-2 p-1 ${on || live ? '' : 'bg-card'} ${on ? 'ring-2 ring-foreground ring-offset-2 ring-offset-background' : ''}`}>
                  <button type="button" aria-pressed={on} onClick={() => setSessionId(s.id)} style={{ color: tone.ink }}
                    className="flex min-w-32 flex-col items-start rounded-lg px-2 py-1 text-start">
                    <span className="flex items-center gap-1.5 text-base font-black"><tone.Icon size={16} />{tone.label} · {s.cashier}</span>
                    <span className="text-xs font-semibold">
                      {clock(s.openedAt, tz)} – {s.open ? 'open now' : clock(s.closedAt, tz)}
                      {!s.open && <CountNote shift={s} />}
                    </span>
                  </button>
                  {live && canClose && (
                    <>
                      <button type="button" onClick={() => { void goCash('close'); }}
                        className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-amber-700 px-3 text-sm font-bold text-white hover:bg-amber-800">
                        <Lock className="size-4" aria-hidden /> Close shift
                      </button>
                    </>
                  )}
                </div>
              );
            })}
            {isToday && !register.loading && !register.session && canOpen && (
              <button type="button" onClick={() => { void goCash('open'); }}
                className="inline-flex items-center gap-2 rounded-xl border-2 border-dashed border-green-700 bg-card px-4 text-base font-black text-green-800 hover:bg-green-50 dark:text-green-300 dark:hover:bg-green-950">
                <LockOpen className="size-5" aria-hidden /> Open shift
              </button>
            )}
            {shifts.length > 0 && (
              <div style={{ borderColor: ALL.color, backgroundColor: sessionId === null ? ALL.soft : undefined }}
                className={`flex items-center gap-1.5 rounded-xl border-2 p-1 ${sessionId === null ? 'ring-2 ring-foreground ring-offset-2 ring-offset-background' : 'bg-card'}`}>
                <button type="button" aria-pressed={sessionId === null} onClick={() => setSessionId(null)} style={{ color: ALL.ink }}
                  className="flex min-w-24 flex-col items-start rounded-lg px-2 py-1 text-start">
                  <span className="text-base font-black">All day</span>
                  <span className="text-xs font-semibold">{shifts.length} shift{shifts.length === 1 ? '' : 's'}</span>
                </button>
                {isToday && !register.loading && !register.session && (
                  <button type="button" onClick={dayClose.openCloseModal}
                    className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-blue-700 px-3 text-sm font-bold text-white hover:bg-blue-800">
                    <CalendarCheck className="size-4" aria-hidden /> Close day
                  </button>
                )}
              </div>
            )}
          </div>
          {sessionId === null && noShiftTickets.length > 0 && (
            <p className="flex items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm font-semibold text-red-800 dark:bg-red-950 dark:text-red-200">
              <TriangleAlert className="size-4 shrink-0" aria-hidden />
              {noShiftTickets.length} order{noShiftTickets.length === 1 ? '' : 's'} taken without a shift ({usd(noShiftTickets.reduce((a, t) => a + t.totalCents, 0))})
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2" role="group" aria-label="Period">
          {PERIODS.map((p) => (
            <button key={p.key} type="button" aria-pressed={period === p.key} onClick={() => choosePeriod(p.key)}
              style={{ borderColor: p.color, backgroundColor: period === p.key ? p.color : p.soft, color: period === p.key ? '#ffffff' : p.ink }}
              className="h-11 rounded-xl border-2 px-5 text-sm font-black tracking-wide">{p.label}</button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Previous" onClick={() => move(-1)} className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-border bg-card hover:bg-muted"><ChevronLeft size={22} /></button>
          <span className="min-w-40 text-center text-lg font-black text-foreground" data-testid="report-range">{rangeLabel(period, start, end)}</span>
          <button type="button" aria-label="Next" disabled={end >= todayIso() && period === 'today'} onClick={() => move(1)} className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-border bg-card hover:bg-muted disabled:opacity-40"><ChevronRight size={22} /></button>
          <span className="relative">
            <button type="button" aria-label="Pick a date" onClick={() => { try { dateInput.current?.showPicker(); } catch { dateInput.current?.focus(); } }}
              className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-border bg-card hover:bg-muted"><CalendarDays size={22} /></button>
            <input ref={dateInput} type="date" aria-label="Date" value={anchor} max={todayIso()} onChange={(e) => pickDate(e.target.value)}
              className="pointer-events-none absolute inset-0 opacity-0" tabIndex={-1} />
          </span>
        </div>
      </div>

      {loading ? (
        <div className={`${card} h-40 animate-pulse`} role="status" aria-live="polite"><span className="sr-only">Loading</span></div>
      ) : !data ? (
        <div className={`${card} text-center text-base font-semibold text-muted-foreground`}>{state?.error}</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className={`${card} col-span-2`}>
              <p className="text-sm font-semibold text-muted-foreground">Total sales</p>
              <p className="mt-1 text-5xl font-black tabular-nums text-foreground" data-testid="report-total">{usd(data.sales.netCents)}</p>
              <p className="text-sm font-semibold text-muted-foreground">{data.sales.orders} orders{data.unpaid.count ? ` · ${data.unpaid.count} open` : ''}</p>
            </div>
            {bigBox('Cash', cash)}
            {bigBox('ACLEDA / QR', qr)}
            {bigBox('Card', cardPay)}
            {other.n > 0 && bigBox('Other', other)}
          </div>

          <div className="flex gap-1 overflow-x-auto border-b-2 border-border" role="tablist">
            {TABS.filter((t) => t.key !== 'refunds' || tenantCan(currentTenant, 'refunds.view')).map((t) => (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                className={`-mb-0.5 whitespace-nowrap border-b-4 px-5 py-2.5 text-base font-bold ${tab === t.key ? 'border-foreground text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>{t.label}</button>
            ))}
          </div>

          {tab === 'summary' && (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="max-w-lg">
                <div className={rowCls}><span>Opening float</span><span className="font-bold tabular-nums">{usd(data.cash.openingUsdCents)}{data.cash.openingKhrRiel ? ` + ${khr(data.cash.openingKhrRiel)}` : ''}</span></div>
                <div className={rowCls}><span>Cash expected</span><span className="font-bold tabular-nums">{usd(data.cash.expectedUsdCents)}{data.cash.expectedKhrRiel ? ` + ${khr(data.cash.expectedKhrRiel)}` : ''}</span></div>
                <div className={rowCls}><span>Cash counted</span><span className="font-bold tabular-nums">{data.cash.countedUsdCents == null ? 'not counted yet' : `${usd(data.cash.countedUsdCents)}${data.cash.countedKhrRiel ? ` + ${khr(data.cash.countedKhrRiel)}` : ''}`}</span></div>
                <div className={`${rowCls} text-lg font-black`}>
                  <span>Difference</span>
                  {(() => {
                    const d = data.cash.differenceUsdCents == null ? null : (data.cash.differenceCombinedCents ?? data.cash.differenceUsdCents);
                    const fine = d != null && Math.abs(d) < MATCH_CENTS;
                    return (
                      <span className={`tabular-nums ${d == null ? 'text-muted-foreground' : fine ? 'text-emerald-700' : d < 0 ? 'text-red-600' : 'text-amber-700'}`}>
                        {d == null ? '—' : fine ? WORDS.balanced : `${d > 0 ? '+' : ''}${usd(d)}`}
                      </span>
                    );
                  })()}
                </div>
                {data.cash.differenceKhrRiel ? (
                  <p className="pt-1 text-sm text-muted-foreground">
                    {(Math.abs((data.cash.differenceCombinedCents ?? 0)) < MATCH_CENTS ? WORDS.swapped : WORDS.split)(
                      `${(data.cash.differenceUsdCents ?? 0) > 0 ? '+' : ''}${usd(data.cash.differenceUsdCents ?? 0)}`,
                      `${data.cash.differenceKhrRiel > 0 ? '+' : ''}${khr(data.cash.differenceKhrRiel)}`,
                    )}
                  </p>
                ) : null}
                {data.cash.shiftsTotal > 1 && data.cash.shiftsCounted < data.cash.shiftsTotal && (
                  <p className="pt-1 text-sm text-muted-foreground">{data.cash.shiftsCounted} of {data.cash.shiftsTotal} shifts counted</p>
                )}
                <div className="flex justify-between gap-3 py-2.5 text-sm text-muted-foreground">
                  <span>Refunds · Discounts · Voids</span>
                  <span className="tabular-nums">{usd(data.sales.refundCents)} · {usd(data.sales.discountCents)} · {(data.voids ?? []).length}</span>
                </div>
              </div>
              {data.days.length > 0 && (
                <div>
                  <p className="mb-1 text-sm font-bold uppercase tracking-wide text-muted-foreground">Days</p>
                  {data.days.map((d) => (
                    <button key={d.date} type="button" onClick={() => { setPeriod('today'); setAnchor(d.date); setSessionId(null); }}
                      className="flex w-full justify-between border-b border-border py-2 text-start text-base hover:bg-muted">
                      <span>{parse(d.date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} <span className="text-sm text-muted-foreground">· {d.orders} orders</span></span>
                      <span className="font-bold tabular-nums">{usd(d.netCents)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'items' && (
            <div className="max-w-2xl">
              <label className="relative mb-2 block max-w-sm">
                <Search size={18} className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <input value={itemSearch} onChange={(e) => setItemSearch(e.target.value)} placeholder="Search items"
                  className="h-11 w-full rounded-xl border-2 border-border bg-card ps-10 pe-3 text-base" />
              </label>
              <table className="w-full text-base">
                <thead><tr className="text-sm text-muted-foreground"><th className="py-2 text-start font-semibold">Item</th><th className="py-2 text-end font-semibold">Qty</th><th className="py-2 text-end font-semibold">Sales</th></tr></thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={i.label} className="border-t border-border"><td className="py-2">{i.label}</td><td className="py-2 text-end font-bold tabular-nums">{i.qty}</td><td className="py-2 text-end tabular-nums">{usd(i.netCents)}</td></tr>
                  ))}
                  {items.length === 0 && <tr><td colSpan={3} className="py-6 text-center text-muted-foreground">No items</td></tr>}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'tickets' && <OrderList orders={[...data.tickets].sort((a, b) => (a.status === b.status ? 0 : a.status === 'unpaid' ? -1 : 1))} tz={tz} />}

          {tab === 'payments' && (
            <div className="max-w-lg">
              {data.payments.map((p) => (
                <div key={p.label} className={rowCls}>
                  <span>{p.label} <span className="text-sm text-muted-foreground">· {p.count}</span></span>
                  <span className="font-bold tabular-nums">{usd(p.usdCents)}{p.khrRiel ? ` + ${khr(p.khrRiel)}` : ''}</span>
                </div>
              ))}
              {data.payments.length === 0 && <p className="py-6 text-center text-muted-foreground">No payments</p>}
              <div className={`${rowCls} text-lg font-black`}><span>Total</span><span className="tabular-nums">{usd(data.payments.reduce((n, p) => n + p.usdCents, 0))}</span></div>
            </div>
          )}

          {tab === 'voids' && (
            <div className="max-w-2xl" data-testid="report-voids">
              {(data.voids ?? []).map((v, i) => (
                <div key={`${v.at}-${i}`} className="border-b border-border py-2.5">
                  <div className="flex justify-between gap-3 text-base">
                    <span><span className="tabular-nums text-muted-foreground">{clock(v.at, tz)}</span> · <b>{v.label}</b> · {v.qty > 1 ? `${v.qty}× ` : ''}{v.product}</span>
                    <span className="font-bold tabular-nums">{usd(v.amountCents)}</span>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {v.kind === 'order' ? 'Whole order void' : 'Item void'} · by {v.requestedBy || '—'}{v.approvedBy ? ` · approved by ${v.approvedBy}` : ''}{v.reason ? ` · ${v.reason}` : ''}{v.note ? ` · ${v.note}` : ''}
                  </div>
                </div>
              ))}
              {(data.voids ?? []).length === 0 && <p className="py-6 text-center text-muted-foreground">No voids</p>}
              {(data.voids ?? []).length > 0 && (
                <div className={`${rowCls} text-lg font-black`}>
                  <span>Total voided</span>
                  <span className="tabular-nums">{usd((data.voids ?? []).reduce((n, v) => n + v.amountCents, 0))}</span>
                </div>
              )}
            </div>
          )}

          {tab === 'refunds' && (
            <div className="max-w-2xl" data-testid="report-refunds">
              {(data.refunds ?? []).map((r, i) => (
                <div key={`${r.billNumber}-${r.at}-${i}`} className="border-b border-border py-2.5">
                  <div className="flex justify-between gap-3 text-base">
                    <span><span className="tabular-nums text-muted-foreground">{clock(r.at, tz)}</span> · <b>{r.label}</b> · {r.product} · {r.billNumber}</span>
                    <span className="font-bold tabular-nums">{usd(r.amountCents)}</span>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {r.method} · by {r.requestedBy || '—'}{r.approvedBy ? ` · approved by ${r.approvedBy}` : ''}{r.reason ? ` · ${r.reason}` : ''}
                  </div>
                </div>
              ))}
              {(data.refunds ?? []).length === 0 && <p className="py-6 text-center text-muted-foreground">No refunds</p>}
              {(data.refunds ?? []).length > 0 && (
                <div className={`${rowCls} text-lg font-black`}>
                  <span>Total refunded</span>
                  <span className="tabular-nums">{usd((data.refunds ?? []).reduce((n, r) => n + r.amountCents, 0))}</span>
                </div>
              )}
            </div>
          )}

          {(tab === 'deleted' || tab === 'free') && (
            <div className="max-w-2xl">
              {(tab === 'deleted' ? adjustments.deleted : adjustments.free).map((a, i) => (
                <div key={`${a.at}-${i}`} className="border-b border-border py-2.5">
                  <div className="flex justify-between gap-3 text-base">
                    <span><span className="tabular-nums text-muted-foreground">{clock(a.at, tz)}</span> · <b>{a.label}</b> · {a.qty > 1 ? `${a.qty}× ` : ''}{a.product}</span>
                    <span className="font-bold tabular-nums">{usd(a.amountCents)}</span>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {tab === 'free' && a.reasonLabel ? `${a.reasonLabel} · ` : ''}asked by {a.requestedBy || '—'}{a.approvedBy ? ` · approved by ${a.approvedBy}` : ''}{a.note ? ` · ${a.note}` : ''}
                  </div>
                </div>
              ))}
              {(tab === 'deleted' ? adjustments.deleted : adjustments.free).length === 0 && (
                <p className="py-6 text-center text-muted-foreground">{tab === 'deleted' ? 'No removed items' : 'Nothing given free'}</p>
              )}
              {(tab === 'deleted' ? adjustments.deleted : adjustments.free).length > 0 && (
                <div className={`${rowCls} text-lg font-black`}>
                  <span>Total</span>
                  <span className="tabular-nums">{usd((tab === 'deleted' ? adjustments.deleted : adjustments.free).reduce((n, a) => n + a.amountCents, 0))}</span>
                </div>
              )}
            </div>
          )}

          {tab === 'discounts' && (
            <div className="max-w-2xl" data-testid="report-discounts">
              {(data.discounts ?? []).map((d, i) => (
                <div key={`${d.at}-${i}`} className="border-b border-border py-2.5">
                  <div className="flex justify-between gap-3 text-base">
                    <span><span className="tabular-nums text-muted-foreground">{clock(d.at, tz)}</span> · <b>{d.label}</b> · {d.what}</span>
                    <span className="font-bold tabular-nums">−{usd(d.amountCents)}</span>
                  </div>
                  <div className="text-sm text-muted-foreground">
                    by {d.requestedBy || '—'} · {d.kind === 'coupon' ? 'paper coupon' : d.approvedBy
                      ? <>approved with <b className="text-foreground">{d.approvedBy}</b>&apos;s PIN{d.self ? <span className="font-bold text-amber-700"> (own sale)</span> : null}</>
                      : <span className="text-red-700">no PIN</span>}
                  </div>
                </div>
              ))}
              {(data.discounts ?? []).length === 0 && <p className="py-6 text-center text-muted-foreground">No discounts</p>}
            </div>
          )}

          <div className="flex flex-wrap gap-3 pt-2">
            <button type="button" disabled={busy !== null} onClick={print}
              style={{ backgroundColor: '#185FA5', color: '#ffffff' }}
              className="flex h-14 items-center gap-2 rounded-xl px-7 text-lg font-black disabled:opacity-50"><Printer size={22} />{busy === 'print' ? 'Printing…' : tab === 'summary' ? 'PRINT' : `PRINT ${TABS.find((t) => t.key === tab)?.label.toUpperCase()}`}</button>
            {canTelegram && period === 'today' && (
              <button type="button" disabled={busy !== null} onClick={telegram}
                style={{ backgroundColor: '#3B6D11', color: '#ffffff' }}
                className="flex h-14 items-center gap-2 rounded-xl px-7 text-lg font-black disabled:opacity-50"><Send size={22} />{busy === 'tg' ? 'Sending…' : 'TELEGRAM'}</button>
            )}
          </div>
        </>
      )}
      <CashCloseModal model={dayClose} />
    </div>
  );
}
