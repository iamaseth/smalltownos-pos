'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';

/**
 * BackStreet bank check: paste the ACLEDA Telegram messages (or upload the chat export) and see
 * them matched against what the POS says was paid by ACLEDA QR. Only dates, amounts and the
 * bank's reference are kept on the server; names and phones are dropped while reading.
 */

interface Line { time: string; amount: number; currency?: string; order?: string; table?: string; takenBy?: string; method?: string; bankAmount?: number; bankCurrency?: string }
type Status = 'matched' | 'tip' | 'together' | 'no_money' | 'wrong_method' | 'bank_only' | 'large';
interface Row { time: string; status: Status; posAmount?: number; method?: string; order?: string; table?: string; takenBy?: string; bankAmount?: number; bankCurrency?: string; bankKind?: string }
interface Day { date: string; bankUsd: number; bankCount: number; posUsd: number; posCount: number; differenceUsd: number; lines?: Row[]; toCheck?: number }
interface Result {
  from: string; to: string; timezone: string; rate: number;
  coverage: { first: string | null; last: string | null; deposits: number };
  totals: { bankUsd: number; posUsd: number; matched: number; withTip: number };
  days: Day[];
  posNoDeposit: Line[]; wrongMethod: Line[]; depositNoTicket: Line[]; largeDeposits: Line[]; tips: Line[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
const money = (amount: number, currency?: string) => (currency === 'KHR' ? `${Math.round(amount).toLocaleString('en-US')}៛` : usd(amount));
const errorText = (caught: unknown, fallback: string) => (caught as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;

function localTime(utc: string, timezone: string): string {
  const d = new Date(`${utc.replace(' ', 'T')}Z`);
  try {
    return d.toLocaleString('en-GB', { timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return utc.slice(5, 16);
  }
}

/** Words on the by-day list, kept together so they are easy to translate later. */
const DAY_WORDS = {
  totals: (bank: string, pos: string) => `Bank ${bank} · POS ${pos} · `,
  dot: ' · ',
  toCheck: (n: number) => `${n} to check`,
  allMatched: 'all matched',
  showMatched: (n: number) => `Show ${n} matched`,
  hideMatched: 'Hide matched',
};
const COLS = {
  time: 'Time', ticket: 'Ticket', table: 'Table', by: 'By', paidBy: 'Ticket paid by',
  pos: 'POS', bankGot: 'Bank got', bank: 'Bank', status: 'Status',
};

/** Status → label, chip colours and row tint. Green needs nothing; the others need a look. */
const STATUS: Record<Status, { label: string; chip: string; row: string; hint: string }> = {
  matched: { label: 'Matched', chip: 'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200', row: '', hint: 'The bank got the ticket amount.' },
  tip: { label: 'Matched + tip', chip: 'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200', row: '', hint: 'The guest sent a little more than the bill (a tip, or an extra rung as cash).' },
  together: { label: 'Paid together', chip: 'bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200', row: '', hint: 'One bank payment for this and one or two other tickets close by.' },
  no_money: { label: 'No money', chip: 'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200', row: 'bg-red-50 dark:bg-red-950/30', hint: 'Rung as ACLEDA but nothing arrived: screenshot shown, wrong QR, or paid cash. Check first.' },
  wrong_method: { label: 'Rung as other', chip: 'bg-amber-100 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200', row: 'bg-amber-50 dark:bg-amber-950/30', hint: 'The bank got it, but the ticket says cash, card or ABA.' },
  bank_only: { label: 'Bank only', chip: 'bg-sky-100 text-sky-900 dark:bg-sky-900/50 dark:text-sky-200', row: 'bg-sky-50 dark:bg-sky-950/30', hint: 'Money with no ticket: a tip, a part payment, or a sale not rung up.' },
  large: { label: 'Large, no ticket', chip: 'bg-violet-100 text-violet-900 dark:bg-violet-900/50 dark:text-violet-200', row: 'bg-violet-50 dark:bg-violet-950/30', hint: '$100+ with no ticket: a transfer, event or deposit. Check what it was.' },
};

function dayLabel(date: string): string {
  return new Date(`${date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

export function BankCheck() {
  const currentTenant = useAuthStore((s) => s.currentTenant);
  const canClear = tenantCan(currentTenant, 'settings.manage');
  const [from, setFrom] = useState(() => { const d = new Date(); d.setDate(d.getDate() - 13); return iso(d); });
  const [to, setTo] = useState(() => iso(new Date()));
  const [tick, setTick] = useState(0);
  const key = `${from}|${to}|${tick}`;
  const [result, setResult] = useState<{ key: string; data: Result | null; error: string | null }>({ key: '', data: null, error: null });
  const data = result.data;
  const error = result.error;
  const loading = result.key !== key;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [openDays, setOpenDays] = useState<Set<string>>(new Set());
  const toggleDay = (date: string) => setOpenDays((prev) => {
    const next = new Set(prev);
    if (next.has(date)) next.delete(date); else next.add(date);
    return next;
  });

  useEffect(() => {
    const [f, t] = key.split('|');
    if (!f || !t || f > t) return;
    let cancelled = false;
    api.get('/bank-check', { params: { from: f, to: t } })
      .then(({ data: body }) => { if (!cancelled) setResult({ key, data: body as Result, error: null }); })
      .catch((caught) => { if (!cancelled) setResult({ key, data: null, error: errorText(caught, 'Could not load the bank check') }); });
    return () => { cancelled = true; };
  }, [key]);

  const load = () => setTick((n) => n + 1);

  const send = async (body: string) => {
    setBusy(true); setNote(null);
    try {
      const { data: r } = await api.post('/bank-check/paste', { text: body });
      const parts = [`${r.added} new payment${r.added === 1 ? '' : 's'} added`];
      if (r.already) parts.push(`${r.already} already there`);
      if (r.unreadable) parts.push(`${r.unreadable} could not be read`);
      setNote(parts.join(' · '));
      setText('');
      load();
    } catch (caught) {
      setNote(errorText(caught, 'Could not add the messages'));
    } finally {
      setBusy(false);
    }
  };

  const onFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const texts = await Promise.all(Array.from(files).map((f) => f.text()));
    await send(texts.join('\n'));
  };

  const clearAll = async () => {
    if (!window.confirm('Remove all pasted bank messages? Sales are not touched.')) return;
    try {
      await api.delete('/bank-check/deposits');
      setNote('Pasted bank messages removed');
      load();
    } catch (caught) {
      setNote(errorText(caught, 'Could not remove them'));
    }
  };

  const card = 'rounded-2xl border-2 border-border bg-card p-5';
  const heading = 'mb-3 text-base font-bold text-foreground';
  const tz = data?.timezone || 'Asia/Phnom_Penh';
  const posCount = data ? data.days.reduce((s, d) => s + d.posCount, 0) : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-foreground">Bank check — ACLEDA QR</h2>
          <p className="text-sm text-muted-foreground">Bank messages matched against ACLEDA payments rung on the POS.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm font-semibold">From<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className="ml-2 h-11 rounded-lg border-2 border-border bg-card px-3" /></label>
          <label className="text-sm font-semibold">To<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className="ml-2 h-11 rounded-lg border-2 border-border bg-card px-3" /></label>
        </div>
      </div>

      <section className={card}>
        <h3 className={heading}>1. Add the bank messages</h3>
        <p className="mb-3 text-sm text-muted-foreground">
          In the ACLEDA Telegram group, select the messages and copy them, then paste here. Or upload the chat export
          (Telegram Desktop → Export chat history → messages.html). Pasting the same messages twice is fine.
          Only the date, amount and bank reference are kept — never names or phone numbers.
        </p>
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={5} placeholder="Received 12.00 USD from … on 05-Dec-2026 06:34PM … (Hash. …)"
          className="w-full rounded-lg border-2 border-border bg-background p-3 font-mono text-xs" />
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button type="button" disabled={busy || !text.trim()} onClick={() => void send(text)}
            className="h-11 rounded-xl bg-foreground px-5 text-base font-bold text-background disabled:opacity-40">{busy ? 'Adding…' : 'Add messages'}</button>
          <label className="flex h-11 cursor-pointer items-center rounded-xl border-2 border-border px-5 text-base font-bold hover:bg-muted">
            Upload export
            <input type="file" accept=".html,.htm,.txt" multiple className="hidden" disabled={busy} onChange={(e) => { void onFiles(e.target.files); e.target.value = ''; }} />
          </label>
          {canClear && <button type="button" onClick={() => void clearAll()} className="h-11 rounded-xl px-4 text-sm font-semibold text-muted-foreground hover:bg-muted">Remove all pasted messages</button>}
          {note && <span className="text-sm font-semibold">{note}</span>}
        </div>
      </section>

      {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
      {loading && !data && <p className="text-sm text-muted-foreground">Loading…</p>}

      {data && data.coverage.deposits === 0 && (
        <section className={card}><p className="text-sm text-muted-foreground">No bank messages for these dates yet. Paste them above.</p></section>
      )}

      {data && data.coverage.deposits > 0 && (<>
        <section className={card}>
          <h3 className={heading}>2. Result</h3>
          <p className="mb-4 text-sm text-muted-foreground">
            Bank messages cover {localTime(data.coverage.first!, tz)} to {localTime(data.coverage.last!, tz)}. POS payments outside that are not checked.
            KHR is counted at {data.rate.toLocaleString('en-US')}៛ = $1.
          </p>
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="rounded-xl bg-muted p-4"><p className="text-xs font-semibold uppercase text-muted-foreground">Bank received</p><p className="text-2xl font-bold tabular-nums">{usd(data.totals.bankUsd)}</p><p className="text-xs text-muted-foreground">{data.coverage.deposits} payments</p></div>
            <div className="rounded-xl bg-muted p-4"><p className="text-xs font-semibold uppercase text-muted-foreground">POS rung as ACLEDA</p><p className="text-2xl font-bold tabular-nums">{usd(data.totals.posUsd)}</p><p className="text-xs text-muted-foreground">{posCount} payments</p></div>
            <div className="rounded-xl bg-muted p-4"><p className="text-xs font-semibold uppercase text-muted-foreground">Matched</p><p className="text-2xl font-bold tabular-nums">{data.totals.matched} / {posCount}</p><p className="text-xs text-muted-foreground">{data.totals.withTip} with a tip</p></div>
            <div className={`rounded-xl p-4 ${data.posNoDeposit.length ? 'bg-red-50 dark:bg-red-950/40' : 'bg-green-50 dark:bg-green-950/40'}`}><p className="text-xs font-semibold uppercase text-muted-foreground">Rung but no money</p><p className="text-2xl font-bold tabular-nums">{usd(data.posNoDeposit.reduce((s, l) => s + l.amount, 0))}</p><p className="text-xs text-muted-foreground">{data.posNoDeposit.length} tickets</p></div>
          </div>
        </section>

        <section className={card}>
          <h3 className={heading}>3. Every payment, by day</h3>
          <div className="mb-4 flex flex-wrap gap-2">
            {(Object.keys(STATUS) as Status[]).map((k) => (
              <span key={k} title={STATUS[k].hint} className={`rounded-md px-2 py-0.5 text-xs font-semibold ${STATUS[k].chip}`}>{STATUS[k].label}</span>
            ))}
          </div>
          <div className="space-y-4">
            {data.days.map((d) => {
              const lines = d.lines || [];
              const toCheck = d.toCheck ?? lines.filter((l) => l.status !== 'matched' && l.status !== 'tip' && l.status !== 'together').length;
              const open = openDays.has(d.date);
              const shown = open ? lines : lines.filter((l) => l.status !== 'matched' && l.status !== 'tip' && l.status !== 'together');
              const hidden = lines.length - shown.length;
              const even = Math.abs(d.differenceUsd) < 0.01;
              return (
                <div key={d.date} className="rounded-xl border-2 border-border">
                  <button type="button" onClick={() => toggleDay(d.date)} aria-expanded={open}
                    className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left hover:bg-muted/50">
                    <span className="text-base font-bold">{dayLabel(d.date)}</span>
                    <span className="text-sm text-muted-foreground tabular-nums">
                      {DAY_WORDS.totals(usd(d.bankUsd), usd(d.posUsd))}
                      <span className={even ? '' : d.differenceUsd < 0 ? 'font-semibold text-red-600' : 'font-semibold text-amber-700 dark:text-amber-400'}>{usd(d.differenceUsd)}</span>
                      {DAY_WORDS.dot}
                      {toCheck ? <span className="font-semibold text-red-600">{DAY_WORDS.toCheck(toCheck)}</span> : <span className="font-semibold text-green-700 dark:text-green-400">{DAY_WORDS.allMatched}</span>}
                    </span>
                  </button>
                  {shown.length > 0 && (
                    <div className="overflow-x-auto border-t border-border">
                      <table className="w-full text-sm">
                        <thead className="text-left text-xs uppercase text-muted-foreground">
                          <tr>
                            <th className="px-4 py-1">{COLS.time}</th><th className="py-1 pr-3">{COLS.ticket}</th><th className="py-1 pr-3">{COLS.table}</th><th className="py-1 pr-3">{COLS.by}</th>
                            <th className="py-1 pr-3">{COLS.paidBy}</th><th className="py-1 pr-3 text-right">{COLS.pos}</th><th className="py-1 pr-3">{COLS.bankGot}</th><th className="py-1 pr-3 text-right">{COLS.bank}</th><th className="py-1 pr-4">{COLS.status}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {shown.map((l, i) => {
                            const st = STATUS[l.status];
                            const tip = l.status === 'tip' && l.bankAmount !== undefined && l.posAmount !== undefined ? ` ${usd(l.bankAmount - l.posAmount)}` : '';
                            return (
                              <tr key={`${l.time}-${i}`} title={st.hint} className={`border-t border-border ${st.row}`}>
                                <td className="whitespace-nowrap px-4 py-1.5">{localTime(l.time, tz)}</td>
                                <td className="py-1.5 pr-3">{l.order || '—'}</td>
                                <td className="py-1.5 pr-3">{l.table || '—'}</td>
                                <td className="py-1.5 pr-3">{l.takenBy || '—'}</td>
                                <td className="py-1.5 pr-3">{l.posAmount !== undefined ? (l.method || '—') : '—'}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums">{l.posAmount !== undefined ? usd(l.posAmount) : '—'}</td>
                                <td className="py-1.5 pr-3">{l.bankAmount !== undefined ? (l.bankKind === 'khqr' ? 'KHQR' : 'ACLEDA QR') : '—'}</td>
                                <td className="py-1.5 pr-3 text-right tabular-nums">{l.bankAmount !== undefined ? money(l.bankAmount, l.bankCurrency) : '—'}</td>
                                <td className="py-1.5 pr-4"><span className={`whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-semibold ${st.chip}`}>{st.label}{tip}</span></td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {hidden > 0 && (
                    <button type="button" onClick={() => toggleDay(d.date)} className="w-full border-t border-border px-4 py-2 text-left text-sm font-semibold text-muted-foreground hover:bg-muted/50">
                      {DAY_WORDS.showMatched(hidden)}
                    </button>
                  )}
                  {open && lines.length > 0 && toCheck < lines.length && (
                    <button type="button" onClick={() => toggleDay(d.date)} className="w-full border-t border-border px-4 py-2 text-left text-sm font-semibold text-muted-foreground hover:bg-muted/50">
                      {DAY_WORDS.hideMatched}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </>)}
    </div>
  );
}
