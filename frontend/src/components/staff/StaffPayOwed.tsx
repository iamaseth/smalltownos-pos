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

interface OwedMonth { month: string; dueOn: string; daysLate: number; salaryCents: number; paidCents: number; advancesCents: number; owedCents: number }
interface OwedPerson { userId: string; name: string; salaryCents: number; payDay: number; months: OwedMonth[]; owedCents: number; oldestDaysLate: number; advancesThisMonthCents: number; upToDate: boolean }
interface OwedPage { today: string; month: string; totalOwedCents: number; people: OwedPerson[] }
interface HistoryItem { on: string; kind: 'wages' | 'advance' | 'month_paid'; month: string | null; amountCents: number; source: string; by: string | null; note: string | null }

const usd = (c: number) => `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toFixed(Math.abs(c) % 100 ? 2 : 0)}`;
const monthName = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, 15)).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' }); };
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const SOURCES = [['drawer', 'Drawer'], ['aba', 'ABA'], ['acleda', 'ACLEDA']] as const;
const SOURCE_NAME: Record<string, string> = { drawer: 'drawer', aba: 'ABA', acleda: 'ACLEDA', cash: 'cash', qr: 'QR', parts: 'in parts' };
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';

export function StaffPayOwed() {
  const [page, setPage] = useState<OwedPage | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [paying, setPaying] = useState<OwedPerson | null>(null);
  const [history, setHistory] = useState<{ person: OwedPerson; items: HistoryItem[] } | null>(null);

  const load = useCallback(() => {
    api.get<OwedPage>('/staff-pay/owed').then(({ data }) => { setPage(data); setErr(null); }).catch((e) => setErr(errText(e)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const openHistory = (p: OwedPerson) => {
    api.get<{ items: HistoryItem[] }>(`/staff-pay/history/${p.userId}`).then(({ data }) => setHistory({ person: p, items: data.items })).catch((e) => setErr(errText(e)));
  };

  if (err && !page) return <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>;
  if (!page) return <p className="p-3 text-sm text-neutral-500">Loading…</p>;

  return (
    <section aria-label="Staff pay" className="space-y-3">
      <div className={`rounded-2xl p-4 ${page.totalOwedCents > 0 ? 'bg-red-50 text-red-900' : 'bg-emerald-50 text-emerald-900'}`}>
        <p className="text-sm">Still owed to staff · ប្រាក់ខែនៅជំពាក់</p>
        <p className="text-3xl font-bold tabular-nums">{usd(page.totalOwedCents)}</p>
        <p className="text-xs">{page.people.filter((p) => p.owedCents > 0).length} people{page.people[0]?.oldestDaysLate ? ` · oldest ${page.people[0].oldestDaysLate} days late` : ''}</p>
      </div>
      {err && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>}
      {page.people.length === 0 && <p className="rounded-xl bg-white p-4 text-sm text-neutral-600">No salaries yet. The owner adds each person&apos;s salary on the till: Staff → choose the person → Pay.</p>}
      <ul className="divide-y divide-neutral-100 rounded-2xl bg-white">
        {page.people.map((p) => {
          const owedMonth = p.months.find((m) => m.owedCents > 0);
          const pct = owedMonth ? Math.round(((owedMonth.paidCents + owedMonth.advancesCents) / owedMonth.salaryCents) * 100) : 100;
          return (
            <li key={p.userId} className="p-3">
              <button type="button" onClick={() => openHistory(p)} className="flex w-full items-start gap-3 text-left">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{p.name}{p.oldestDaysLate > 0 && <span className="ml-1 text-xs font-normal text-red-700">· {p.oldestDaysLate} days late</span>}</p>
                  {owedMonth ? (
                    <>
                      <div className="mt-1 h-1.5 overflow-hidden rounded bg-neutral-100"><div className="h-full bg-emerald-500" style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} /></div>
                      <p className="mt-1 text-xs text-neutral-600">{monthName(owedMonth.month)}: paid {usd(owedMonth.paidCents + owedMonth.advancesCents)} of {usd(owedMonth.salaryCents)}{p.months.filter((m) => m.owedCents > 0).length > 1 ? ` · ${p.months.filter((m) => m.owedCents > 0).length} months owed` : ''}</p>
                    </>
                  ) : <p className="mt-1 text-xs text-emerald-700">Up to date</p>}
                  {p.advancesThisMonthCents > 0 && <p className="text-xs text-amber-800">Advance this month {usd(p.advancesThisMonthCents)} (taken off {monthName(page.month)})</p>}
                  {p.months.some((m) => m.owedCents < 0) && <p className="text-xs text-amber-800">Advances are more than the salary</p>}
                </div>
                <span className={`text-lg font-bold tabular-nums ${p.owedCents > 0 ? 'text-red-700' : 'text-emerald-700'}`}>{p.owedCents > 0 ? usd(p.owedCents) : 'Paid'}</span>
              </button>
              <button type="button" onClick={() => setPaying(p)} className="mt-2 h-10 w-full rounded-xl border border-neutral-300 text-sm font-semibold">Pay {p.name} · បើកប្រាក់</button>
            </li>
          );
        })}
      </ul>
      {paying && <PaySheet person={paying} onClose={() => setPaying(null)} onDone={(next) => { setPage(next); setPaying(null); }} />}
      {history && (
        <Sheet title={`${history.person.name} · payments`} onClose={() => setHistory(null)}>
          {history.items.length === 0 && <p className="text-sm text-neutral-600">No payments yet.</p>}
          <ul className="divide-y divide-neutral-100 text-sm">
            {history.items.map((h, i) => (
              <li key={i} className="flex items-start justify-between gap-2 py-2">
                <span>
                  <b>{day(h.on)}</b> · {h.kind === 'wages' ? `${h.month ? monthName(h.month) : ''} wages` : h.kind === 'advance' ? 'Advance' : `${h.month ? monthName(h.month) : ''} fully paid`}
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
  const [source, setSource] = useState<'drawer' | 'aba' | 'acleda'>('drawer');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const target = owedMonths.find((m) => m.month === month);
  const n = Number(amount);
  const save = () => {
    if (!(n > 0)) { setErr('Enter how much.'); return; }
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
        <button type="button" disabled={!owedMonths.length} className={seg(kind === 'wages')} onClick={() => setKind('wages')}>Wages owed</button>
        <button type="button" className={seg(kind === 'advance')} onClick={() => setKind('advance')}>Advance</button>
      </div>
      {kind === 'wages' && owedMonths.length > 1 && (
        <label className="mt-3 block text-sm text-neutral-600">For which month
          <select value={month} onChange={(e) => setMonth(e.target.value)} className="mt-1 h-11 w-full rounded-xl border border-neutral-300 bg-white px-3 text-base">
            {owedMonths.map((m) => <option key={m.month} value={m.month}>{monthName(m.month)} · owed {usd(m.owedCents)}</option>)}
          </select>
        </label>
      )}
      <p className="mt-3 text-sm text-neutral-600">
        {kind === 'wages' && target ? `${monthName(target.month)} wages · still owed ${usd(target.owedCents)}` : 'Advance: taken off this month\'s salary when it is due.'}
      </p>
      <label className="mt-2 block text-sm text-neutral-600">How much ($)
        <input inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value.replace(/[^0-9.]/g, '')); setErr(null); }} className="mt-1 h-14 w-full rounded-xl border border-neutral-300 px-3 text-2xl font-bold tabular-nums" aria-label="Amount in dollars" />
      </label>
      {kind === 'wages' && target && <button type="button" onClick={() => setAmount(String(target.owedCents / 100))} className="mt-1 text-sm font-semibold text-teal-800">Pay all {usd(target.owedCents)}</button>}
      <p className="mt-3 text-sm text-neutral-600">Paid from</p>
      <div className="mt-1 flex gap-2">
        {SOURCES.map(([k, label]) => <button key={k} type="button" className={seg(source === k)} onClick={() => setSource(k)}>{label}</button>)}
      </div>
      {source === 'drawer' && <p className="mt-1 text-xs text-neutral-500">Also saved as a pay-out on the open shift, so the drawer count still adds up.</p>}
      <label className="mt-3 block text-sm text-neutral-600">Note (optional)
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} className="mt-1 h-11 w-full rounded-xl border border-neutral-300 px-3 text-base" />
      </label>
      {err && <p role="alert" className="mt-2 rounded-xl bg-red-50 p-2 text-sm text-red-800">{err}</p>}
      <button type="button" disabled={busy} onClick={save} className="mt-3 h-12 w-full rounded-xl bg-teal-700 text-base font-bold text-white">
        {busy ? 'Saving…' : `Pay ${n > 0 ? usd(Math.round(n * 100)) : ''} from ${source === 'drawer' ? 'the drawer' : source === 'aba' ? 'ABA' : 'ACLEDA'}`}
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
