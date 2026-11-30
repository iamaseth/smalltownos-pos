'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, Download } from 'lucide-react';
import api from '@/lib/api';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

interface UsageLine {
  supply_id: string; name: string; name_km: string | null; group_name: string | null; base_unit: string;
  used: number; per_day: number; unit_cost: number | null; cost: number | null;
  used_by: { product: string; quantity: number }[];
}
interface UsageData {
  range: { from: string; to: string; days: number };
  lines: UsageLine[];
  totals: { ingredients: number; cost: number; missing_cost: number };
  coverage: { sales: number; with_recipe: number; product_stock: number; percent: number | null };
  missing_recipes: { product: string; quantity: number; sales: number }[];
}
type Period = 'day' | 'week' | 'month';

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s: string) => new Date(`${s}T12:00:00`);

function rangeFor(period: Period, anchor: string): [string, string] {
  const d = parse(anchor);
  if (period === 'day') return [anchor, anchor];
  if (period === 'week') {
    const monday = new Date(d);
    monday.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    return [iso(monday), iso(sunday)];
  }
  return [iso(new Date(d.getFullYear(), d.getMonth(), 1)), iso(new Date(d.getFullYear(), d.getMonth() + 1, 0))];
}

function shift(period: Period, anchor: string, step: number): string {
  const d = parse(anchor);
  if (period === 'day') d.setDate(d.getDate() + step);
  else if (period === 'week') d.setDate(d.getDate() + 7 * step);
  else return iso(new Date(d.getFullYear(), d.getMonth() + step, 1));
  return iso(d);
}

