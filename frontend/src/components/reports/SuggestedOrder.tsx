'use client';

import { useEffect, useState } from 'react';
import { Check, Printer } from 'lucide-react';
import api from '@/lib/api';

interface SuggestedLine {
  supply_id: string; name: string; name_km: string | null; base_unit: string; usual_vendor_name: string | null;
  area: 'kitchen' | 'bar' | 'both'; order_unit: string; per_day: number; suggested: number; estimate: boolean; used_by: string[];
}
interface SuggestedOrderData {
  days: number; cover: number; from: string; to: string;
  units_sold: number; units_with_recipe: number; coverage_percent: number | null; lines: SuggestedLine[];
}
type Area = 'kitchen' | 'bar';

const COVER = [{ value: 1, label: 'Today' }, { value: 2, label: '2 days' }, { value: 3, label: '3 days' }, { value: 7, label: 'Week' }];
const LOOK_BACK = [{ value: 1, label: 'Yesterday' }, { value: 7, label: 'Average of last 7 days' }, { value: 14, label: 'Average of last 14 days' }];
const unitText = (u: string) => (u === 'each' ? '' : u === 'l' ? 'L' : u);
const shortDate = (s: string) => new Date(`${s}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

function Choice<T extends string | number>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }> }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((o) => (
        <button key={String(o.value)} type="button" onClick={() => onChange(o.value)}
          className={`h-10 rounded-xl border-2 px-4 text-sm font-bold ${value === o.value ? 'border-foreground bg-foreground text-background' : 'border-border bg-card hover:bg-muted'}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Reports → Suggested order. Read-only estimate from sales × recipes (Draft recipes too). Prints a sheet to check and order from. */
export function SuggestedOrder() {
  const [area, setArea] = useState<Area>('kitchen');
  const [cover, setCover] = useState(1);
  const [days, setDays] = useState(1);
  const [data, setData] = useState<SuggestedOrderData | null>(null);
  const [failed, setFailed] = useState(false);
  const [off, setOff] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let live = true;
    api.get('/reports/suggested-order', { params: { area, cover, days } })
      .then((res) => { if (live) { setData(res.data); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [area, cover, days]);

  const lines = data?.lines ?? [];
  const printed = lines.filter((l) => !off[l.supply_id]);
  const title = days === 1 && data
    ? `${area === 'kitchen' ? 'Kitchen' : 'Bar'} · used on ${shortDate(data.from)} · buy back`
    : `${area === 'kitchen' ? 'Kitchen' : 'Bar'} order · ${COVER.find((c) => c.value === cover)?.label ?? `${cover} days`}`;

  return (
    <div className="space-y-4">
      <div className="space-y-3 print:hidden">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold">What was used: buy it back</h2>
            <p className="text-sm text-muted-foreground">Worked out from what was sold and the menu recipes. Estimate: recipes are still drafts.</p>
          </div>
          <button type="button" onClick={() => window.print()} disabled={printed.length === 0}
            className="flex h-11 items-center gap-2 rounded-xl bg-foreground px-5 text-base font-bold text-background disabled:opacity-40">
            <Printer size={18} /> Print {printed.length} items
          </button>
        </div>
        <Choice value={area} onChange={(v) => { setArea(v); setOff({}); }} options={[{ value: 'kitchen' as Area, label: 'Kitchen' }, { value: 'bar' as Area, label: 'Bar' }]} />
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-semibold">Used</span>
          <Choice value={days} onChange={(v) => { setDays(v); if (v === 1) setCover(1); }} options={LOOK_BACK} />
        </div>
        {days > 1 && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-semibold">Enough for</span>
            <Choice value={cover} onChange={setCover} options={COVER} />
          </div>
        )}
        {data && (
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
            {days === 1
              ? `What the menu used on ${shortDate(data.from)} (business day from 06:00), rounded up.`
              : `Average use per day from ${shortDate(data.from)} to ${shortDate(data.to)}, times ${cover === 1 ? 'one day' : `${cover} days`}, rounded up.`}
            {data.coverage_percent !== null && ` ${data.coverage_percent}% of items sold have a recipe.`}
            {' '}It does not know what is already in the fridge: check before ordering. Untick anything you do not need.
          </p>
        )}
        {failed && <p className="text-sm text-rose-700">Could not load the sales. Try again.</p>}
        {!data && !failed && <p className="text-sm text-muted-foreground">Adding up sales…</p>}
        {data && lines.length === 0 && <p className="text-sm text-muted-foreground">No sales with recipes in these days.</p>}
      </div>

      {lines.length > 0 && (
        <div className="print:text-black">
          <div className="hidden print:mb-2 print:block">
            <p className="text-lg font-bold">{title}</p>
            <p className="text-xs">From sales and draft recipes · Estimate · Check the fridge, write what you buy in the last column</p>
          </div>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b-2 border-foreground text-left print:border-black">
                <th className="w-10 py-2 print:hidden" />
                <th className="py-2">Item</th>
                {days > 1 && <th className="py-2 text-right print:hidden">A day</th>}
                <th className="py-2 text-right">{days === 1 ? 'Used' : 'Suggested'}</th>
                <th className="hidden w-28 py-2 text-center print:table-cell">Buy</th>
                <th className="py-2 pl-3 print:hidden">Used in</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => {
                const on = !off[l.supply_id];
                return (
                  <tr key={l.supply_id} className={`border-b border-border print:border-neutral-400 ${on ? '' : 'opacity-40 print:hidden'}`}>
                    <td className="py-2 print:hidden">
                      <button type="button" aria-label={on ? 'Leave out' : 'Include'} onClick={() => setOff({ ...off, [l.supply_id]: on })}
                        className={`flex h-7 w-7 items-center justify-center rounded-md border-2 ${on ? 'border-foreground bg-foreground text-background' : 'border-border'}`}>
                        {on && <Check size={16} />}
                      </button>
                    </td>
                    <td className="py-1.5">
                      {l.name_km && <div className="text-base font-semibold leading-tight print:text-lg">{l.name_km}</div>}
                      <div className={l.name_km ? 'text-xs text-muted-foreground print:text-black' : 'font-semibold'}>
                        {l.name}{l.area === 'both' ? ' · kitchen + bar' : ''}
                      </div>
                    </td>
                    {days > 1 && <td className="py-2 text-right tabular-nums text-muted-foreground print:hidden">{l.per_day} {unitText(l.order_unit)}</td>}
                    <td className="py-2 text-right text-base font-bold tabular-nums print:text-lg">{l.suggested} {unitText(l.order_unit)}</td>
                    <td className="hidden py-2 print:table-cell"><div className="mx-auto h-8 w-24 border border-black" /></td>
                    <td className="max-w-xs truncate py-2 pl-3 text-xs text-muted-foreground print:hidden">{l.used_by.join(', ')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
