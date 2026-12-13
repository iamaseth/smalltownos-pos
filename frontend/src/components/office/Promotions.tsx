'use client';

import { useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Office → Reports → Promotions and free items (owner only). Happy hour, discounts,
 * coupons, free items, removed items and events for any period: totals on top, then each one and grouped
 * by day and hour. Reads /api/office/promotions (services/promotions-report.ts).
 */

interface Group { name: string; count: number; amount: number; inside?: boolean }
interface Report {
  from: string; to: string; sales: number; givenAway: number; givenAwayShare: number;
  happyHour: {
    window: { start: string; end: string; name: string } | null; glasses: number; taken: number; fullPrice: number; givenUp: number;
    byItem: Group[]; byHour: Group[]; byWeekday: Group[]; outside: { glasses: number; givenUp: number };
    days: { date: string; glasses: number; taken: number; first: string; last: string; outside: number }[];
  };
  discounts: { count: number; amount: number; rows: { date: string; time: string; table: string; bill: number; percent: number | null; amount: number; by: string; reason: string }[]; byWeekday: Group[]; byHour: Group[]; byPerson: Group[]; byReason: Group[] };
  coupons: { code: string; name: string | null; active: boolean | null; uses: number; given: number; billTotals: number }[];
  freeItems: { count: number; amount: number; rows: { date: string; time: string; table: string; item: string; quantity: number; menuPrice: number; reason: string; approvedBy: string }[]; byReason: Group[]; byPerson: Group[]; byWeekday: Group[]; dayNight: Group[]; byItem: Group[] };
  removed: { count: number; amount: number; rows: { date: string; time: string; table: string; item: string; quantity: number; price: number; by: string; approvedBy: string | null; reason: string; minutesAfter: number }[]; byReason: Group[]; byPerson: Group[]; byWeekday: Group[]; afterOrdering: Group[] };
  events: { available: boolean; rows: { id: string; type: string; date: string; start: string; end: string; status: string; bills: number; sales: number; normal: number; normalWeeks: number; fees: number; freeItems: number; result: number; talent?: string[] }[]; byType: Group[]; byTalent?: Group[] };
}

const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usd0 = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const shift = (s: string, n: number) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const dayName = (s: string) => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not load the report.');
const box = 'rounded-2xl border border-neutral-200 bg-white';
const th = 'border-b border-neutral-200 bg-neutral-50 px-3 py-2 text-left text-xs font-semibold text-neutral-600';
const td = 'border-b border-neutral-100 px-3 py-2';
const right = 'text-right tabular-nums';

function Chips<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="tablist">
      {options.map(([k, label]) => (
        <button key={k} type="button" role="tab" aria-selected={value === k} onClick={() => onChange(k)}
          className={`h-9 rounded-full px-3 text-sm font-semibold ${value === k ? 'bg-neutral-900 text-white' : 'border border-neutral-200 bg-white text-neutral-700'}`}>{label}</button>
      ))}
    </div>
  );
}

