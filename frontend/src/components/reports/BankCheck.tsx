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
interface Day { date: string; bankUsd: number; bankCount: number; posUsd: number; posCount: number; differenceUsd: number }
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

  const list = (title: string, hint: string, rows: Line[], kind: 'pos' | 'bank' | 'both', tone: string) => (
    <section className={card}>
      <h3 className={`mb-1 text-base font-bold ${tone}`}>{title} <span className="text-muted-foreground">({rows.length})</span></h3>
      <p className="mb-3 text-sm text-muted-foreground">{hint}</p>
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
        <div className="max-h-80 overflow-y-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-card text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="py-1 pr-3">Time</th>
                {kind !== 'bank' && <><th className="py-1 pr-3">Ticket</th><th className="py-1 pr-3">Table</th><th className="py-1 pr-3">Taken by</th></>}
                {kind === 'both' && <th className="py-1 pr-3">Rung as</th>}
                <th className="py-1 pr-3 text-right">{kind === 'bank' ? 'Bank' : 'POS'}</th>
                {kind === 'both' && <th className="py-1 text-right">Bank</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.time}-${i}`} className="border-t border-border">
                  <td className="py-1.5 pr-3 whitespace-nowrap">{localTime(r.time, tz)}</td>
                  {kind !== 'bank' && <><td className="py-1.5 pr-3">{r.order}</td><td className="py-1.5 pr-3">{r.table}</td><td className="py-1.5 pr-3">{r.takenBy}</td></>}
                  {kind === 'both' && <td className="py-1.5 pr-3">{r.method}</td>}
                  <td className="py-1.5 pr-3 text-right font-semibold tabular-nums">{money(r.amount, r.currency)}</td>
                  {kind === 'both' && <td className="py-1.5 text-right tabular-nums">{money(r.bankAmount ?? 0, r.bankCurrency)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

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
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-muted-foreground">
                <tr><th className="py-1 pr-3">Business day</th><th className="py-1 pr-3 text-right">Bank</th><th className="py-1 pr-3 text-right">POS ACLEDA</th><th className="py-1 text-right">Bank − POS</th></tr>
              </thead>
              <tbody>
                {data.days.map((d) => (
                  <tr key={d.date} className="border-t border-border">
                    <td className="py-1.5 pr-3">{dayLabel(d.date)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{usd(d.bankUsd)} <span className="text-xs text-muted-foreground">({d.bankCount})</span></td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{usd(d.posUsd)} <span className="text-xs text-muted-foreground">({d.posCount})</span></td>
                    <td className={`py-1.5 text-right font-semibold tabular-nums ${Math.abs(d.differenceUsd) < 0.01 ? '' : d.differenceUsd < 0 ? 'text-red-600' : 'text-amber-700 dark:text-amber-400'}`}>{usd(d.differenceUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <div className="grid gap-5 lg:grid-cols-2">
          {list('Rung as ACLEDA — no money arrived', 'Check these first: the guest may have shown a screenshot, paid to the wrong QR, or paid cash.', data.posNoDeposit, 'pos', 'text-red-600')}
          {list('QR money rung as another method', 'The bank got this amount around the same time, but the ticket says cash, card or ABA. The method was probably picked wrong.', data.wrongMethod, 'both', 'text-amber-700 dark:text-amber-400')}
          {list('Money with no ticket', 'Small payments with no matching ticket: tips, part payments, or a sale not rung up.', data.depositNoTicket, 'bank', 'text-foreground')}
          {list('Large payments ($100+)', 'Probably not table sales (transfers, events, deposits). Check what each one was.', data.largeDeposits, 'bank', 'text-foreground')}
        </div>
        {data.tips.length > 0 && list('Matched with a tip', 'The guest sent up to $3 more than the bill.', data.tips, 'both', 'text-foreground')}
      </>)}
    </div>
  );
}
