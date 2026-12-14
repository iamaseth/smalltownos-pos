'use client';

/**
 * BackStreet Riverside — Top sellers (services/top-sellers.ts): most sold, most money, most profit for
 * a period. Happy hour counts with the normal item unless unticked. Profit only where the item has a
 * cost (a recipe or a menu cost), and only for people allowed to see financial reports. Print and
 * Excel (CSV). Slow sellers (sold 0–2) for menu cleanup.
 */
import { useEffect, useMemo, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import api from '@/lib/api';

type Item = { name: string; group: string | null; quantity: number; sales: number; profit: number | null; margin: number | null; parts: string[]; checkRecipe: boolean };
type Report = {
  start: string; end: string; group: string; combineHappyHour: boolean; groups: string[]; showsProfit: boolean;
  totals: { quantity: number; sales: number; items: number; withCost: number };
  items: Item[]; slow: { name: string; group: string | null; quantity: number }[];
};
type Sort = 'sold' | 'money' | 'profit';

const TOP = 10;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qty = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1));
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';
function localToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Phnom_Penh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
const PERIODS = [
  { key: 'today', label: 'Today' }, { key: 'yesterday', label: 'Yesterday' }, { key: '7', label: 'Last 7 days' },
  { key: '30', label: 'Last 30 days' }, { key: 'month', label: 'This month' }, { key: 'pick', label: 'Pick dates' },
] as const;
type PeriodKey = typeof PERIODS[number]['key'];
function rangeOf(p: PeriodKey, today: string): [string, string] {
  if (p === 'today') return [today, today];
  if (p === 'yesterday') { const y = addDays(today, -1); return [y, y]; }
  if (p === '7') return [addDays(today, -6), today];
  if (p === 'month') return [`${today.slice(0, 8)}01`, today];
  return [addDays(today, -29), today];
}
const nice = (g: string) => (g === g.toUpperCase() ? g.charAt(0) + g.slice(1).toLowerCase() : g);
/** The two made-up groups, named so they never look like a menu group of the same name (DRINKS). */
const groupLabel = (g: string) => (g === 'Food' ? 'All food' : g === 'Drinks' ? 'All drinks' : nice(g));