function GroupTable({ rows, first, count = 'Items', empty = 'Nothing in this period.' }: { rows: Group[]; first: string; count?: string; empty?: string }) {
  if (rows.length === 0 || rows.every((r) => r.count === 0)) return <p className="text-sm text-neutral-600">{empty}</p>;
  return (
    <div className={`${box} overflow-x-auto`}>
      <table className="w-full text-sm">
        <thead><tr><th scope="col" className={th}>{first}</th><th scope="col" className={`${th} ${right}`}>{count}</th><th scope="col" className={`${th} ${right}`}>Amount</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.name}><th scope="row" className={`${td} text-left font-semibold`}>{r.name}</th><td className={`${td} ${right}`}>{r.count}</td><td className={`${td} ${right}`}>{usd(r.amount)}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

function Rows<T>({ rows, head, cells, limit }: { rows: T[]; head: string[]; cells: (r: T) => (string | number | null)[]; limit: number }) {
  const [all, setAll] = useState(false);
  if (rows.length === 0) return <p className="text-sm text-neutral-600">Nothing in this period.</p>;
  const shown = all ? rows : rows.slice(0, limit);
  const isNum = (h: string) => /^(Bill|Taken off|Price|Menu price|Qty|Min|Bills|Sales|Normal|Talent|Free|Result|%)/.test(h);
  return (
    <div className="space-y-2">
      <div className={`${box} overflow-x-auto`}>
        <table className="w-full text-sm">
          <thead><tr>{head.map((h) => <th key={h} scope="col" className={`${th} ${isNum(h) ? right : ''}`}>{h}</th>)}</tr></thead>
          <tbody>{shown.map((r, i) => <tr key={i}>{cells(r).map((c, j) => <td key={j} className={`${td} ${isNum(head[j] ?? '') ? right : ''}`}>{c ?? '—'}</td>)}</tr>)}</tbody>
        </table>
      </div>
      {rows.length > limit && <button type="button" onClick={() => setAll(!all)} className="text-sm font-semibold text-teal-800 underline">{all ? 'Show fewer' : `Show all ${rows.length}`}</button>}
    </div>
  );
}

function Bars({ rows }: { rows: Group[] }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <div className={`${box} p-4`}>
      <div className="flex h-44 items-end gap-1.5">
        {rows.map((r) => (
          <div key={r.name} className="flex h-full flex-1 flex-col justify-end" title={`${r.name}:00 — ${r.count}`}>
            <div className="rounded-t" style={{ height: `${Math.max(2, (r.count / max) * 100)}%`, background: r.inside ? '#0f766e' : '#ea580c' }} />
          </div>
        ))}
      </div>
      <div className="mt-1 flex gap-1.5 text-center text-[11px] text-neutral-600">
        {rows.map((r) => <span key={r.name} className="flex-1">{r.name.padStart(2, '0')}<br /><b className="text-neutral-900">{r.count}</b></span>)}
      </div>
      <p className="mt-2 text-xs text-neutral-600">Teal = inside happy hour, orange = outside.</p>
    </div>
  );
}

const Section = ({ id, title, sub, children }: { id: string; title: string; sub?: string; children: React.ReactNode }) => (
  <section id={id} className="scroll-mt-4 space-y-3" aria-label={title}>
    <div><h3 className="text-lg font-bold">{title}</h3>{sub && <p className="text-sm text-neutral-600">{sub}</p>}</div>
    {children}
  </section>
);