function rangeLabel(period: Period, [from, to]: [string, string]): string {
  const f = parse(from);
  if (period === 'day') return f.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  if (period === 'month') return f.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const t = parse(to);
  return `${f.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} – ${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

const UNIT_SHOW: Record<string, { div: number; unit: string; above: number }> = {
  g: { div: 1000, unit: 'kg', above: 1000 },
  ml: { div: 1000, unit: 'L', above: 1000 },
};

function qty(value: number, baseUnit: string): string {
  const big = UNIT_SHOW[baseUnit];
  const [v, u] = big && Math.abs(value) >= big.above ? [value / big.div, big.unit] : [value, baseUnit];
  const digits = Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2;
  return `${Number(v.toFixed(digits)).toLocaleString('en-GB')} ${u}`;
}

const NO_GROUP = 'Other ingredients';
const UNREAD_KEY = '__none__';

export function UsageReport() {
  const fmt = useFormatCurrency();
  const [period, setPeriod] = useState<Period>('week');
  const [anchor, setAnchor] = useState(() => iso(new Date()));
  const [group, setGroup] = useState('');
  const [search, setSearch] = useState('');
  const [result, setResult] = useState<{ key: string; data: UsageData | null; error: string | null }>({ key: UNREAD_KEY, data: null, error: null });
  const range = rangeFor(period, anchor);
  const key = range.join('|');
  const loading = result.key !== key;
  const data = result.data;

  useEffect(() => {
    let cancelled = false;
    const [from, to] = key.split('|');
    api.get('/reports/usage', { params: { from, to } })
      .then(({ data: body }) => { if (!cancelled) setResult({ key, data: body as UsageData, error: null }); })
      .catch((caught) => {
        if (!cancelled) setResult({ key, data: null, error: (caught as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not load the usage report' });
      });
    return () => { cancelled = true; };
  }, [key]);

  const groups = useMemo(() => [...new Set((data?.lines ?? []).map((l) => l.group_name ?? NO_GROUP))], [data]);
  const sections = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const lines = (data?.lines ?? []).filter((l) =>
      (!group || (l.group_name ?? NO_GROUP) === group)
      && (!needle || l.name.toLowerCase().includes(needle) || (l.name_km ?? '').includes(search.trim())));
    const map = new Map<string, UsageLine[]>();
    for (const line of lines) {
      const name = line.group_name ?? NO_GROUP;
      map.set(name, [...(map.get(name) ?? []), line]);
    }
    return [...map.entries()].map(([name, items]) => ({
      name, items, cost: items.reduce((sum, l) => sum + (l.cost ?? 0), 0),
    }));
  }, [data, group, search]);

  const downloadCsv = () => {
    if (!data) return;
    const cell = (v: string | number) => {
      const text = String(v);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows = [
      ['Group', 'Ingredient', 'Khmer name', 'Used', 'Unit', 'Per day', 'Cost each', 'Est. cost', 'Used by'],
      ...data.lines.map((l) => [
        l.group_name ?? '', l.name, l.name_km ?? '', l.used, l.base_unit, l.per_day,
        l.unit_cost ?? '', l.cost ?? '', l.used_by.map((u) => `${u.product} ${u.quantity}`).join('; '),
      ]),
    ];
    const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ingredient-usage-${data.range.from}-to-${data.range.to}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const percent = data?.coverage.percent ?? null;
  const pill = (on: boolean) => `h-11 rounded-lg px-5 text-base font-bold ${on ? 'bg-foreground text-background' : 'text-foreground hover:bg-muted'}`;
  const chip = (on: boolean) => `h-11 rounded-full border px-4 text-sm font-semibold ${on ? 'border-foreground bg-foreground text-background' : 'border-border bg-card text-foreground hover:bg-muted'}`;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold">Ingredient usage</h1>
            <span className="rounded-full border border-orange-300 bg-orange-100 px-3 py-1 text-sm font-bold text-orange-900">Estimate</span>
          </div>
          <p className="text-sm text-muted-foreground">What sales used, from each item&apos;s recipe. Not a stock count.</p>
        </div>
        <button type="button" onClick={downloadCsv} disabled={!data || data.lines.length === 0}
          className="flex h-11 items-center gap-2 rounded-xl border border-border bg-card px-4 text-sm font-semibold hover:bg-muted disabled:opacity-50">
          <Download className="h-4 w-4" aria-hidden /> Download CSV
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-border bg-card p-4">
        <div className="flex gap-1 rounded-xl bg-muted p-1" role="group" aria-label="Period">
          {([['day', 'Day'], ['week', 'Week'], ['month', 'Month']] as const).map(([value, label]) => (
            <button key={value} type="button" aria-pressed={period === value} onClick={() => setPeriod(value)} className={pill(period === value)}>{label}</button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Previous period" onClick={() => setAnchor(shift(period, anchor, -1))}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card hover:bg-muted"><ChevronLeft className="h-5 w-5" aria-hidden /></button>
          <span className="min-w-48 text-center text-base font-semibold">{rangeLabel(period, range)}</span>
          <button type="button" aria-label="Next period" onClick={() => setAnchor(shift(period, anchor, 1))}
            className="flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card hover:bg-muted"><ChevronRight className="h-5 w-5" aria-hidden /></button>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          Search
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Chicken, beer…"
            className="h-11 w-52 rounded-xl border border-border bg-background px-3 text-base text-foreground" />
        </label>
      </div>

      {result.error && <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">{result.error}</p>}
      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}

      {data && !loading && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1 rounded-2xl border border-border bg-card p-4">
              <p className="text-sm font-semibold text-muted-foreground">Estimated cost used</p>
              <p className="text-3xl font-bold">{fmt(data.totals.cost)}</p>
              <p className="text-sm text-muted-foreground">Today&apos;s cost, priced ingredients only</p>
            </div>
            <div className="space-y-1 rounded-2xl border border-border bg-card p-4">
              <p className="text-sm font-semibold text-muted-foreground">Ingredients used</p>
              <p className="text-3xl font-bold">{data.totals.ingredients}</p>
              <p className="text-sm text-muted-foreground">{data.totals.missing_cost} have no cost yet</p>
            </div>
            <div className="space-y-2 rounded-2xl border border-orange-300 bg-orange-50 p-4 text-orange-900">
              <p className="text-sm font-semibold">Sales with a recipe</p>
              <p className="text-3xl font-bold">{percent === null ? '—' : `${percent}%`}</p>
              {percent !== null && (
                <div className="h-2.5 overflow-hidden rounded-full bg-orange-200" role="img" aria-label={`${percent} percent of sales have a recipe`}>
                  <div className="h-2.5 bg-orange-700" style={{ width: `${percent}%` }} />
                </div>
              )}
              <p className="text-sm">{percent === null ? 'No sales in this period' : `${100 - percent}% of sales use nothing in this report`}</p>
            </div>
          </div>

          {data.missing_recipes.length > 0 && (
            <div className="space-y-3 rounded-2xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-bold">Best sellers with no recipe</h2>
                <Link href="/products" className="text-sm font-semibold text-blue-700 hover:underline">Add recipes in Menu ›</Link>
              </div>
              <ul className="flex flex-wrap gap-2">
                {data.missing_recipes.map((m) => (
                  <li key={m.product} className="flex h-11 items-center gap-2 rounded-xl border border-border px-3 text-sm">
                    <span className="font-semibold">{m.product}</span><span className="text-muted-foreground">{m.quantity} sold</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {groups.length > 1 && (
            <div className="flex flex-wrap gap-2" role="group" aria-label="Group">
              <button type="button" aria-pressed={!group} onClick={() => setGroup('')} className={chip(!group)}>All</button>
              {groups.map((g) => (
                <button key={g} type="button" aria-pressed={group === g} onClick={() => setGroup(g)} className={chip(group === g)}>{g}</button>
              ))}
            </div>
          )}

          {data.lines.length === 0 ? (
            <p className="rounded-2xl border border-border bg-card p-6 text-center text-muted-foreground">No ingredients were used by sales in this period.</p>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-border bg-card">
              <table className="w-full min-w-[760px] text-base">
                <thead>
                  <tr className="text-left text-sm text-muted-foreground">
                    <th className="px-4 py-3 font-semibold">Ingredient</th>
                    <th className="px-4 py-3 text-right font-semibold">Used</th>
                    <th className="px-4 py-3 text-right font-semibold">Per day</th>
                    <th className="px-4 py-3 text-right font-semibold">Est. cost</th>
                    <th className="px-4 py-3 font-semibold">Used by</th>
                  </tr>
                </thead>
                {sections.map((section) => (
                  <tbody key={section.name}>
                    <tr className="border-t border-border bg-muted/50">
                      <td colSpan={5} className="px-4 py-2 text-sm font-bold uppercase tracking-wide">{section.name} <span className="font-semibold normal-case tracking-normal text-muted-foreground">· {fmt(section.cost)}</span></td>
                    </tr>
                    {section.items.map((l) => (
                      <tr key={l.supply_id} className="border-t border-border">
                        <td className="px-4 py-3 font-semibold">{l.name}{l.name_km && <div className="text-xs font-medium text-muted-foreground">{l.name_km}</div>}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-right font-bold">{qty(l.used, l.base_unit)}</td>
                        <td className="whitespace-nowrap px-4 py-3 text-right text-muted-foreground">{data.range.days === 1 ? '—' : qty(l.per_day, l.base_unit)}</td>
                        <td className={`whitespace-nowrap px-4 py-3 text-right ${l.cost === null ? 'font-semibold text-orange-800' : ''}`}>{l.cost === null ? 'No cost set' : fmt(l.cost)}</td>
                        <td className="px-4 py-3 text-sm">{l.used_by.slice(0, 4).map((u) => `${u.product} ${qty(u.quantity, l.base_unit)}`).join(' · ')}{l.used_by.length > 4 ? ` · +${l.used_by.length - 4} more` : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
          )}

          <p className="text-sm text-muted-foreground">
            From sales and recipes only; this report changes nothing. A recipe change counts from that day on.
            {data.coverage.product_stock > 0 && ` Items tracked as product stock (${fmt(data.coverage.product_stock)} of sales) are not in this report.`}
          </p>
        </>
      )}
    </div>
  );
}
