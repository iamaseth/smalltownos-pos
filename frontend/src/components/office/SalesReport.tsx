'use client';

import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Office → Reports → Sales. Any period from today to 12 months (or own
 * dates), compared with the period before or the same period last year: headline numbers, a trend
 * chart (breakfast/lunch and dinner), and tabs for categories, items, peak times, staff and payments.
 */

type Compare = 'previous' | 'last_year' | 'none';
interface Totals { netSales: number; tickets: number; averageTicket: number; guests: number; discounts: number; free: number; voids: number; refunds: number; day: number; night: number }
interface Row { name: string; group?: string; quantity: number; sales: number; share: number; before?: number }
interface Report {
  from: string; to: string; days: number; compare: Compare; compareFrom: string | null; compareTo: string | null; firstSale: string | null;
  totals: Totals; before: Totals | null; bucket: 'day' | 'week' | 'month';
  trend: { label: string; start: string; day: number; night: number; before: number | null }[];
  categories: Row[]; items: Row[];
  hours: { hour: number; sales: number; tickets: number }[];
  weekdays: { day: string; sales: number; tickets: number; average: number }[];
  staff: { name: string; sales: number; tickets: number; averageTicket: number }[];
  payments: { method: string; sales: number; count: number; share: number }[];
}

const PERIODS = [
  ['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'Week'], ['month', 'Month'],
  ['3m', '3 months'], ['6m', '6 months'], ['12m', '12 months'], ['custom', 'Dates'],
] as const;
type Period = typeof PERIODS[number][0];
const TABS = [['categories', 'Categories'], ['items', 'Items'], ['peak', 'Peak times'], ['staff', 'Staff'], ['payments', 'Payments']] as const;
type Tab = typeof TABS[number][0];

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usd0 = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const nice = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function rangeFor(p: Period, today: string, custom: { from: string; to: string }): { from: string; to: string } {
  switch (p) {
    case 'today': return { from: today, to: today };
    case 'yesterday': { const y = addDays(today, -1); return { from: y, to: y }; }
    case 'week': return { from: addDays(today, -6), to: today };
    case 'month': return { from: `${today.slice(0, 8)}01`, to: today };
    case '3m': return { from: addDays(today, -90), to: today };
    case '6m': return { from: addDays(today, -181), to: today };
    case '12m': return { from: addDays(today, -364), to: today };
    default: return custom;
  }
}

function change(now: number, before: number | undefined | null): { text: string; tone: 'up' | 'down' | 'flat' } | null {
  if (before === undefined || before === null) return null;
  if (before === 0) return now === 0 ? { text: '—', tone: 'flat' } : { text: 'new', tone: 'up' };
  const pct = Math.round(((now - before) / Math.abs(before)) * 100);
  return { text: `${pct > 0 ? '+' : ''}${pct}%`, tone: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat' };
}

function Change({ now, before, invert = false }: { now: number; before: number | undefined | null; invert?: boolean }) {
  const c = change(now, before);
  if (!c) return null;
  const good = c.tone === 'flat' ? 'text-neutral-500' : (c.tone === 'up') !== invert ? 'text-emerald-700' : 'text-red-700';
  return <span className={`text-xs font-semibold ${good}`}>{c.text}</span>;
}

function toCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map((v) => {
    const s = String(v);
    // Spreadsheet-safe: a cell can't start a formula.
    const safe = /^[=+\-@]/.test(s) && Number.isNaN(Number(s)) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  }).join(',')).join('\n');
}

