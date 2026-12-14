'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Staff → Staff tab: one row per person, edited right there (each box saves when you
 * leave it). Role, job, PIN, usual shift, hours each day (All / Off / from a time), salary (only with
 * staff · pay; the server never sends it to a manager) and On schedule. Tap a name for the rest.
 * Days off: a manager adds them, no approval step; the schedule shows them as Off.
 */

interface Row { id: string; name: string; role: string; active: boolean; hasPin: boolean; scheduleOnly: boolean; job: string | null; onSchedule: boolean; shift: 'morning' | 'evening' | 'both' | 'off'; hours: string[]; salaryCents?: number }
interface Board { rows: Row[]; withSalary: boolean }
interface DayOff { id: string; userId: string; name: string; from: string; to: string; reason: string | null; by: string | null }

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const ROLES = ['owner', 'manager', 'cashier', 'server', 'chef'];
const ROLE_NAME: Record<string, string> = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', server: 'Server', chef: 'Chef' };
const SHIFT_NAME: Record<string, string> = { morning: 'Morning', evening: 'Evening', both: 'Both', off: 'Not set' };
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const cell = 'h-9 rounded-lg border border-neutral-300 bg-white px-2 text-sm';
const isTime = (h: string) => /^\d{2}:\d{2}$/.test(h);