export function TopSellersView() {
  const today = localToday();
  const [period, setPeriod] = useState<PeriodKey>('30');
  const [pick, setPick] = useState<[string, string]>(rangeOf('30', today));
  const [group, setGroup] = useState('Everything');
  const [combine, setCombine] = useState(true);
  const [sort, setSort] = useState<Sort>('sold');
  const [all, setAll] = useState(false);
  const [slowOpen, setSlowOpen] = useState(false);
  const [rep, setRep] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [start, end] = period === 'pick' ? pick : rangeOf(period, today);

  useEffect(() => {
    let live = true;
    api.get<Report>('/reports/top-sellers', { params: { start, end, group, combine: String(combine) } })
      .then(({ data }) => { if (live) { setRep(data); setErr(null); } })
      .catch((e) => { if (live) setErr(errText(e)); });
    return () => { live = false; };
  }, [start, end, group, combine]);

  const sorted = useMemo(() => {
    if (!rep) return [];
    const list = [...rep.items];
    if (sort === 'money') list.sort((a, b) => b.sales - a.sales);
    if (sort === 'profit') list.sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity) || b.sales - a.sales);
    return list;
  }, [rep, sort]);
  const shown = all ? sorted : sorted.slice(0, TOP);
  const max = Math.max(1, ...shown.map((i) => (sort === 'sold' ? i.quantity : sort === 'money' ? i.sales : Math.max(0, i.profit ?? 0))));

  const exportCsv = () => {
    if (!rep) return;
    const cell = (v: string | number | null) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['#', 'Item', 'Group', 'Sold', 'Sales', ...(rep.showsProfit ? ['Profit', 'Margin %'] : []), 'Till items'];
    const rows = sorted.map((i, n) => [n + 1, i.name, i.group ? nice(i.group) : '', i.quantity, i.sales.toFixed(2),
      ...(rep.showsProfit ? [i.checkRecipe ? 'check recipe' : i.profit === null ? 'no cost yet' : i.profit.toFixed(2), i.margin ?? ''] : []), i.parts.join(' + ')]);
    const csv = [head, ...rows].map((r) => r.map(cell).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
    a.download = `top-sellers-${rep.start}-to-${rep.end}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const chip = (on: boolean) => `h-9 rounded-lg px-3 text-sm font-semibold ${on ? 'bg-foreground text-background' : 'border border-border bg-card hover:bg-muted'}`;
  const sortLabel: Record<Sort, string> = { sold: 'Most sold', money: 'Most money', profit: 'Most profit' };

  return (
    <section aria-label="Top sellers" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold">Top sellers</h2>
        <div className="flex gap-2 print:hidden">
          <button type="button" onClick={() => window.print()} className="flex h-9 items-center gap-1 rounded-lg border border-border bg-card px-3 text-sm font-semibold"><Printer size={16} /> Print</button>
          <button type="button" onClick={exportCsv} disabled={!rep || rep.items.length === 0} className="flex h-9 items-center gap-1 rounded-lg border border-border bg-card px-3 text-sm font-semibold disabled:opacity-40"><Download size={16} /> Excel</button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 print:hidden">
        {PERIODS.map((p) => <button key={p.key} type="button" className={chip(period === p.key)} onClick={() => { setPeriod(p.key); setAll(false); }}>{p.label}</button>)}
      </div>
      {period === 'pick' && (
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <input type="date" value={pick[0]} max={pick[1]} onChange={(e) => setPick([e.target.value, pick[1]])} aria-label="From" className="h-9 rounded-lg border border-border bg-card px-2 text-sm" />
          <span className="text-sm">to</span>
          <input type="date" value={pick[1]} min={pick[0]} max={today} onChange={(e) => setPick([pick[0], e.target.value])} aria-label="To" className="h-9 rounded-lg border border-border bg-card px-2 text-sm" />
        </div>
      )}
      <div className="flex flex-wrap gap-2 print:hidden">
        {(rep?.groups ?? ['Everything', 'Food', 'Drinks']).map((g) => <button key={g} type="button" className={chip(group === g)} onClick={() => { setGroup(g); setAll(false); }}>{groupLabel(g)}</button>)}
      </div>
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <span className="text-sm text-muted-foreground">Sort:</span>
        {(['sold', 'money', 'profit'] as Sort[]).filter((s) => s !== 'profit' || rep?.showsProfit).map((s) => (
          <button key={s} type="button" className={chip(sort === s)} onClick={() => setSort(s)}>{sortLabel[s]}</button>
        ))}
        <label className="ms-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={combine} onChange={(e) => setCombine(e.target.checked)} /> Count happy hour with the normal item</label>
      </div>

      {err && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{err}</p>}
      {!rep && !err && <p className="text-sm text-muted-foreground">Loading…</p>}
      {rep && (
        <>
          <p className="text-sm text-muted-foreground">
            {rep.start === rep.end ? rep.start : `${rep.start} to ${rep.end}`} · {groupLabel(rep.group)} · {qty(rep.totals.quantity)} sold · {usd(rep.totals.sales)} · {rep.totals.items} items
            {rep.showsProfit && ` · profit known for ${rep.totals.withCost} of ${rep.totals.items} (the rest need a recipe)`}
          </p>
          {rep.items.length === 0 ? <p className="rounded-lg border border-border bg-card p-4 text-sm">Nothing sold in this period.</p> : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="w-8 px-3 py-2">#</th><th className="px-2 py-2">Item</th><th className="px-2 py-2 text-right">Sold</th><th className="px-2 py-2 text-right">Sales</th>
                    {rep.showsProfit && <><th className="px-2 py-2 text-right">Profit</th><th className="px-2 py-2 text-right">Margin</th></>}
                    <th className="w-32 px-3 py-2 print:hidden"></th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((i, n) => {
                    const v = sort === 'sold' ? i.quantity : sort === 'money' ? i.sales : Math.max(0, i.profit ?? 0);
                    return (
                      <tr key={i.name} className="border-b border-border/60 last:border-0">
                        <td className="px-3 py-2 text-muted-foreground">{n + 1}</td>
                        <td className="px-2 py-2">
                          <span className="font-semibold">{i.name}</span>
                          {i.group && <span className="ms-2 text-xs text-muted-foreground">{nice(i.group)}</span>}
                          {i.parts.length > 1 && <span className="block text-xs text-muted-foreground">{i.parts.join(' + ')}</span>}
                        </td>
                        <td className="px-2 py-2 text-right tabular-nums">{qty(i.quantity)}</td>
                        <td className="px-2 py-2 text-right tabular-nums">{usd(i.sales)}</td>
                        {rep.showsProfit && (
                          <>
                            <td className="px-2 py-2 text-right tabular-nums">
                              {i.checkRecipe ? <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-900">check recipe</span>
                                : i.profit === null ? <span className="text-xs text-muted-foreground">no cost yet</span> : usd(i.profit)}
                            </td>
                            <td className="px-2 py-2 text-right tabular-nums">{i.margin === null ? '' : `${i.margin.toFixed(0)}%`}</td>
                          </>
                        )}
                        <td className="px-3 py-2 print:hidden"><div className="h-2 rounded bg-primary/70" style={{ width: `${Math.round((100 * v) / max)}%` }} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {sorted.length > TOP && (
                <button type="button" onClick={() => setAll((v) => !v)} className="w-full border-t border-border px-3 py-2 text-sm font-semibold text-muted-foreground hover:bg-muted print:hidden">
                  {all ? 'Show top 10' : `Show all ${sorted.length}`}
                </button>
              )}
            </div>
          )}
          <div className="rounded-xl border border-border bg-card print:hidden">
            <button type="button" onClick={() => setSlowOpen((v) => !v)} className="w-full px-3 py-2 text-left text-sm font-semibold">
              Slow sellers: {rep.slow.length} items on the menu sold 0–2 times {slowOpen ? '▾' : '▸'}
            </button>
            {slowOpen && (
              <ul className="grid gap-x-4 border-t border-border px-3 py-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {rep.slow.map((s) => <li key={s.name} className="py-0.5">{s.name} <span className="text-xs text-muted-foreground">{s.group ? nice(s.group) : ''} · {s.quantity}</span></li>)}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