export function SalesReportView({ today }: { today: string }) {
  const [period, setPeriod] = useState<Period>('month');
  const [custom, setCustom] = useState({ from: `${today.slice(0, 8)}01`, to: today });
  const [compare, setCompare] = useState<Compare>('previous');
  const [tab, setTab] = useState<Tab>('categories');
  const [data, setData] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAllItems, setShowAllItems] = useState(false);
  const range = useMemo(() => rangeFor(period, today, custom), [period, today, custom]);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setBusy(true);
      api.get('/office/sales-report', { params: { ...range, compare } })
        .then(({ data: d }) => { if (live) { setData(d); setErr(null); } })
        .catch((x) => { if (live) setErr(String(x?.response?.data?.error || 'Could not load the sales report.')); })
        .finally(() => { if (live) setBusy(false); });
    }, 150);
    return () => { live = false; clearTimeout(t); };
  }, [range, compare]);

  // A compared period with no sales at all (before opening day) is not compared: no "new" everywhere.
  const emptyBefore = !!data?.before && data.before.tickets === 0;
  const b = emptyBefore ? null : data?.before ?? null;
  const compareName = !data?.compareFrom ? '' : compare === 'last_year' ? 'last year' : `${nice(data.compareFrom)} – ${nice(data.compareTo as string)}`;

  const exportCsv = () => {
    if (!data) return;
    const rows: (string | number)[][] = [[`BackStreet Riverside sales ${data.from} to ${data.to}`], []];
    rows.push(['Net sales', data.totals.netSales], ['Tickets', data.totals.tickets], ['Average ticket', data.totals.averageTicket],
      ['Breakfast / lunch', data.totals.day], ['Dinner', data.totals.night], ['Discounts', data.totals.discounts], ['Free', data.totals.free], ['Voids', data.totals.voids], ['Refunds', data.totals.refunds], []);
    rows.push([data.bucket === 'day' ? 'Day' : data.bucket === 'week' ? 'Week from' : 'Month', 'Breakfast / lunch', 'Dinner', 'Total']);
    for (const t of data.trend) rows.push([t.start, t.day, t.night, Math.round((t.day + t.night) * 100) / 100]);
    rows.push([], ['Category', 'Sold', 'Sales', 'Share %']);
    for (const c of data.categories) rows.push([c.name, c.quantity, c.sales, c.share]);
    rows.push([], ['Item', 'Group', 'Sold', 'Sales', 'Share %']);
    for (const i of data.items) rows.push([i.name, i.group ?? '', i.quantity, i.sales, i.share]);
    rows.push([], ['Staff', 'Sales', 'Tickets', 'Average ticket']);
    for (const s of data.staff) rows.push([s.name, s.sales, s.tickets, s.averageTicket]);
    rows.push([], ['Payment', 'Sales', 'Payments', 'Share %']);
    for (const p of data.payments) rows.push([p.method, p.sales, p.count, p.share]);
    const a = document.createElement('a');
    a.href = `data:text/csv;charset=utf-8,${encodeURIComponent('﻿' + toCsv(rows))}`;
    a.download = `backstreet-riverside-sales-${data.from}-to-${data.to}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
  };

  const chip = (active: boolean) => `h-8 rounded-full px-3 text-sm font-semibold ${active ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50'}`;
  const maxTrend = Math.max(1, ...(data?.trend ?? []).map((t) => Math.max(t.day + t.night, data?.before && data.before.tickets > 0 ? t.before ?? 0 : 0)));

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {PERIODS.map(([id, label]) => <button key={id} type="button" onClick={() => setPeriod(id)} aria-pressed={period === id} className={chip(period === id)}>{label}</button>)}
        {period === 'custom' && (
          <span className="flex items-center gap-1 text-sm">
            <input type="date" aria-label="From" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, from: e.target.value }))} className="h-8 rounded-lg border border-neutral-300 bg-white px-2" />
            –
            <input type="date" aria-label="To" value={custom.to} min={custom.from} max={today} onChange={(e) => e.target.value && setCustom((c) => ({ ...c, to: e.target.value }))} className="h-8 rounded-lg border border-neutral-300 bg-white px-2" />
          </span>
        )}
        <span className="flex-1" />
        <label className="flex items-center gap-1.5 text-sm text-neutral-600">Compare with
          <select value={compare} onChange={(e) => setCompare(e.target.value as Compare)} className="h-8 rounded-lg border border-neutral-300 bg-white px-2 text-neutral-900">
            <option value="previous">The period before</option>
            <option value="last_year">Same dates last year</option>
            <option value="none">Nothing</option>
          </select>
        </label>
        <button type="button" onClick={exportCsv} disabled={!data} className="flex h-8 items-center gap-1.5 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold disabled:opacity-40"><Download size={15} aria-hidden="true" />Export</button>
      </div>

      {data && <p className="text-sm text-neutral-600">{nice(data.from)}{data.to !== data.from ? ` – ${nice(data.to)}` : ''} · {data.days} day{data.days > 1 ? 's' : ''}{compareName ? ` · compared with ${compareName}` : ''}{busy ? ' · updating…' : ''}</p>}
      {emptyBefore && data?.compareFrom && <p className="rounded-xl bg-neutral-100 px-3 py-2 text-sm text-neutral-700">No sales in {nice(data.compareFrom)} – {nice(data.compareTo as string)} to compare with{data.firstSale && data.compareTo && data.compareTo < data.firstSale ? ' (before opening day)' : ''}.</p>}
      {data?.firstSale && data.from < data.firstSale && <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">Sales start on {nice(data.firstSale)} (opening day), so days before that are empty.</p>}
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      {!data && !err && <p className="text-neutral-500">Adding up the sales…</p>}

      {data && (
        <>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            {([
              ['Net sales', usd(data.totals.netSales), data.totals.netSales, b?.netSales, false],
              ['Tickets', String(data.totals.tickets), data.totals.tickets, b?.tickets, false],
              ['Average ticket', usd(data.totals.averageTicket), data.totals.averageTicket, b?.averageTicket, false],
              ['Discounts, free, voids', usd(data.totals.discounts + data.totals.free + data.totals.voids), data.totals.discounts + data.totals.free + data.totals.voids, b ? b.discounts + b.free + b.voids : undefined, true],
            ] as const).map(([label, value, now, before, invert]) => (
              <div key={label} className="rounded-xl bg-neutral-100 p-3">
                <p className="text-xs text-neutral-600">{label}</p>
                <p className="text-2xl font-bold tabular-nums">{value}</p>
                <Change now={now} before={before} invert={invert} />
              </div>
            ))}
          </div>
          <p className="text-sm text-neutral-600">Breakfast / lunch {usd(data.totals.day)} <Change now={data.totals.day} before={b?.day} /> · Dinner {usd(data.totals.night)} <Change now={data.totals.night} before={b?.night} />{data.totals.refunds ? ` · Refunds −${usd(data.totals.refunds)}` : ''}</p>

          <div className="rounded-2xl border border-neutral-200 bg-white p-3">
            <p className="mb-2 flex flex-wrap items-center gap-3 text-xs text-neutral-600">
              Sales per {data.bucket}
              <span className="flex items-center gap-1"><span className="inline-block size-3 rounded-sm bg-sky-300" />Breakfast / lunch</span>
              <span className="flex items-center gap-1"><span className="inline-block size-3 rounded-sm bg-sky-700" />Dinner</span>
              {b && <span className="flex items-center gap-1"><span className="inline-block h-0.5 w-4 bg-amber-600" />{compare === 'last_year' ? 'Last year' : 'Period before'}</span>}
            </p>
            {data.trend.length > 0 && (() => {
              const n = data.trend.length; const W = 720; const H = 170; const pad = 22; const bw = Math.max(2, (W / n) * 0.7);
              const x = (i: number) => (W / n) * i + (W / n - bw) / 2;
              const y = (v: number) => H - pad - (v / maxTrend) * (H - pad - 6);
              const pts = !b ? '' : data.trend.map((t, i) => (t.before === null ? null : `${x(i) + bw / 2},${y(t.before)}`)).filter(Boolean).join(' ');
              const every = Math.ceil(n / 12);
              return (
                <svg viewBox={`0 0 ${W} ${H}`} className="h-44 w-full" role="img" aria-label={`Sales per ${data.bucket}`}>
                  {data.trend.map((t, i) => (
                    <g key={t.start}>
                      <title>{`${t.label}: ${usd(t.day + t.night)} (breakfast/lunch ${usd(t.day)}, dinner ${usd(t.night)})${t.before !== null ? `, before ${usd(t.before)}` : ''}`}</title>
                      <rect x={x(i)} y={y(t.day + t.night)} width={bw} height={Math.max(0, y(t.night) - y(t.day + t.night))} className="fill-sky-300" />
                      <rect x={x(i)} y={y(t.night)} width={bw} height={Math.max(0, H - pad - y(t.night))} className="fill-sky-700" />
                      {i % every === 0 && <text x={x(i) + bw / 2} y={H - 6} textAnchor="middle" className="fill-neutral-500 text-[10px]">{t.label}</text>}
                    </g>
                  ))}
                  {pts && <polyline points={pts} fill="none" stroke="#b45309" strokeWidth={2} />}
                  <line x1={0} x2={W} y1={H - pad} y2={H - pad} stroke="#d4d4d4" />
                  <text x={4} y={12} className="fill-neutral-500 text-[10px]">{usd0(maxTrend)}</text>
                </svg>
              );
            })()}
          </div>

          <div className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
            <div className="flex flex-wrap gap-1 border-b border-neutral-200 p-1.5" role="tablist">
              {TABS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={`rounded-lg px-3 py-1.5 text-sm font-semibold ${tab === id ? 'bg-neutral-900 text-white' : 'text-neutral-700 hover:bg-neutral-100'}`}>{label}</button>)}
            </div>
            {(tab === 'categories' || tab === 'items') && (() => {
              const rows = tab === 'categories' ? data.categories : showAllItems ? data.items : data.items.slice(0, 30);
              return (
                <>
                  <table className="w-full text-sm">
                    <thead className="bg-neutral-50 text-left text-xs text-neutral-500"><tr>
                      <th className="px-3 py-2">{tab === 'categories' ? 'Menu group' : 'Item'}</th>
                      {tab === 'items' && <th className="px-3 py-2">Group</th>}
                      <th className="px-3 py-2 text-right">Sold</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Share</th>{b && <th className="px-3 py-2 text-right">Change</th>}
                    </tr></thead>
                    <tbody>{rows.map((r) => (
                      <tr key={r.name} className="border-t border-neutral-100">
                        <td className="px-3 py-1.5 font-medium">{r.name}</td>
                        {tab === 'items' && <td className="px-3 py-1.5 text-neutral-500">{r.group}</td>}
                        <td className="px-3 py-1.5 text-right tabular-nums">{r.quantity}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">{usd(r.sales)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-neutral-600">{r.share}%</td>
                        {b && <td className="px-3 py-1.5 text-right"><Change now={r.sales} before={r.before} /></td>}
                      </tr>
                    ))}</tbody>
                  </table>
                  {tab === 'items' && data.items.length > 30 && <button type="button" onClick={() => setShowAllItems((v) => !v)} className="w-full border-t border-neutral-100 py-2 text-sm font-semibold text-neutral-700">{showAllItems ? 'Show top 30' : `Show all ${data.items.length} items`}</button>}
                  <p className="border-t border-neutral-100 px-3 py-2 text-xs text-neutral-500">Cost and profit per item show here once purchases are recorded. Items no longer on the menu show under &quot;Not in the menu now&quot;.</p>
                </>
              );
            })()}
            {tab === 'peak' && (() => {
              const maxH = Math.max(1, ...data.hours.map((h) => h.sales));
              const maxW = Math.max(1, ...data.weekdays.map((w) => w.average));
              return (
                <div className="grid gap-4 p-3 lg:grid-cols-2">
                  <div>
                    <p className="mb-1 text-sm font-semibold">By hour (when paid)</p>
                    {data.hours.map((h) => (
                      <div key={h.hour} className="flex items-center gap-2 text-sm">
                        <span className="w-12 tabular-nums text-neutral-600">{String(h.hour).padStart(2, '0')}:00</span>
                        <span className="h-3 rounded-sm bg-sky-600" style={{ width: `${Math.max(2, (h.sales / maxH) * 60)}%` }} />
                        <span className="tabular-nums">{usd0(h.sales)}</span><span className="text-xs text-neutral-500">{h.tickets} tickets</span>
                      </div>
                    ))}
                  </div>
                  <div>
                    <p className="mb-1 text-sm font-semibold">By weekday (average day)</p>
                    {data.weekdays.map((w) => (
                      <div key={w.day} className="flex items-center gap-2 text-sm">
                        <span className="w-12 text-neutral-600">{w.day}</span>
                        <span className="h-3 rounded-sm bg-sky-600" style={{ width: `${Math.max(2, (w.average / maxW) * 60)}%` }} />
                        <span className="tabular-nums">{usd0(w.average)}</span><span className="text-xs text-neutral-500">{w.tickets} tickets</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}
            {tab === 'staff' && (
              <table className="w-full text-sm">
                <thead className="bg-neutral-50 text-left text-xs text-neutral-500"><tr><th className="px-3 py-2">Who took the payment</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Tickets</th><th className="px-3 py-2 text-right">Average ticket</th></tr></thead>
                <tbody>{data.staff.map((s) => (
                  <tr key={s.name} className="border-t border-neutral-100"><td className="px-3 py-1.5 font-medium">{s.name}</td><td className="px-3 py-1.5 text-right tabular-nums">{usd(s.sales)}</td><td className="px-3 py-1.5 text-right tabular-nums">{s.tickets}</td><td className="px-3 py-1.5 text-right tabular-nums">{usd(s.averageTicket)}</td></tr>
                ))}</tbody>
              </table>
            )}
            {tab === 'payments' && (
              <table className="w-full text-sm">
                <thead className="bg-neutral-50 text-left text-xs text-neutral-500"><tr><th className="px-3 py-2">How paid</th><th className="px-3 py-2 text-right">Sales</th><th className="px-3 py-2 text-right">Payments</th><th className="px-3 py-2 text-right">Share</th></tr></thead>
                <tbody>{data.payments.map((p) => (
                  <tr key={p.method} className="border-t border-neutral-100"><td className="px-3 py-1.5 font-medium">{p.method}</td><td className="px-3 py-1.5 text-right tabular-nums">{usd(p.sales)}</td><td className="px-3 py-1.5 text-right tabular-nums">{p.count}</td><td className="px-3 py-1.5 text-right tabular-nums">{p.share}%</td></tr>
                ))}</tbody>
              </table>
            )}
          </div>
        </>
      )}
    </section>
  );
}