export function PromotionsView() {
  const today = iso(new Date());
  const [range, setRange] = useState<{ from: string; to: string }>({ from: shift(today, -29), to: today });
  const [data, setData] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hhView, setHh] = useState<'hour' | 'weekday' | 'day' | 'drink'>('hour');
  const [discView, setDisc] = useState<'each' | 'weekday' | 'hour' | 'person' | 'reason'>('each');
  const [freeView, setFree] = useState<'each' | 'reason' | 'person' | 'weekday' | 'daynight' | 'item'>('each');
  const [remView, setRem] = useState<'each' | 'reason' | 'person' | 'after' | 'weekday'>('each');
  const [evView, setEv] = useState<'type' | 'talent'>('type');

  useEffect(() => {
    let live = true;
    api.get<Report>('/office/promotions', { params: range })
      .then(({ data: d }) => { if (live) { setData(d); setErr(null); } })
      .catch((x) => { if (live) setErr(errText(x)); });
    return () => { live = false; };
  }, [range]);

  const presets = useMemo(() => {
    const first = `${today.slice(0, 7)}-01`;
    const lastMonthEnd = shift(first, -1);
    return [
      ['Last 7 days', { from: shift(today, -6), to: today }],
      ['Last 30 days', { from: shift(today, -29), to: today }],
      ['This month', { from: first, to: today }],
      ['Last month', { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd }],
    ] as [string, { from: string; to: string }][];
  }, [today]);

  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!data) return <p className="text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const hh = data.happyHour;
  const couponsGiven = data.coupons.reduce((s, c) => s + c.given, 0);
  const eventsResult = data.events.rows.filter((e) => e.status !== 'cancelled').reduce((s, e) => s + e.result, 0);
  const boxes: [string, string, string][] = [
    ['hh', 'Happy hour: price given up', usd0(hh.givenUp)],
    ['disc', 'Discounts on bills', usd0(data.discounts.amount)],
    ['free', 'Free items (menu price)', usd0(data.freeItems.amount)],
    ['removed', 'Removed after ordering', usd0(data.removed.amount)],
    ['coupons', 'Coupons used', usd0(couponsGiven)],
    ['events', 'Events: result', data.events.rows.length ? usd0(eventsResult) : '—'],
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-2">
        {presets.map(([label, r]) => (
          <button key={label} type="button" onClick={() => setRange(r)}
            className={`h-10 rounded-lg px-3 text-sm font-semibold ${range.from === r.from && range.to === r.to ? 'bg-neutral-900 text-white' : 'border border-neutral-200 bg-white'}`}>{label}</button>
        ))}
        <label className="text-xs font-semibold text-neutral-600">From<input type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} className="block h-10 rounded-lg border border-neutral-300 bg-white px-2 text-sm" /></label>
        <label className="text-xs font-semibold text-neutral-600">To<input type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} className="block h-10 rounded-lg border border-neutral-300 bg-white px-2 text-sm" /></label>
      </div>
      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {boxes.map(([id, label, value]) => (
          <button key={id} type="button" onClick={() => go(`promo-${id}`)} className={`${box} flex items-center justify-between px-4 py-3 text-left`}>
            <span className="text-sm text-neutral-700">{label} ›</span><span className="text-xl font-bold tabular-nums">{value}</span>
          </button>
        ))}
      </div>
      <p className="-mt-3 text-sm text-neutral-600">Sales {dayName(data.from)} – {dayName(data.to)}: {usd0(data.sales)}. Discounts, free items and coupons together: {usd0(data.givenAway)}, {data.givenAwayShare}% of sales.</p>

      <Section id="promo-hh" title="Happy hour" sub={hh.window ? `Set on the till: every day ${hh.window.start}–${hh.window.end}. ${hh.glasses} glasses, ${usd(hh.taken)} taken, ${usd(hh.fullPrice)} at full price.` : 'No happy hour is set up.'}>
        {hh.outside.glasses > 0 && (
          <p className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-orange-900"><b>{hh.outside.glasses} glasses at happy-hour price were rung outside {hh.window?.start}–{hh.window?.end}</b> with the old separate happy-hour buttons ({usd(hh.outside.givenUp)} given up). Hide those buttons in Products: the normal draft buttons change price by themselves.</p>
        )}
        <Chips value={hhView} onChange={setHh} options={[['hour', 'By hour'], ['weekday', 'By day of the week'], ['day', 'Each day'], ['drink', 'By drink']]} />
        {hhView === 'hour' && <Bars rows={hh.byHour} />}
        {hhView === 'weekday' && <GroupTable rows={hh.byWeekday} first="Day" count="Glasses" />}
        {hhView === 'drink' && <GroupTable rows={hh.byItem} first="Drink" count="Glasses" />}
        {hhView === 'day' && <Rows rows={hh.days} limit={14} head={['Day', 'Qty', 'Taken off', 'First', 'Last', 'Outside the hours']}
          cells={(d) => [dayName(d.date), d.glasses, usd(d.taken), d.first, d.last, d.outside ? `${d.outside} glasses` : '—']} />}
      </Section>

      <Section id="promo-disc" title="Discounts on bills" sub={`${data.discounts.count} bills, ${usd(data.discounts.amount)} taken off. Coupons are listed separately.`}>
        <Chips value={discView} onChange={setDisc} options={[['each', 'Each one'], ['weekday', 'By day of the week'], ['hour', 'By hour'], ['person', 'By person'], ['reason', 'By reason']]} />
        {discView === 'each' && <Rows rows={data.discounts.rows} limit={25} head={['When', 'Table', 'Bill', '%', 'Taken off', 'Given by', 'Reason']}
          cells={(r) => [`${dayName(r.date)} ${r.time}`, r.table, usd(r.bill), r.percent != null ? `${r.percent}%` : 'amount', usd(r.amount), r.by, r.reason]} />}
        {discView === 'weekday' && <GroupTable rows={data.discounts.byWeekday} first="Day" count="Bills" />}
        {discView === 'hour' && <GroupTable rows={data.discounts.byHour.map((g) => ({ ...g, name: `${g.name.padStart(2, '0')}:00` }))} first="Hour" count="Bills" />}
        {discView === 'person' && <GroupTable rows={data.discounts.byPerson} first="Given by" count="Bills" />}
        {discView === 'reason' && <GroupTable rows={data.discounts.byReason} first="Reason" count="Bills" />}
      </Section>

      <Section id="promo-coupons" title="Coupons" sub="Each coupon code: how often used, money given, and the sales on those bills.">
        {data.coupons.length === 0 ? <p className="text-sm text-neutral-600">No coupons set up yet. Make one in Settings → Coupons; it shows here once used.</p> : (
          <Rows rows={data.coupons} limit={30} head={['Code', 'What it is', 'Qty', 'Taken off', 'Sales on those bills']}
            cells={(c) => [c.code, c.name ?? '—', c.uses, usd(c.given), usd(c.billTotals)]} />
        )}
      </Section>

      <Section id="promo-free" title="Free items" sub={`${data.freeItems.count} items, ${usd(data.freeItems.amount)} at menu price. Real cost appears once recipes are confirmed.`}>
        <Chips value={freeView} onChange={setFree} options={[['each', 'Each one'], ['reason', 'By reason'], ['person', 'By person'], ['weekday', 'By day of the week'], ['daynight', 'Day or night'], ['item', 'By item']]} />
        {freeView === 'each' && <Rows rows={data.freeItems.rows} limit={25} head={['When', 'Table', 'Item', 'Qty', 'Menu price', 'Reason', 'Approved by']}
          cells={(r) => [`${dayName(r.date)} ${r.time}`, r.table, r.item, r.quantity, usd(r.menuPrice), r.reason, r.approvedBy]} />}
        {freeView === 'reason' && <GroupTable rows={data.freeItems.byReason} first="Reason" />}
        {freeView === 'person' && <GroupTable rows={data.freeItems.byPerson} first="Approved by" />}
        {freeView === 'weekday' && <GroupTable rows={data.freeItems.byWeekday} first="Day" />}
        {freeView === 'daynight' && <GroupTable rows={data.freeItems.dayNight} first="When" />}
        {freeView === 'item' && <GroupTable rows={data.freeItems.byItem} first="Item" />}
      </Section>

      <Section id="promo-removed" title="Removed after ordering" sub={`${data.removed.count} items, ${usd(data.removed.amount)} at menu price.`}>
        <Chips value={remView} onChange={setRem} options={[['each', 'Each one'], ['reason', 'By reason'], ['person', 'By person'], ['after', 'How soon after ordering'], ['weekday', 'By day of the week']]} />
        {remView === 'each' && <Rows rows={data.removed.rows} limit={25} head={['When', 'Table', 'Item', 'Qty', 'Price', 'By', 'Approved by', 'Reason', 'Min after']}
          cells={(r) => [`${dayName(r.date)} ${r.time}`, r.table, r.item, r.quantity, usd(r.price), r.by, r.approvedBy, r.reason, r.minutesAfter]} />}
        {remView === 'reason' && <GroupTable rows={data.removed.byReason} first="Reason" />}
        {remView === 'person' && <GroupTable rows={data.removed.byPerson} first="Removed by" />}
        {remView === 'after' && <GroupTable rows={data.removed.afterOrdering} first="Removed" />}
        {remView === 'weekday' && <GroupTable rows={data.removed.byWeekday} first="Day" />}
      </Section>

      <Section id="promo-events" title="Events" sub="Sales while each event was on (plus an hour after), against the average of the 4 same weekdays before at the same hours, minus talent fees and event free items.">
        {!data.events.available || data.events.rows.length === 0 ? <p className="text-sm text-neutral-600">No events in this period. Events put on Office → Events show here.</p> : (
          <>
            <Rows rows={data.events.rows} limit={30} head={['Event', 'When', 'Bills', 'Sales during it', 'Normal for that time', 'Talent fees', 'Free items', 'Result']}
              cells={(e) => [`${e.status === 'cancelled' ? `${e.type} (cancelled)` : e.type}${e.talent?.length ? ` · ${e.talent.join(', ')}` : ''}`, `${dayName(e.date)} ${e.start}–${e.end}`, e.bills, usd(e.sales), e.normalWeeks ? usd(e.normal) : 'no earlier weeks', usd(e.fees), usd(e.freeItems), usd(e.result)]} />
            <Chips value={evView} onChange={setEv} options={[['type', 'By event type'], ['talent', 'By performer or teacher']]} />
            {evView === 'type' && <GroupTable rows={data.events.byType} first="Event type" count="Events" />}
            {evView === 'talent' && <GroupTable rows={data.events.byTalent ?? []} first="Performer or teacher" count="Events" />}
          </>
        )}
      </Section>
    </div>
  );
}
