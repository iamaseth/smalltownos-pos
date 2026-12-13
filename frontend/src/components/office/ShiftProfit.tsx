'use client';

/**
 * BackStreet Riverside — Shift report: morning (08:00–17:00) and evening (17:00–close), what each
 * brings in and costs, and what is left. Office and managers with "reports · shift". Who usually works
 * which shift (and each person's daily cost) only with "staff · pay". Settings only for Office.
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';

type Shift = 'morning' | 'evening';
type Usual = 'morning' | 'evening' | 'both' | 'off';
interface N { sales: number; bills: number; discounts: number; freeItems: number; food: number; labour: number; events: number; staffFood: number; fixed: number; costs: number; left: number; labourPct: number | null; marketPayouts: number }
interface Person { userId: string; name: string; shift: Usual; daysOff: number[]; dailyCost: number | null }
interface Settings { morningStart: string; morningEnd: string; closeAt: string; foodPct: number; redLabourPct: number }
interface Report {
  from: string; to: string; settings: Settings;
  days: { date: string; weekday: string; morning: N; evening: N }[];
  totals: Record<Shift, N>; perDay: Record<Shift, N>;
  byWeekday: { weekday: string; days: number; morning: N; evening: N }[];
  byHour: { hour: number; shift: Shift; sales: number }[];
  labourSetUp: boolean; fixedCosts: { name: string; usd: number }[];
  events: { date: string; shift: Shift; type: string; fees: number }[];
  people: Person[] | null;
}

const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 100 ? 2 : 0, minimumFractionDigits: 0 })}`;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const local = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d; };
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';

function presets(): [string, string, string][] {
  const today = local();
  const y = new Date(today); y.setUTCDate(y.getUTCDate() - 1);
  const back = (n: number) => { const d = new Date(y); d.setUTCDate(d.getUTCDate() - (n - 1)); return ymd(d); };
  const monthStart = `${ymd(today).slice(0, 8)}01`;
  const lmEnd = new Date(`${monthStart}T12:00:00Z`); lmEnd.setUTCDate(0);
  return [['Last 7 days', back(7), ymd(y)], ['Last 30 days', back(30), ymd(y)], ['This month', monthStart, ymd(today)], ['Last month', `${ymd(lmEnd).slice(0, 8)}01`, ymd(lmEnd)]];
}

const LINES: [keyof N, string, string][] = [
  ['food', 'Food and drink', 'estimated % of sales and free items'],
  ['labour', 'Labour', 'by who usually works this shift'],
  ['events', 'Events', 'talent fees and performers’ free drinks'],
  ['staffFood', 'Staff food', 'staff meals and cash for staff food'],
  ['fixed', 'Fixed costs', 'rent, power… from Payables, by hours open'],
];

export function ShiftProfitView() {
  const P = useMemo(() => presets(), []);
  const [range, setRange] = useState<[string, string]>([P[1][1], P[1][2]]);
  const [data, setData] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [wd, setWd] = useState<Shift>('morning');
  const load = useCallback(() => {
    api.get<Report>('/shift-profit', { params: { from: range[0], to: range[1] } }).then(({ data }) => { setData(data); setErr(null); }).catch((e) => setErr(errText(e)));
  }, [range]);
  useEffect(() => { load(); }, [load]);

  const red = data?.settings.redLabourPct ?? 33;
  const maxHour = Math.max(1, ...(data?.byHour.map((h) => h.sales) ?? [1]));
  return (
    <section aria-label="Shift report" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {P.map(([label, a, b]) => (
          <button key={label} type="button" onClick={() => setRange([a, b])} className={`h-9 rounded-lg px-3 text-sm font-semibold ${range[0] === a && range[1] === b ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white'}`}>{label}</button>
        ))}
        <input type="date" value={range[0]} onChange={(e) => setRange([e.target.value, range[1]])} aria-label="From" className="h-9 rounded-lg border border-neutral-300 px-2 text-sm" />
        <input type="date" value={range[1]} onChange={(e) => setRange([range[0], e.target.value])} aria-label="To" className="h-9 rounded-lg border border-neutral-300 px-2 text-sm" />
      </div>
      {err && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{err}</p>}
      {!data && !err && <p className="text-sm text-neutral-500">Loading…</p>}
      {data && (
        <>
          {!data.labourSetUp && (
            <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Labour shows $0 until salaries are entered (Staff → Pay) and each person&apos;s usual shift is set{data.people ? ' (below)' : ' by the owner'}. Hours from the fingerprint machine come later.</p>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            {(['morning', 'evening'] as Shift[]).map((sh) => {
              const n = data.perDay[sh];
              return (
                <div key={sh} className="rounded-2xl border border-neutral-200 bg-white p-4">
                  <p className="text-sm text-neutral-600">{sh === 'morning' ? `Morning ${data.settings.morningStart}–${data.settings.morningEnd}` : `Evening ${data.settings.morningEnd}–close`} · per day</p>
                  <p className="text-2xl font-bold tabular-nums">{usd(n.sales)} <span className="text-sm font-normal text-neutral-500">sales · {n.bills} bills</span></p>
                  <table className="mt-2 w-full text-sm">
                    <tbody>
                      {LINES.map(([k, label, hint]) => (
                        <tr key={k} className="border-t border-neutral-100">
                          <td className="py-1">{label} <span className="text-xs text-neutral-500">· {hint}</span></td>
                          <td className={`py-1 text-right tabular-nums ${k === 'labour' && n.labourPct != null && n.labourPct > red ? 'font-semibold text-red-700' : ''}`}>{(n[k] as number) ? `−${usd(n[k] as number)}` : '—'}{k === 'labour' && n.labourPct != null && n.labour > 0 ? ` (${n.labourPct}%)` : ''}</td>
                        </tr>
                      ))}
                      <tr className="border-t border-neutral-300 font-bold"><td className="py-1">Left</td><td className={`py-1 text-right tabular-nums ${n.left < 0 ? 'text-red-700' : 'text-emerald-700'}`}>{usd(n.left)}</td></tr>
                    </tbody>
                  </table>
                  <p className="mt-1 text-xs text-neutral-500">Discounts {usd(n.discounts)} (already off sales) · free items {usd(n.freeItems)} menu value · cash for market and supplies {usd(n.marketPayouts)} (inside food cost, not taken off again)</p>
                </div>
              );
            })}
          </div>

          <div className="rounded-2xl border border-neutral-200 bg-white p-3">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="font-bold">By day of the week · average per day</h3>
              <div className="flex gap-1">{(['morning', 'evening'] as Shift[]).map((sh) => <button key={sh} type="button" onClick={() => setWd(sh)} className={`h-8 rounded-lg px-3 text-xs font-semibold ${wd === sh ? 'bg-neutral-900 text-white' : 'border border-neutral-300'}`}>{sh === 'morning' ? 'Morning' : 'Evening'}</button>)}</div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-neutral-500"><tr><th className="py-1 text-left">Day</th><th className="text-right">Sales</th><th className="text-right">Bills</th><th className="text-right">Food</th><th className="text-right">Labour</th><th className="text-right">Labour %</th><th className="text-right">Events</th><th className="text-right">Other costs</th><th className="text-right">Left</th></tr></thead>
                <tbody>
                  {data.byWeekday.map((w) => {
                    const n = w[wd];
                    const hot = n.labourPct != null && n.labour > 0 && n.labourPct > red;
                    return (
                      <tr key={w.weekday} className={`border-t border-neutral-100 tabular-nums ${hot ? 'bg-red-50' : ''}`}>
                        <td className="py-1">{w.weekday} <span className="text-xs text-neutral-500">({w.days})</span></td>
                        <td className="text-right">{usd(n.sales)}</td><td className="text-right">{n.bills}</td><td className="text-right">{usd(n.food)}</td>
                        <td className="text-right">{usd(n.labour)}</td><td className={`text-right ${hot ? 'font-semibold text-red-700' : ''}`}>{n.labour > 0 && n.labourPct != null ? `${n.labourPct}%` : '—'}</td>
                        <td className="text-right">{usd(n.events)}</td><td className="text-right">{usd(n.staffFood + n.fixed)}</td>
                        <td className={`text-right font-semibold ${n.left < 0 ? 'text-red-700' : ''}`}>{usd(n.left)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-1 text-xs text-neutral-500">Red = labour over {red}% of sales.</p>
          </div>

          <div className="rounded-2xl border border-neutral-200 bg-white p-3">
            <h3 className="mb-2 font-bold">Sales by hour · average per day</h3>
            <ul className="space-y-1">
              {data.byHour.map((h) => (
                <li key={`${h.hour}-${h.shift}`} className="grid grid-cols-[3rem_1fr_4rem] items-center gap-2 text-sm tabular-nums">
                  <span>{String(h.hour).padStart(2, '0')}:00</span>
                  <span className="h-3 rounded bg-neutral-100"><span className={`block h-3 rounded ${h.shift === 'morning' ? 'bg-amber-400' : 'bg-indigo-500'}`} style={{ width: `${(h.sales / maxHour) * 100}%` }} /></span>
                  <span className="text-right">{usd(h.sales)}</span>
                </li>
              ))}
            </ul>
            <p className="mt-1 text-xs text-neutral-500">Yellow = morning, blue = evening.</p>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-2xl border border-neutral-200 bg-white p-3 text-sm">
              <h3 className="mb-1 font-bold">Events in these days</h3>
              {data.events.length === 0 ? <p className="text-neutral-500">No events entered for these days (Office → Events).</p> : (
                <ul>{data.events.map((e, i) => <li key={i} className="flex justify-between border-t border-neutral-100 py-1"><span>{e.date} · {e.shift} · {e.type}</span><span className="tabular-nums">{usd(e.fees)}</span></li>)}</ul>
              )}
            </div>
            <div className="rounded-2xl border border-neutral-200 bg-white p-3 text-sm">
              <h3 className="mb-1 font-bold">Fixed costs per month</h3>
              {data.fixedCosts.length === 0 ? <p className="text-neutral-500">None yet. In Payables, set rent, electricity, internet… to “fixed each month” with the amount.</p> : (
                <ul>{data.fixedCosts.map((f) => <li key={f.name} className="flex justify-between border-t border-neutral-100 py-1"><span>{f.name}</span><span className="tabular-nums">{usd(f.usd)}</span></li>)}</ul>
              )}
            </div>
          </div>

          {data.people && <UsualShifts people={data.people} onSaved={load} />}
          <SettingsBox s={data.settings} onSaved={load} />
        </>
      )}
    </section>
  );
}

function UsualShifts({ people, onSaved }: { people: Person[]; onSaved: () => void }) {
  const [err, setErr] = useState<string | null>(null);
  const save = (p: Person, change: Partial<Person>) => {
    const next = { ...p, ...change };
    api.put(`/shift-profit/usual/${p.userId}`, { shift: next.shift, daysOff: next.daysOff }).then(onSaved).catch((e) => setErr(errText(e)));
  };
  return (
    <div className="rounded-2xl border border-neutral-200 bg-white p-3">
      <h3 className="font-bold">Who usually works which shift</h3>
      <p className="mb-2 text-xs text-neutral-500">Used for labour until the fingerprint machine is connected. Daily cost = salary ÷ 26. Only people with Staff pay see this.</p>
      {err && <p role="alert" className="mb-2 rounded-xl bg-red-50 p-2 text-sm text-red-800">{err}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-neutral-500"><tr><th className="py-1 text-left">Person</th><th className="text-right">Per day</th><th>Shift</th><th className="text-left">Days off</th></tr></thead>
          <tbody>
            {people.map((p) => (
              <Fragment key={p.userId}>
                <tr className="border-t border-neutral-100">
                  <td className="py-1 font-semibold">{p.name}</td>
                  <td className="text-right tabular-nums">{p.dailyCost != null ? usd(p.dailyCost) : <span className="text-xs text-neutral-400">no salary</span>}</td>
                  <td className="px-2">
                    <select aria-label={`Usual shift for ${p.name}`} value={p.shift} onChange={(e) => save(p, { shift: e.target.value as Usual })} className="h-8 rounded-lg border border-neutral-300 bg-white px-2 text-sm">
                      <option value="off">Not counted</option><option value="morning">Morning</option><option value="evening">Evening</option><option value="both">Both</option>
                    </select>
                  </td>
                  <td>
                    <span className="flex gap-1">
                      {DAYS.map((d, i) => {
                        const off = p.daysOff.includes(i);
                        return <button key={d} type="button" aria-pressed={off} aria-label={`${d} off for ${p.name}`} onClick={() => save(p, { daysOff: off ? p.daysOff.filter((x) => x !== i) : [...p.daysOff, i] })} className={`h-7 w-9 rounded text-xs ${off ? 'bg-neutral-800 text-white' : 'border border-neutral-300'}`}>{d}</button>;
                      })}
                    </span>
                  </td>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1 text-xs text-neutral-500">Dark = day off.</p>
    </div>
  );
}

function SettingsBox({ s, onSaved }: { s: Settings; onSaved: () => void }) {
  const [form, setForm] = useState(s);
  const [msg, setMsg] = useState<string | null>(null);
  const save = () => api.put('/shift-profit/settings', form).then(() => { setMsg('Saved'); onSaved(); }).catch((e) => setMsg(errText(e)));
  const field = 'h-9 w-24 rounded-lg border border-neutral-300 px-2 text-sm';
  return (
    <details className="rounded-2xl border border-neutral-200 bg-white p-3 text-sm">
      <summary className="cursor-pointer font-bold">Settings (Office)</summary>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <label>Morning from<input className={`${field} block`} type="time" value={form.morningStart} onChange={(e) => setForm({ ...form, morningStart: e.target.value })} /></label>
        <label>Morning to<input className={`${field} block`} type="time" value={form.morningEnd} onChange={(e) => setForm({ ...form, morningEnd: e.target.value })} /></label>
        <label>Close at<input className={`${field} block`} type="time" value={form.closeAt} onChange={(e) => setForm({ ...form, closeAt: e.target.value })} /></label>
        <label>Food and drink %<input className={`${field} block`} inputMode="decimal" value={form.foodPct} onChange={(e) => setForm({ ...form, foodPct: Number(e.target.value) || 0 })} /></label>
        <label>Red when labour over %<input className={`${field} block`} inputMode="decimal" value={form.redLabourPct} onChange={(e) => setForm({ ...form, redLabourPct: Number(e.target.value) || 0 })} /></label>
        <button type="button" onClick={save} className="h-9 rounded-lg bg-neutral-900 px-4 font-semibold text-white">Save</button>
        {msg && <span className="text-xs text-neutral-600">{msg}</span>}
      </div>
      <p className="mt-2 text-xs text-neutral-500">Food % is an estimate until the kitchen check and recipes are done. Close time only splits the fixed costs by hours open.</p>
    </details>
  );
}
