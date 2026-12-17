'use client';

/**
 * BackStreet Riverside Staff pay mini app (Ly, Thida): who is still owed wages, oldest first; pay
 * part of the wages owed for a month or give an advance, from the drawer, ABA or ACLEDA; and each
 * person's payments. From the drawer it is also a pay-out of the open shift, so the drawer count still
 * adds up. Salaries are entered by the owner on the till (Staff → Pay); they are not changed here.
 * No limit on advances: Ly or Thida decide.
 */
import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';

interface OwedMonth { month: string; dueOn: string; daysLate: number; salaryCents: number; paidCents: number; advancesCents: number; owedCents: number; partFrom?: string; daysWorked?: number; daysInMonth?: number }
interface OwedPerson { userId: string; name: string; salaryCents: number; payDay: number; startDate?: string | null; months: OwedMonth[]; owedCents: number; oldestDaysLate: number; advancesThisMonthCents: number; upToDate: boolean }
interface OwedPage { today: string; month: string; totalOwedCents: number; people: OwedPerson[] }
interface HistoryItem { on: string; kind: 'wages' | 'advance' | 'month_paid'; month: string | null; amountCents: number; source: string; by: string | null; note: string | null }

const usd = (c: number) => `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toFixed(Math.abs(c) % 100 ? 2 : 0)}`;
const monthName = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, 15)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' }); };
const KM_MONTH = ['មករា','កុម្ភៈ','មីនា','មេសា','ឧសភា','មិថុនា','កក្កដា','សីហា','កញ្ញា','តុលា','វិច្ឆិកា','ធ្នូ'];
const kmMonth = (m: string) => KM_MONTH[Number(m.split('-')[1]) - 1] ?? '';
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const SOURCES = [['drawer', 'Till drawer'], ['cash', 'Safe / other cash'], ['aba', 'ABA'], ['acleda', 'ACLEDA']] as const;
const SOURCE_NAME: Record<string, string> = { drawer: 'drawer', aba: 'ABA', acleda: 'ACLEDA', cash: 'cash', qr: 'QR', parts: 'in parts' };
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';