export function StaffBoard({ canChangeRole, onOpen, actions, onAdd, reloadKey }: {
  canChangeRole: boolean; onOpen: (id: string, role?: string) => void; actions: (id: string) => React.ReactNode; onAdd: () => void; reloadKey: number;
}) {
  const [board, setBoard] = useState<Board | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [showOff, setShowOff] = useState(false);
  const load = useCallback(() => { api.get<Board>('/staff-board').then(({ data }) => { setBoard(data); setErr(null); }).catch((x) => setErr(errText(x))); }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load, reloadKey]);

  const save = async (run: () => Promise<unknown>, ok?: string) => {
    try { await run(); if (ok) toast.success(ok); load(); } catch (x) { toast.error(errText(x)); load(); }
  };
  const hours = (r: Row, next: string[]) => save(() => api.put(`/staff-board/${r.id}/hours`, { hours: next }));

  if (!board) return <p className="text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const rows = board.rows.filter((r) => (showOff || r.active) && r.name.toLowerCase().includes(search.trim().toLowerCase()));
  const offCount = board.rows.filter((r) => !r.active).length;

  return (
    <section className="space-y-3" aria-label="Staff">
      <div className="flex flex-wrap items-center gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a person" aria-label="Find a person" className="h-9 w-full max-w-xs rounded-lg border border-neutral-300 bg-white px-3 text-sm" />
        {offCount > 0 && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} />Show turned off ({offCount})</label>}
        <button type="button" onClick={onAdd} className="ml-auto h-9 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">+ Add staff</button>
      </div>
      <p className="text-xs text-neutral-600">Each box saves when you leave it. Hours: tap a day for <b>All</b> → <b>Off</b> → <b>From</b> a time.</p>
      <div className="overflow-x-auto rounded-2xl border border-neutral-200 bg-white">
        <table className="w-full min-w-[980px] text-sm">
          <thead className="bg-neutral-50 text-left text-xs text-neutral-600">
            <tr>
              <th className="px-2 py-2">Name</th><th className="px-2 py-2">Role</th><th className="px-2 py-2">Job</th><th className="px-2 py-2">PIN</th>
              <th className="px-2 py-2">Shift</th><th className="px-2 py-2">Hours each day</th>
              {board.withSalary && <th className="px-2 py-2">Salary / month</th>}
              <th className="px-2 py-2">On schedule</th><th className="px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const from = r.hours.find(isTime) ?? '17:00';
              return (
                <tr key={r.id} className={`border-t border-neutral-100 ${r.active ? '' : 'opacity-50'}`}>
                  <td className="px-2 py-1.5">
                    <button type="button" onClick={() => onOpen(r.id)} className="font-semibold underline-offset-2 hover:underline">{r.name}</button>
                    {r.scheduleOnly && <span className="block text-[11px] text-neutral-500">no till login</span>}
                  </td>
                  <td className="px-2 py-1.5">
                    {canChangeRole && !r.scheduleOnly ? (
                      <select aria-label={`Role of ${r.name}`} className={cell} value={r.role}
                        onChange={(e) => {
                          const role = e.target.value;
                          // Manager and owner logins need an email and password: open the person's form for that.
                          if ((role === 'manager' || role === 'owner') && r.role !== 'manager' && r.role !== 'owner') { onOpen(r.id, role); return; }
                          void save(() => api.put(`/staff/${r.id}`, { role }), 'Role saved');
                        }}>
                        {ROLES.map((x) => <option key={x} value={x}>{ROLE_NAME[x]}</option>)}
                      </select>
                    ) : <span>{ROLE_NAME[r.role] ?? r.role}</span>}
                  </td>
                  <td className="px-2 py-1.5">
                    <input aria-label={`Job of ${r.name}`} className={`${cell} w-28`} defaultValue={r.job ?? ''} placeholder="Waiter, bar…"
                      onBlur={(e) => { if (e.target.value.trim() !== (r.job ?? '')) void save(() => api.put(`/schedule/people/${r.id}`, { job_label: e.target.value }), 'Job saved'); }} />
                  </td>
                  <td className="px-2 py-1.5">{r.scheduleOnly ? '—' : <span className={`rounded-md px-1.5 py-0.5 text-xs font-semibold ${r.hasPin ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>{r.hasPin ? 'Set' : 'None'}</span>}</td>
                  <td className="px-2 py-1.5">
                    <select aria-label={`Shift of ${r.name}`} className={cell} value={r.shift} onChange={(e) => void save(() => api.put(`/staff-board/${r.id}/hours`, { shift: e.target.value }))}>
                      {Object.keys(SHIFT_NAME).map((x) => <option key={x} value={x}>{SHIFT_NAME[x]}</option>)}
                    </select>
                  </td>
                  <td className="px-2 py-1.5">
                    <div className="flex items-center gap-1">
                      {r.hours.map((h, i) => (
                        <button key={i} type="button" aria-label={`${DAYS[i]}: ${h === 'all' ? 'all day' : h === 'off' ? 'off' : `from ${h}`}`}
                          onClick={() => { const next = [...r.hours]; next[i] = h === 'all' ? 'off' : h === 'off' ? from : 'all'; void hours(r, next); }}
                          className={`flex h-9 w-11 flex-col items-center justify-center rounded-md border text-[10px] leading-tight ${h === 'off' ? 'border-amber-300 bg-amber-100 text-amber-900' : isTime(h) ? 'border-sky-300 bg-sky-50 text-sky-900' : 'border-neutral-300'}`}>
                          <span className="font-semibold">{DAYS[i]}</span><span>{h === 'all' ? 'All' : h === 'off' ? 'Off' : h}</span>
                        </button>
                      ))}
                      {r.hours.some(isTime) && (
                        <input type="time" aria-label={`From time of ${r.name}`} defaultValue={from} className={`${cell} ml-1 w-28`}
                          onBlur={(e) => { const t = e.target.value; if (t && t !== from) void hours(r, r.hours.map((h) => (isTime(h) ? t : h))); }} />
                      )}
                    </div>
                  </td>
                  {board.withSalary && (
                    <td className="px-2 py-1.5">
                      <input aria-label={`Salary of ${r.name}`} inputMode="decimal" className={`${cell} w-24`} defaultValue={r.salaryCents ? String(r.salaryCents / 100) : ''} placeholder="$"
                        onBlur={(e) => {
                          const v = e.target.value.trim().replace(/^\$/, '');
                          const c = v === '' ? 0 : Math.round(Number(v) * 100);
                          if (!Number.isFinite(c) || c < 0) { toast.error('Salary: a dollar amount, like 250.'); return; }
                          if (c !== (r.salaryCents ?? 0)) void save(() => api.put(`/staff-board/${r.id}/salary`, { salaryCents: c }), 'Salary saved');
                        }} />
                    </td>
                  )}
                  <td className="px-2 py-1.5 text-center">
                    <input type="checkbox" aria-label={`${r.name} on the schedule`} checked={r.onSchedule}
                      onChange={(e) => void save(() => api.put(`/schedule/people/${r.id}`, { on_schedule: e.target.checked }))} />
                  </td>
                  <td className="px-2 py-1.5 text-right">{actions(r.id)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-neutral-600">Tap a name for PIN, email and password. {board.withSalary ? 'Phone, Telegram, payment QR and papers: the Pay tab.' : ''}</p>
    </section>
  );
}

export function DaysOff() {
  const [list, setList] = useState<DayOff[] | null>(null);
  const [past, setPast] = useState<DayOff[]>([]);
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [form, setForm] = useState({ userId: '', from: '', to: '', reason: '' });
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api.get<{ daysOff: DayOff[] }>('/staff-board/days-off').then(({ data }) => setList(data.daysOff)).catch((x) => toast.error(errText(x)));
    api.get<{ daysOff: DayOff[] }>('/staff-board/days-off', { params: { past: 1 } }).then(({ data }) => setPast(data.daysOff)).catch(() => setPast([]));
    api.get<Board>('/staff-board').then(({ data }) => setPeople(data.rows.filter((r) => r.active))).catch(() => setPeople([]));
  }, []);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const add = async () => {
    if (!form.userId || !form.from) { toast.error('Pick the person and the first day off.'); return; }
    setBusy(true);
    try { const { data } = await api.post<{ daysOff: DayOff[] }>('/staff-board/days-off', form); setList(data.daysOff); setForm({ userId: '', from: '', to: '', reason: '' }); toast.success('Day off added'); }
    catch (x) { toast.error(errText(x)); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    try { await api.post(`/staff-board/days-off/${id}/remove`); load(); } catch (x) { toast.error(errText(x)); }
  };
  return (
    <section className="space-y-3" aria-label="Days off">
      <div className="rounded-2xl border border-neutral-200 bg-white p-3">
        <p className="mb-2 text-sm font-bold">+ Day off</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs font-semibold text-neutral-600">Person
            <select className={`${cell} block`} value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })}>
              <option value="">Pick…</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></label>
          <label className="text-xs font-semibold text-neutral-600">From<input type="date" className={`${cell} block`} value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} /></label>
          <label className="text-xs font-semibold text-neutral-600">Until (if more than one day)<input type="date" className={`${cell} block`} value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })} /></label>
          <label className="min-w-40 flex-1 text-xs font-semibold text-neutral-600">Reason (optional)<input className={`${cell} block w-full`} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="Family, school exam…" /></label>
          <button type="button" disabled={busy} onClick={() => void add()} className="h-9 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">Add</button>
        </div>
        <p className="mt-2 text-xs text-neutral-600">These days show as Off on the staff schedule. Putting the person on a shift then only warns.</p>
      </div>
      <div className="rounded-2xl border border-neutral-200 bg-white">
        {list == null ? <p className="p-3 text-sm text-neutral-600">Loading…</p> : list.length === 0 ? <p className="p-3 text-sm text-neutral-600">No days off coming up.</p> : list.map((o) => (
          <div key={o.id} className="flex items-center justify-between gap-2 border-t border-neutral-100 px-3 py-2 first:border-t-0">
            <span className="text-sm"><b>{o.name}</b> · {day(o.from)}{o.to !== o.from ? ` – ${day(o.to)}` : ''}{o.reason ? ` · ${o.reason}` : ''}{o.by ? <span className="text-neutral-500"> · by {o.by}</span> : null}</span>
            <button type="button" onClick={() => void remove(o.id)} className="h-8 rounded-lg border border-neutral-300 px-3 text-xs font-semibold">Remove</button>
          </div>
        ))}
      </div>
      {past.length > 0 && (
        <details className="rounded-2xl border border-neutral-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Past (last 3 months, {past.length})</summary>
          {past.map((o) => (
            <div key={o.id} className="border-t border-neutral-100 px-3 py-2 text-sm text-neutral-700">
              <b>{o.name}</b> · {day(o.from)}{o.to !== o.from ? ` – ${day(o.to)}` : ''}{o.reason ? ` · ${o.reason}` : ''}{o.by ? <span className="text-neutral-500"> · by {o.by}</span> : null}
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