export function StaffPayOwed() {
  const [page, setPage] = useState<OwedPage | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [paying, setPaying] = useState<OwedPerson | null>(null);
  const [history, setHistory] = useState<{ person: OwedPerson; items: HistoryItem[] } | null>(null);
  const [paidOpen, setPaidOpen] = useState(false);

  const load = useCallback(() => {
    api.get<OwedPage>('/staff-pay/owed').then(({ data }) => { setPage(data); setErr(null); }).catch((e) => setErr(errText(e)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const openHistory = (p: OwedPerson) => {
    api.get<{ items: HistoryItem[] }>(`/staff-pay/history/${p.userId}`).then(({ data }) => setHistory({ person: p, items: data.items })).catch((e) => setErr(errText(e)));
  };

  if (err && !page) return <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>;
  if (!page) return <p className="p-3 text-sm text-neutral-500">Loading…</p>;

  // The month being paid now: the latest month anyone is owed for, or last month when everyone is paid.
  const prevMonth = (() => { const [y, m] = page.month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const owedMonths = page.people.flatMap((p) => p.months.filter((m) => m.owedCents > 0).map((m) => m.month));
  const payMonth = owedMonths.length ? owedMonths.sort().at(-1)! : prevMonth;
  const monthOf = (p: OwedPerson) => p.months.find((m) => m.month === payMonth);
  /** Earlier months still unpaid (October when November is being paid…): they stay on the list until paid. */
  const olderOwed = (p: OwedPerson) => p.months.filter((m) => m.month < payMonth && m.owedCents > 0);
  const hasOlder = (p: OwedPerson) => olderOwed(p).length > 0;
  const notPaid = page.people.filter((p) => { const m = monthOf(p); return hasOlder(p) || (m && m.owedCents > 0 && m.paidCents + m.advancesCents === 0); });
  const part = page.people.filter((p) => { const m = monthOf(p); return !hasOlder(p) && m && m.owedCents > 0 && m.paidCents + m.advancesCents > 0; });
  /** Started after the month being paid: no wages for it (shown apart, not as "paid"). */
  const notStarted = page.people.filter((p) => !hasOlder(p) && !!p.startDate && p.startDate.slice(0, 7) > payMonth);
  const paid = page.people.filter((p) => !hasOlder(p) && !notStarted.includes(p) && (!monthOf(p) || (monthOf(p)!.owedCents <= 0)));
  const advances = page.people.filter((p) => p.advancesThisMonthCents > 0);
  const monthOwed = page.people.reduce((sum, p) => sum + Math.max(0, monthOf(p)?.owedCents ?? 0), 0);
  const [showPaid, setShowPaid] = [paidOpen, setPaidOpen];

  const row = (p: OwedPerson, tone: 'red' | 'amber') => {
    const m = monthOf(p);
    const got = m ? m.paidCents + m.advancesCents : 0;
    const nothingThisMonth = !m || m.owedCents <= 0;
    return (
      <li key={p.userId} className="flex items-center gap-3 p-3">
        <button type="button" onClick={() => openHistory(p)} className="min-w-0 flex-1 text-left">
          <p className="font-semibold">{p.name}</p>
          <p className={`text-xs ${tone === 'red' ? 'text-red-700' : 'text-amber-800'}`}>
            {nothingThisMonth ? `${monthName(payMonth)}: paid ✓` : got === 0 ? `Nothing paid for ${monthName(payMonth)} · មិនទាន់បើក` : `${monthName(payMonth)}: paid ${usd(got)} of ${usd(m?.salaryCents ?? 0)} · បើកខ្លះ`}
            {m && m.daysLate > 0 ? ` · ${m.daysLate} days late` : ''}
          </p>
          {m?.partFrom && <p className="text-xs text-neutral-600">Started {day(m.partFrom)}: {m.daysWorked} of {m.daysInMonth} days</p>}
          {olderOwed(p).map((o) => (
            <p key={o.month} className="text-xs font-bold text-red-700">Also {monthName(o.month)}: {usd(o.owedCents)} not paid · {o.daysLate} days late</p>
          ))}
        </button>
        <span className={`text-right text-lg font-bold tabular-nums ${tone === 'red' ? 'text-red-700' : 'text-amber-800'}`}>
          {usd(hasOlder(p) ? p.owedCents : (m?.owedCents ?? p.owedCents))}<span className="block text-[11px] font-normal text-neutral-500">{hasOlder(p) ? 'left in total' : `left for ${monthName(payMonth)}`}</span>
        </span>
        <button type="button" onClick={() => setPaying(p)} className="h-10 shrink-0 rounded-xl bg-teal-700 px-3 text-sm font-semibold text-white">Pay</button>
      </li>
    );
  };

  return (
    <section aria-label="Staff pay" className="space-y-3">
      <div className={`rounded-2xl p-4 ${page.totalOwedCents > 0 ? 'bg-red-50 text-red-900' : 'bg-emerald-50 text-emerald-900'}`}>
        <p className="text-sm font-semibold">{monthName(payMonth)} wages · ប្រាក់ខែ</p>
        <p className="text-xs">Worked in {monthName(payMonth)}, paid after the month ends.</p>
        <div className="mt-2 grid grid-cols-3 gap-2 text-center">
          <div className="rounded-xl bg-white/70 p-2"><p className="text-2xl font-bold text-red-700">{notPaid.length}</p><p className="text-[11px]">not paid for {monthName(payMonth)}</p></div>
          <div className="rounded-xl bg-white/70 p-2"><p className="text-2xl font-bold text-amber-700">{part.length}</p><p className="text-[11px]">part paid for {monthName(payMonth)}</p></div>
          <div className="rounded-xl bg-white/70 p-2"><p className="text-2xl font-bold text-emerald-700">{paid.length}</p><p className="text-[11px]">fully paid for {monthName(payMonth)}</p></div>
        </div>
        <p className="mt-2 text-sm">Still to pay for {monthName(payMonth)}: <b className="tabular-nums">{usd(monthOwed)}</b></p>
        {page.totalOwedCents - monthOwed > 0 && <p className="text-sm font-semibold">Older months still owed: <b className="tabular-nums">{usd(page.totalOwedCents - monthOwed)}</b></p>}
        <p className="text-[11px] opacity-80">Money staff borrowed in {monthName(page.month)} is not in these numbers (see the list below).</p>
      </div>
      {err && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>}
      {page.people.length === 0 && <p className="rounded-xl bg-white p-4 text-sm text-neutral-600">No salaries yet. The owner adds each person&apos;s salary on the till: Staff → choose the person → Pay.</p>}

      {notPaid.length > 0 && (
        <div className="overflow-hidden rounded-2xl bg-white">
          <h3 className="border-b border-red-100 bg-red-50 px-3 py-2 text-sm font-bold text-red-800">{monthName(payMonth)} · not paid yet{notPaid.some(hasOlder) ? ' (or an older month)' : ''} · {notPaid.length}</h3>
          <ul className="divide-y divide-neutral-100">{notPaid.map((p) => row(p, 'red'))}</ul>
        </div>
      )}
      {part.length > 0 && (
        <div className="overflow-hidden rounded-2xl bg-white">
          <h3 className="border-b border-amber-100 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-900">{monthName(payMonth)} · part paid · {part.length}</h3>
          <ul className="divide-y divide-neutral-100">{part.map((p) => row(p, 'amber'))}</ul>
        </div>
      )}
      {paid.length > 0 && (
        <div className="overflow-hidden rounded-2xl bg-white">
          <button type="button" aria-expanded={showPaid} onClick={() => setShowPaid(!showPaid)} className="flex w-full items-center justify-between bg-emerald-50 px-3 py-2 text-left text-sm font-bold text-emerald-800">
            <span>{monthName(payMonth)} · fully paid ✓ · {paid.length}</span><span aria-hidden>{showPaid ? '▾' : '▸'}</span>
          </button>
          {showPaid && (
            <ul className="divide-y divide-neutral-100">
              {paid.map((p) => (
                <li key={p.userId}><button type="button" onClick={() => openHistory(p)} className="flex w-full justify-between p-3 text-left"><span className="font-semibold">{p.name}</span><span className="text-sm text-emerald-700">Paid ✓</span></button></li>
              ))}
            </ul>
          )}
        </div>
      )}
      {notStarted.length > 0 && (
        <p className="rounded-2xl bg-white px-3 py-2 text-sm text-neutral-600">Started after {monthName(payMonth)} (no {monthName(payMonth)} wages): {notStarted.map((p) => `${p.name} (${day(p.startDate!)})`).join(', ')}</p>
      )}
      {advances.length > 0 && (
        <div className="overflow-hidden rounded-2xl bg-white">
          <h3 className="border-b border-neutral-100 bg-neutral-50 px-3 py-2 text-sm font-bold">Borrowed in {monthName(page.month)} · ខ្ចីលុយ<span className="block text-xs font-normal text-neutral-500">comes off {monthName(page.month)} pay</span></h3>
          <ul className="divide-y divide-neutral-100 text-sm">
            {advances.map((p) => (
              <li key={p.userId}><button type="button" onClick={() => openHistory(p)} className="flex w-full justify-between p-3 text-left"><span>{p.name}</span><span className="font-semibold tabular-nums">{usd(p.advancesThisMonthCents)}</span></button></li>
            ))}
          </ul>
          <p className="border-t border-neutral-100 px-3 py-2 text-xs text-neutral-500">Money given before {monthName(page.month)}&apos;s payday. If one of these was really {monthName(payMonth)} wages, tap the name and check.</p>
        </div>
      )}
      {paying && <PaySheet person={paying} onClose={() => setPaying(null)} onDone={(next) => { setPage(next); setPaying(null); }} />}
      {history && (
        <Sheet title={`${history.person.name} · payments`} onClose={() => setHistory(null)}>
          {history.items.length === 0 && <p className="text-sm text-neutral-600">No payments yet.</p>}
          <ul className="divide-y divide-neutral-100 text-sm">
            {history.items.map((h, i) => (
              <li key={i} className="flex items-start justify-between gap-2 py-2">
                <span>
                  <b>{day(h.on)}</b> · {h.kind === 'wages' ? `${h.month ? monthName(h.month) : ''} wages` : h.kind === 'advance' ? 'Borrowed' : `${h.month ? monthName(h.month) : ''} fully paid`}
                  <span className="block text-xs text-neutral-500">{[SOURCE_NAME[h.source] ?? h.source, h.by, h.note].filter(Boolean).join(' · ')}</span>
                </span>
                <span className="font-semibold tabular-nums">{h.kind === 'month_paid' && h.source === 'parts' ? '✓' : usd(h.amountCents)}</span>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </section>
  );
}

function PaySheet({ person, onClose, onDone }: { person: OwedPerson; onClose: () => void; onDone: (page: OwedPage) => void }) {
  const owedMonths = person.months.filter((m) => m.owedCents > 0);
  const [kind, setKind] = useState<'wages' | 'advance'>(owedMonths.length ? 'wages' : 'advance');
  const [month, setMonth] = useState(owedMonths[0]?.month ?? '');
  const [amount, setAmount] = useState('');
  // No default: choosing where the money comes from is part of paying (a wrong "drawer" breaks the shift count).
  const [source, setSource] = useState<'drawer' | 'cash' | 'aba' | 'acleda' | null>(null);
  const nowMonth = new Date().toISOString().slice(0, 7);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const target = owedMonths.find((m) => m.month === month);
  const n = Number(amount);
  const save = () => {
    if (!(n > 0)) { setErr('Enter how much.'); return; }
    if (!source) { setErr('Choose where the money comes from.'); return; }
    setBusy(true); setErr(null);
    api.post<{ page: OwedPage }>('/staff-pay/pay', { userId: person.userId, amount: n, source, kind, month: kind === 'wages' ? month : undefined, note: note.trim() || undefined })
      .then(({ data }) => onDone(data.page))
      .catch((e) => setErr(errText(e)))
      .finally(() => setBusy(false));
  };
  const seg = (on: boolean) => `h-11 flex-1 rounded-xl border text-sm font-semibold ${on ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300 bg-white'}`;
  return (
    <Sheet title={`Pay ${person.name}`} onClose={onClose}>
      <div className="flex gap-2">
        <button type="button" disabled={!owedMonths.length} className={seg(kind === 'wages') + ' h-auto py-2'} onClick={() => setKind('wages')}>
          {owedMonths.length ? `Pay ${monthName(owedMonths[0].month)} wages` : 'No wages owed'}
          <span className="block text-xs font-normal opacity-80">{owedMonths.length ? 'work is finished' : 'all months paid'}</span>
          {owedMonths.length > 0 && <span className="block text-xs font-normal opacity-80">បើកប្រាក់ខែ {kmMonth(owedMonths[0].month)}</span>}
        </button>
        <button type="button" className={seg(kind === 'advance') + ' h-auto py-2'} onClick={() => setKind('advance')}>
          Staff borrows money
          <span className="block text-xs font-normal opacity-80">we take it back from {monthName(nowMonth)} pay</span>
          <span className="block text-xs font-normal opacity-80">ខ្ចីលុយ · កាត់ពីប្រាក់ខែ {kmMonth(nowMonth)}</span>
        </button>
      </div>
      {kind === 'advance' && owedMonths.length > 0 && (
        <p role="alert" className="mt-2 rounded-xl bg-amber-50 p-2 text-sm font-semibold text-amber-900">
          {person.name} still has {monthName(owedMonths[0].month)} wages to get ({usd(owedMonths[0].owedCents)}). That is not borrowing. Choose “Pay {monthName(owedMonths[0].month)} wages”.
        </p>
      )}
      {kind === 'wages' && owedMonths.length > 1 && (
        <label className="mt-3 block text-sm text-neutral-600">For which month
          <select value={month} onChange={(e) => setMonth(e.target.value)} className="mt-1 h-11 w-full rounded-xl border border-neutral-300 bg-white px-3 text-base">
            {owedMonths.map((m) => <option key={m.month} value={m.month}>{monthName(m.month)} · owed {usd(m.owedCents)}</option>)}
          </select>
        </label>
      )}
      {(kind === 'wages' || owedMonths.length === 0) && (
        <p className="mt-3 text-sm text-neutral-600">
          {kind === 'wages' && target ? `${monthName(target.month)} wages · still owed ${usd(target.owedCents)}` : `Borrowed money: on payday we take this off ${person.name}'s ${monthName(nowMonth)} pay.`}
        </p>
      )}
      <label className="mt-2 block text-sm text-neutral-600">How much ($)
        <input inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value.replace(/[^0-9.]/g, '')); setErr(null); }} className="mt-1 h-14 w-full rounded-xl border border-neutral-300 px-3 text-2xl font-bold tabular-nums" aria-label="Amount in dollars" />
      </label>
      {kind === 'wages' && target && <button type="button" onClick={() => setAmount(String(target.owedCents / 100))} className="mt-1 text-sm font-semibold text-teal-800">Pay all {usd(target.owedCents)}</button>}
      <p className="mt-3 text-sm text-neutral-600">Paid from</p>
      <div className="mt-1 grid grid-cols-2 gap-2">
        {SOURCES.map(([k, label]) => <button key={k} type="button" className={seg(source === k)} onClick={() => setSource(k)}>{label}</button>)}
      </div>
      {source === 'drawer' && <p className="mt-1 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">Only if the cash comes out of the till drawer now. It is also saved as a pay-out on the open shift. Money from the safe or someone's pocket: choose “Safe / other cash”.</p>}
      <label className="mt-3 block text-sm text-neutral-600">Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} className="mt-1 h-11 w-full rounded-xl border border-neutral-300 px-3 text-base" />
      </label>
      {err && <p role="alert" className="mt-2 rounded-xl bg-red-50 p-2 text-sm text-red-800">{err}</p>}
      <button type="button" disabled={busy} onClick={save} className="mt-3 h-12 w-full rounded-xl bg-teal-700 text-base font-bold text-white">
        {busy ? 'Saving…' : !source ? 'Choose where the money comes from' : `Pay ${n > 0 ? usd(Math.round(n * 100)) : ''} from ${source === 'drawer' ? 'the till drawer' : source === 'cash' ? 'the safe / other cash' : source === 'aba' ? 'ABA' : 'ACLEDA'}`}
      </button>
    </Sheet>
  );
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-label={title}>
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-white p-4 sm:rounded-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" onClick={onClose} className="h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}
