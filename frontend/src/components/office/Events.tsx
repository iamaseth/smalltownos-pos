'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Office → Events (owner only, v1). Like the staff schedule: a list of event
 * types on top to drag onto a day, a Day row (before 17:00) and a Night row (17:00 and later); events
 * stay in their row. Tap an event to change it, cancel or delete it. Talent is its own list.
 * Fees here are PLANNED only: Who we pay, Close shift and the performer tab come later.
 */

type Colour = 'green' | 'teal' | 'blue' | 'indigo' | 'purple' | 'pink' | 'orange' | 'yellow';
type Row = 'day' | 'night';
interface EType { id: string; name: string; colour: Colour; start: string; end: string | null; row: Row; active: boolean }
interface Talent { id: string; name: string; kind: string; colour: Colour; usualFeeCents: number | null; feeNote: string | null; freeFoodNote: string | null; contact: string | null; note: string | null; active: boolean }
interface Line { id?: string; talentId: string; role: string | null; feeCents: number | null }
interface Ev { id: string; typeId: string; date: string; start: string; end: string | null; row: Row; place: string | null; note: string | null; status: 'planned' | 'cancelled'; cancelReason: string | null; lineup: Line[]; feeCents: number | null }
interface Week {
  start: string; end: string; days: string[]; nightFrom: string; colours: Colour[]; types: EType[]; talent: Talent[]; events: Ev[]; suggested: string[];
  metrics: { eventsThisWeek: number; cancelledThisWeek: number; feesThisWeekCents: number; feesThisMonthCents: number; month: string };
}

export const COLOUR: Record<Colour, { bg: string; fg: string; dot: string; name: string }> = {
  green: { bg: '#d1fae5', fg: '#065f46', dot: '#047857', name: 'Green' },
  teal: { bg: '#ccfbf1', fg: '#115e59', dot: '#0f766e', name: 'Teal' },
  blue: { bg: '#dbeafe', fg: '#1e40af', dot: '#1d4ed8', name: 'Blue' },
  indigo: { bg: '#e0e7ff', fg: '#3730a3', dot: '#4338ca', name: 'Indigo' },
  purple: { bg: '#ede9fe', fg: '#5b21b6', dot: '#6d28d9', name: 'Purple' },
  pink: { bg: '#fce7f3', fg: '#9d174d', dot: '#be185d', name: 'Pink' },
  orange: { bg: '#ffedd5', fg: '#9a3412', dot: '#c2410c', name: 'Orange' },
  yellow: { bg: '#fef9c3', fg: '#854d0e', dot: '#a16207', name: 'Yellow' },
};
const COLOURS = Object.keys(COLOUR) as Colour[];

const usd = (c: number | null | undefined) => (c == null ? '—' : c === 0 ? 'Free' : `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const money = (c: number) => `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const toCents = (s: string): number | null => { const t = s.trim().replace(/^\$/, ''); if (!t) return null; const n = Math.round(Number(t) * 100); return Number.isFinite(n) && n >= 0 ? n : NaN; };
const fromCents = (c: number | null) => (c == null ? '' : String(c / 100));
const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
const rangeName = (a: string, b: string) => {
  const f = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
  return a.slice(0, 7) === b.slice(0, 7) ? `${f(a, { day: 'numeric' })} – ${f(b, { day: 'numeric', month: 'short' })}` : `${f(a, { day: 'numeric', month: 'short' })} – ${f(b, { day: 'numeric', month: 'short' })}`;
};
const monthName = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
const shiftWeek = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 7 * n); return x.toISOString().slice(0, 10); };
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const input = 'h-10 w-full rounded-lg border border-neutral-300 bg-white px-2 text-sm';
const label = 'block text-xs font-semibold text-neutral-600';

function ColourPick({ value, onChange }: { value: Colour; onChange: (c: Colour) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Colour">
      {COLOURS.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={value === c} aria-label={COLOUR[c].name} onClick={() => onChange(c)}
          className={`h-8 w-8 rounded-full border-2 ${value === c ? 'border-neutral-900' : 'border-transparent'}`} style={{ background: COLOUR[c].bg }}>
          <span className="mx-auto block h-3 w-3 rounded-full" style={{ background: COLOUR[c].dot }} />
        </button>
      ))}
    </div>
  );
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={onClose}>
      <aside role="dialog" aria-label={title} className="h-full w-full max-w-md overflow-y-auto bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" onClick={onClose} className="h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Close</button>
        </div>
        {children}
      </aside>
    </div>
  );
}

export function EventsView({ view }: { view: 'events' | 'talent' }) {
  const [week, setWeek] = useState<Week | null>(null);
  const [start, setStart] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<null | { ev: Partial<Ev> & { date: string }; lineText: Record<number, string> }>(null);
  const [listOpen, setListOpen] = useState(false);
  const [talentEdit, setTalentEdit] = useState<null | Partial<Talent>>(null);
  const [overCell, setOverCell] = useState<string | null>(null);

  const load = useCallback((s: string | null) => {
    api.get<Week>('/office/events/week', { params: s ? { start: s } : {} })
      .then(({ data }) => { setWeek(data); setStart(data.start); setErr(null); })
      .catch((x) => setErr(errText(x)));
  }, []);
  useEffect(() => { load(null); }, [load]);

  const post = useCallback(async (path: string, body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Week; result: unknown }>(`/office/events${path}`, { week: start, ...body });
      setWeek(data.page); setErr(null);
      return true;
    } catch (x) { setErr(errText(x)); return false; } finally { setBusy(false); }
  }, [start]);

  /** Like post, but hands back what the server made (e.g. the new person's id). */
  const postFor = useCallback(async <R,>(path: string, body: Record<string, unknown>): Promise<R | null> => {
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Week; result: R }>(`/office/events${path}`, { week: start, ...body });
      setWeek(data.page); setErr(null);
      return data.result;
    } catch (x) { setErr(errText(x)); return null; } finally { setBusy(false); }
  }, [start]);
  const [talentSearch, setTalentSearch] = useState('');

  const typeOf = useMemo(() => new Map((week?.types ?? []).map((t) => [t.id, t])), [week]);
  const talentOf = useMemo(() => new Map((week?.talent ?? []).map((t) => [t.id, t])), [week]);
  const activeTypes = (week?.types ?? []).filter((t) => t.active);

  const openNew = (date: string, row: Row, type?: EType) => {
    const t = type ?? activeTypes.find((x) => x.row === row) ?? activeTypes[0];
    const startTime = t && t.row === row ? t.start : row === 'day' ? '09:00' : '19:00';
    setEdit({ ev: { typeId: t?.id ?? '', date, start: startTime, end: t && t.row === row ? t.end : null, lineup: [], place: null, note: null }, lineText: {} });
  };
  const openEvent = (e: Ev) => setEdit({ ev: { ...e, lineup: e.lineup.map((l) => ({ ...l })) }, lineText: Object.fromEntries(e.lineup.map((l, i) => [i, fromCents(l.feeCents)])) });

  const drop = async (date: string, row: Row, data: string) => {
    setOverCell(null); setNote(null);
    const [kind, id] = data.split(':');
    if (kind === 'type') {
      const t = typeOf.get(id);
      if (!t) return;
      if (t.row !== row) { openNew(date, row, t); setNote(`${t.name} is usually at ${t.start}. Pick a ${row === 'day' ? 'day' : 'night'} time to put it here.`); return; }
      await post('/event', { typeId: t.id, date, start: t.start, end: t.end });
    } else if (kind === 'event') {
      await post('/move', { id, date, row });
    }
  };

  const saveEdit = async () => {
    if (!edit) return;
    const lineup = (edit.ev.lineup ?? []).map((l, i) => ({ ...l, feeCents: toCents(edit.lineText[i] ?? '') }));
    if (lineup.some((l) => Number.isNaN(l.feeCents))) { setErr('Fees: type a dollar amount, like 15.'); return; }
    if (lineup.some((l) => !l.talentId)) { setErr('Pick a person for each line, or remove the line.'); return; }
    const e = edit.ev;
    if (await post('/event', { id: e.id, typeId: e.typeId, date: e.date, start: e.start, end: e.end || null, place: e.place, note: e.note, lineup })) setEdit(null);
  };

  if (!week) return <p className="text-sm text-neutral-600">{err ?? 'Loading…'}</p>;

  /* ── Talent page ── */
  if (view === 'talent') {
    return (
      <section className="space-y-3" aria-label="Talent">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-neutral-600">Performers, teachers, guides and groups. Turned-off people move to the bottom and can&apos;t be booked.</p>
          <button type="button" onClick={() => setTalentEdit({ colour: 'blue', active: true })} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">+ Add talent</button>
        </div>
        {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
        {week.talent.length > 8 && (
          <input value={talentSearch} onChange={(e) => setTalentSearch(e.target.value)} placeholder="Find a person by name or kind" aria-label="Find a person"
            className="h-10 w-full max-w-sm rounded-lg border border-neutral-300 bg-white px-3 text-sm" />
        )}
        {week.talent.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-neutral-300 bg-white p-6 text-center text-sm text-neutral-600">No talent yet. Add the first person with “+ Add talent”.</p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-neutral-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-neutral-50 text-left text-xs text-neutral-600"><tr><th className="px-3 py-2">Name</th><th className="px-3 py-2">Kind</th><th className="px-3 py-2">Usual fee</th><th className="px-3 py-2">Free food and drinks</th><th className="px-3 py-2">On the list</th></tr></thead>
              <tbody>
                {week.talent.filter((t) => matches(t, talentSearch)).map((t) => (
                  <tr key={t.id} onClick={() => setTalentEdit({ ...t })} className={`cursor-pointer border-t border-neutral-100 hover:bg-neutral-50 ${t.active ? '' : 'text-neutral-400'}`}>
                    <td className="px-3 py-2 font-semibold"><span className="mr-2 inline-block h-3 w-3 rounded-full align-middle" style={{ background: COLOUR[t.colour].dot }} />{t.name}</td>
                    <td className="px-3 py-2">{t.kind || '—'}</td>
                    <td className="px-3 py-2">{usd(t.usualFeeCents)}{t.feeNote ? ` ${t.feeNote}` : ''}</td>
                    <td className="px-3 py-2">{t.freeFoodNote || '—'}</td>
                    <td className="px-3 py-2">{t.active ? 'On' : 'Off (archive)'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-neutral-600">No ID numbers, home addresses or bank details here.</p>
        {talentEdit && <TalentSheet t={talentEdit} busy={busy} onClose={() => setTalentEdit(null)} onSave={async (b) => { if (await post('/talent', b)) setTalentEdit(null); }} />}
      </section>
    );
  }

  /* ── Schedule page ── */
  const m = week.metrics;
  const metrics: [string, string][] = [
    ['Events this week', String(m.eventsThisWeek)],
    ['Cancelled this week', String(m.cancelledThisWeek)],
    ['Planned talent fees this week', money(m.feesThisWeekCents)],
    [`Planned talent fees in ${monthName(m.month)}`, money(m.feesThisMonthCents)],
  ];
  const cell = (date: string, row: Row) => week.events.filter((e) => e.date === date && e.row === row);

  return (
    <section className="space-y-3" aria-label="Events schedule">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex h-10 items-center rounded-lg border border-neutral-200 bg-white">
          <button type="button" aria-label="Previous week" className="h-10 w-10 text-lg" onClick={() => load(shiftWeek(week.start, -1))}>‹</button>
          <span className="min-w-32 text-center font-bold">{rangeName(week.start, week.end)}</span>
          <button type="button" aria-label="Next week" className="h-10 w-10 text-lg" onClick={() => load(shiftWeek(week.start, 1))}>›</button>
        </div>
        <button type="button" onClick={() => load(null)} className="h-10 rounded-lg border border-neutral-200 bg-white px-3 text-sm font-semibold">This week</button>
        <button type="button" disabled={busy} onClick={async () => { setNote(null); if (await post('/copy-last-week', {})) setNote('Copied last week’s planned events (skipped any already here).'); }} className="ml-auto h-10 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold">Copy last week</button>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map(([k, v]) => (
          <div key={k} className="flex items-center justify-between rounded-xl border border-neutral-200 bg-white px-4 py-3">
            <span className="text-sm text-neutral-700">{k}</span><span className="text-xl font-bold">{v}</span>
          </div>
        ))}
      </div>

      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
      {note && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{note}</p>}

      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-neutral-200 bg-white p-3">
        <span className="text-sm font-semibold">Drag onto a day:</span>
        {activeTypes.length === 0 && <button type="button" onClick={() => setListOpen(true)} className="h-10 rounded-lg bg-teal-700 px-4 text-sm font-semibold text-white">+ Add your first event type</button>}
        {activeTypes.map((t) => (
          <span key={t.id} draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `type:${t.id}`)}
            className="cursor-grab rounded-lg px-3 py-1.5 text-sm font-semibold" style={{ background: COLOUR[t.colour].bg, color: COLOUR[t.colour].fg }}>{t.name}</span>
        ))}
        <button type="button" onClick={() => setListOpen(true)} className="ml-auto text-sm font-semibold text-teal-800 underline">Edit list</button>
      </div>

      <div className="overflow-x-auto">
        <div className="grid min-w-[980px] gap-2" style={{ gridTemplateColumns: '84px repeat(7, minmax(0, 1fr))' }}>
          <div />
          {week.days.map((d) => <div key={d} className="px-1 text-sm font-bold">{dayName(d)}</div>)}
          {(['day', 'night'] as Row[]).map((row) => (
            <div key={row} className="contents">
              <div className="pt-2 text-sm"><b>{row === 'day' ? 'Day' : 'Night'}</b><span className="block text-xs text-neutral-600">{row === 'day' ? `before ${week.nightFrom}` : `${week.nightFrom} and later`}</span></div>
              {week.days.map((d) => {
                const key = `${d}|${row}`;
                return (
                  <div key={key} data-cell={key}
                    onDragOver={(e) => { e.preventDefault(); setOverCell(key); }} onDragLeave={() => setOverCell((k) => (k === key ? null : k))}
                    onDrop={(e) => { e.preventDefault(); void drop(d, row, e.dataTransfer.getData('text/plain')); }}
                    className={`flex min-h-28 flex-col gap-2 rounded-xl p-1.5 ${row === 'day' ? 'bg-amber-50' : 'bg-slate-100'} ${overCell === key ? 'ring-2 ring-teal-600' : ''}`}>
                    {cell(d, row).map((e) => {
                      const t = typeOf.get(e.typeId);
                      const c = COLOUR[t?.colour ?? 'blue'];
                      const people = e.lineup.map((l) => talentOf.get(l.talentId)).filter(Boolean) as Talent[];
                      const off = e.status === 'cancelled';
                      return (
                        <button key={e.id} type="button" draggable={!off} onDragStart={(ev) => ev.dataTransfer.setData('text/plain', `event:${e.id}`)} onClick={() => openEvent(e)}
                          className={`rounded-lg p-2 text-left ${off ? 'opacity-60' : ''}`} style={{ background: c.bg, color: c.fg }}>
                          <span className="flex justify-between text-xs font-semibold"><span>{e.start}</span><span>{usd(e.feeCents)}</span></span>
                          <span className={`block font-bold leading-tight ${off ? 'line-through' : ''}`}>{t?.name ?? 'Event'}</span>
                          {off && <span className="block text-xs font-semibold">Cancelled{e.cancelReason ? `: ${e.cancelReason}` : ''}</span>}
                          {people.length > 0 ? (
                            <span className="mt-0.5 block text-xs">{people.length > 2 ? `${people.length} people` : people.map((p) => (
                              <span key={p.id} className="flex items-center gap-1"><span className="inline-block h-2 w-2 rounded-full" style={{ background: COLOUR[p.colour].dot }} />{p.name}</span>
                            ))}</span>
                          ) : <span className="block text-xs">—</span>}
                        </button>
                      );
                    })}
                    <button type="button" onClick={() => (activeTypes.length === 0 ? setListOpen(true) : openNew(d, row))}
                      className="mt-auto rounded-lg border border-dashed border-neutral-300 py-1.5 text-xs text-neutral-600 disabled:opacity-40">+ Add</button>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <p className="text-xs text-neutral-600">Day events stay in the Day row, night events in the Night row. Tap an event to change it, cancel or delete it. Drag it to move it to another day. Box colour = event type, dot = talent. Fees are planned only: paying talent comes later.</p>

      {edit && (
        <Sheet title={edit.ev.id ? `${typeOf.get(edit.ev.typeId ?? '')?.name ?? 'Event'} · ${dayName(edit.ev.date)}` : 'Add an event'} onClose={() => setEdit(null)}>
          <div className="space-y-3">
            {edit.ev.status === 'cancelled' && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">Cancelled{edit.ev.cancelReason ? `: ${edit.ev.cancelReason}` : ''}.</p>}
            <label className={label}>Event type
              <select className={input} value={edit.ev.typeId ?? ''} onChange={(e) => {
                const t = typeOf.get(e.target.value);
                setEdit({ ...edit, ev: { ...edit.ev, typeId: e.target.value, ...(edit.ev.id || !t ? {} : { start: t.start, end: t.end }) } });
              }}>
                {(edit.ev.id ? week.types : activeTypes).map((t) => <option key={t.id} value={t.id}>{t.name}{t.active ? '' : ' (off)'}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-3 gap-2">
              <label className={label}>Date<input type="date" className={input} value={edit.ev.date} onChange={(e) => setEdit({ ...edit, ev: { ...edit.ev, date: e.target.value } })} /></label>
              <label className={label}>Starts<input type="time" className={input} value={edit.ev.start ?? ''} onChange={(e) => setEdit({ ...edit, ev: { ...edit.ev, start: e.target.value } })} /></label>
              <label className={label}>Ends<input type="time" className={input} value={edit.ev.end ?? ''} onChange={(e) => setEdit({ ...edit, ev: { ...edit.ev, end: e.target.value || null } })} /></label>
            </div>
            <p className="text-xs text-neutral-600">{(edit.ev.start ?? '') < week.nightFrom ? 'Day row (before 17:00).' : 'Night row (17:00 and later).'}</p>
            <label className={label}>Place<input className={input} placeholder="Terrace, upstairs, sidewalk…" value={edit.ev.place ?? ''} onChange={(e) => setEdit({ ...edit, ev: { ...edit.ev, place: e.target.value } })} /></label>

            <div className="rounded-xl border border-neutral-200 p-3">
              <p className="text-sm font-bold">Talent and planned fees</p>
              {(edit.ev.lineup ?? []).length === 0 && <p className="text-xs text-neutral-600">No one yet.</p>}
              {(edit.ev.lineup ?? []).map((l, i) => (
                <div key={i} className="mt-2 grid grid-cols-[1fr_90px_80px_32px] items-end gap-2">
                  <div className={label}>Person
                    <PersonPicker talent={week.talent} value={l.talentId} busy={busy}
                      onPick={(id) => {
                        const p = talentOf.get(id);
                        const lineup = [...(edit.ev.lineup ?? [])]; lineup[i] = { ...l, talentId: id };
                        const lineText = { ...edit.lineText }; if (p && !lineText[i]) lineText[i] = fromCents(p.usualFeeCents);
                        setEdit({ ev: { ...edit.ev, lineup }, lineText });
                      }}
                      onAddNew={async (name) => {
                        const made = await postFor<{ id: string }>('/talent', { name, colour: 'blue', active: true, kind: typeOf.get(edit.ev.typeId ?? '')?.name ?? '' });
                        if (!made) return;
                        const lineup = [...(edit.ev.lineup ?? [])]; lineup[i] = { ...l, talentId: made.id };
                        setEdit({ ...edit, ev: { ...edit.ev, lineup } });
                      }} />
                  </div>
                  <label className={label}>Role<input className={input} value={l.role ?? ''} onChange={(e) => { const lineup = [...(edit.ev.lineup ?? [])]; lineup[i] = { ...l, role: e.target.value }; setEdit({ ...edit, ev: { ...edit.ev, lineup } }); }} /></label>
                  <label className={label}>Fee $<input className={input} inputMode="decimal" value={edit.lineText[i] ?? ''} onChange={(e) => setEdit({ ...edit, lineText: { ...edit.lineText, [i]: e.target.value } })} /></label>
                  <button type="button" aria-label="Remove" className="h-10 rounded-lg border border-neutral-300" onClick={() => {
                    const lineup = (edit.ev.lineup ?? []).filter((_, j) => j !== i);
                    const lineText: Record<number, string> = {}; (edit.ev.lineup ?? []).forEach((_, j) => { if (j < i) lineText[j] = edit.lineText[j]; if (j > i) lineText[j - 1] = edit.lineText[j]; });
                    setEdit({ ev: { ...edit.ev, lineup }, lineText });
                  }}>×</button>
                </div>
              ))}
              <button type="button" onClick={() => setEdit({ ...edit, ev: { ...edit.ev, lineup: [...(edit.ev.lineup ?? []), { talentId: '', role: null, feeCents: null }] } })}
                className="mt-2 h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold disabled:opacity-40">+ Add person</button>
              <p className="mt-1 text-xs text-neutral-600">Type a name to find someone, or add a new person right here.</p>
              <p className="mt-2 text-xs text-neutral-600">Fees are planned only. Paying talent (drawer or later) comes after we talk to the event coordinator.</p>
            </div>

            <label className={label}>Note for staff<textarea className={`${input} h-20 py-2`} value={edit.ev.note ?? ''} onChange={(e) => setEdit({ ...edit, ev: { ...edit.ev, note: e.target.value } })} /></label>

            <div className="flex flex-wrap gap-2 pt-1">
              <button type="button" disabled={busy} onClick={saveEdit} className="h-11 rounded-lg bg-neutral-900 px-5 font-semibold text-white">Save event</button>
              {edit.ev.id && edit.ev.status !== 'cancelled' && (
                <button type="button" disabled={busy} onClick={async () => {
                  const reason = window.prompt('Why is it cancelled? (rain, talent sick…)', '') ;
                  if (reason === null) return;
                  if (await post('/cancel', { id: edit.ev.id, reason })) setEdit(null);
                }} className="h-11 rounded-lg border border-amber-300 px-4 font-semibold text-amber-900">Cancel event</button>
              )}
              {edit.ev.id && edit.ev.status === 'cancelled' && (
                <button type="button" disabled={busy} onClick={async () => { if (await post('/restore', { id: edit.ev.id })) setEdit(null); }} className="h-11 rounded-lg border border-neutral-300 px-4 font-semibold">Put it back on</button>
              )}
              {edit.ev.id && (
                <button type="button" disabled={busy} onClick={async () => {
                  if (!window.confirm('Delete this event? Use this only for a mistake. To keep a record, use Cancel event.')) return;
                  if (await post('/delete', { id: edit.ev.id })) setEdit(null);
                }} className="h-11 rounded-lg border border-red-200 px-4 font-semibold text-red-700">Delete</button>
              )}
            </div>
          </div>
        </Sheet>
      )}

      {listOpen && <TypeListSheet week={week} busy={busy} onClose={() => setListOpen(false)} post={post} />}
    </section>
  );
}

function TypeListSheet({ week, busy, onClose, post }: { week: Week; busy: boolean; onClose: () => void; post: (p: string, b: Record<string, unknown>) => Promise<boolean> }) {
  const [draft, setDraft] = useState<Partial<EType> | null>(null);
  return (
    <Sheet title="Event types" onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-neutral-600">The list you drag from. The usual time puts it in the Day or Night row. Turned-off types go to the bottom and can&apos;t be dragged; their past events stay.</p>
        {week.suggested.length > 0 && (
          <div className="rounded-xl bg-neutral-50 p-3">
            <p className="text-xs font-semibold text-neutral-700">Ideas (tap to add)</p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {week.suggested.map((s) => <button key={s} type="button" disabled={busy} onClick={() => post('/types/suggested', { names: [s] })} className="rounded-lg border border-neutral-300 bg-white px-2 py-1 text-xs font-semibold">+ {s}</button>)}
            </div>
          </div>
        )}
        <ul className="divide-y divide-neutral-100 rounded-xl border border-neutral-200">
          {week.types.map((t) => (
            <li key={t.id} className={`flex items-center gap-2 p-2 ${t.active ? '' : 'opacity-50'}`}>
              <span className="rounded-md px-2 py-1 text-sm font-semibold" style={{ background: COLOUR[t.colour].bg, color: COLOUR[t.colour].fg }}>{t.name}</span>
              <span className="text-xs text-neutral-600">{t.start} · {t.row === 'day' ? 'Day' : 'Night'}</span>
              <button type="button" onClick={() => setDraft({ ...t })} className="ml-auto h-8 rounded-lg border border-neutral-300 px-2 text-xs font-semibold">Change</button>
              <button type="button" disabled={busy} onClick={() => post('/type', { id: t.id, name: t.name, colour: t.colour, start: t.start, end: t.end, active: !t.active })}
                className="h-8 rounded-lg border border-neutral-300 px-2 text-xs font-semibold">{t.active ? 'Turn off' : 'Turn on'}</button>
            </li>
          ))}
          {week.types.length === 0 && <li className="p-3 text-sm text-neutral-600">None yet.</li>}
        </ul>
        {!draft && <button type="button" onClick={() => setDraft({ name: '', colour: 'green', start: '19:00', active: true })} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">+ New event type</button>}
        {draft && (
          <div className="space-y-2 rounded-xl border border-neutral-200 p-3">
            <label className={label}>Name<input className={input} value={draft.name ?? ''} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <div className="grid grid-cols-2 gap-2">
              <label className={label}>Usual start<input type="time" className={input} value={draft.start ?? ''} onChange={(e) => setDraft({ ...draft, start: e.target.value })} /></label>
              <label className={label}>Usual end<input type="time" className={input} value={draft.end ?? ''} onChange={(e) => setDraft({ ...draft, end: e.target.value || null })} /></label>
            </div>
            <span className={label}>Colour</span>
            <ColourPick value={(draft.colour ?? 'green') as Colour} onChange={(c) => setDraft({ ...draft, colour: c })} />
            <div className="flex gap-2 pt-1">
              <button type="button" disabled={busy} onClick={async () => { if (await post('/type', { ...draft })) setDraft(null); }} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">Save</button>
              <button type="button" onClick={() => setDraft(null)} className="h-10 rounded-lg border border-neutral-300 px-4 text-sm font-semibold">Cancel</button>
            </div>
          </div>
        )}
      </div>
    </Sheet>
  );
}

function TalentSheet({ t, busy, onClose, onSave }: { t: Partial<Talent>; busy: boolean; onClose: () => void; onSave: (b: Record<string, unknown>) => void }) {
  const [d, setD] = useState<Partial<Talent>>(t);
  const [fee, setFee] = useState(fromCents(t.usualFeeCents ?? null));
  const [hist, setHist] = useState<{ id: string; date: string; start: string; status: string; type: string | null; feeCents: number | null }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!t.id) return;
    api.get<{ events: typeof hist }>(`/office/events/talent/${t.id}/history`).then(({ data }) => setHist(data.events)).catch(() => setHist([]));
  }, [t.id]);
  const save = (active?: boolean) => {
    const c = toCents(fee);
    if (Number.isNaN(c)) { setErr('Usual fee: type a dollar amount, like 20.'); return; }
    onSave({ ...d, usualFeeCents: c, active: active ?? d.active ?? true });
  };
  const set = (k: keyof Talent) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setD({ ...d, [k]: e.target.value });
  return (
    <Sheet title={t.id ? (t.name ?? 'Talent') : 'Add talent'} onClose={onClose}>
      <div className="space-y-3">
        <label className={label}>Name<input className={input} value={d.name ?? ''} onChange={set('name')} /></label>
        <label className={label}>Kind<input className={input} placeholder="Performer, yoga teacher, guide…" value={d.kind ?? ''} onChange={set('kind')} /></label>
        <div className="grid grid-cols-2 gap-2">
          <label className={label}>Usual fee $<input className={input} inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} /></label>
          <label className={label}>Per<input className={input} placeholder="per class, per night" value={d.feeNote ?? ''} onChange={set('feeNote')} /></label>
        </div>
        <label className={label}>Free food and drinks<input className={input} placeholder="e.g. 2 drinks + 1 meal" value={d.freeFoodNote ?? ''} onChange={set('freeFoodNote')} /></label>
        <label className={label}>Contact (Telegram or phone)<input className={input} value={d.contact ?? ''} onChange={set('contact')} /></label>
        <label className={label}>Note<textarea className={`${input} h-20 py-2`} value={d.note ?? ''} onChange={set('note')} /></label>
        <span className={label}>Colour</span>
        <ColourPick value={(d.colour ?? 'blue') as Colour} onChange={(c) => setD({ ...d, colour: c })} />
        <p className="text-xs text-neutral-600">No ID numbers, home addresses or bank details.</p>
        {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => save()} className="h-11 rounded-lg bg-neutral-900 px-5 font-semibold text-white">{t.id ? 'Save changes' : 'Add talent'}</button>
          {t.id && <button type="button" disabled={busy} onClick={() => save(!(d.active ?? true))} className="h-11 rounded-lg border border-neutral-300 px-4 font-semibold">{d.active === false ? 'Turn on' : 'Turn off'}</button>}
        </div>
        {t.id && (
          <div className="pt-2">
            <p className="text-sm font-bold">Past and planned events</p>
            {hist === null ? <p className="text-xs text-neutral-600">Loading…</p> : hist.length === 0 ? <p className="text-xs text-neutral-600">None yet.</p> : (
              <ul className="mt-1 space-y-1 text-sm">
                {hist.map((h) => <li key={h.id} className={h.status === 'cancelled' ? 'text-neutral-400 line-through' : ''}>{dayName(h.date)} {h.start} · {h.type ?? 'Event'} · {usd(h.feeCents)}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}

/** Name or kind contains what was typed (case and accents ignored). */
function matches(t: Talent, q: string): boolean {
  const n = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const want = n(q.trim());
  return !want || n(t.name).includes(want) || n(t.kind || '').includes(want);
}

/** Type to find a person (works with hundreds); if they aren't on the list, add them right here. */
function PersonPicker({ talent, value, busy, onPick, onAddNew }: {
  talent: Talent[]; value: string; busy: boolean; onPick: (id: string) => void; onAddNew: (name: string) => Promise<void>;
}) {
  const chosen = talent.find((p) => p.id === value);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(!value);
  if (chosen && !open) {
    return (
      <button type="button" onClick={() => { setQ(''); setOpen(true); }} className={`${input} flex items-center gap-2 text-left`}>
        <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: COLOUR[chosen.colour].dot }} />
        <span className="truncate font-semibold">{chosen.name}</span>
        <span className="ml-auto text-xs text-neutral-500">change</span>
      </button>
    );
  }
  const list = talent.filter((p) => p.active && matches(p, q)).slice(0, 8);
  const exact = talent.some((p) => p.name.trim().toLowerCase() === q.trim().toLowerCase());
  return (
    <div className="relative">
      <input autoFocus className={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a name…" aria-label="Find or add a person" />
      <div className="absolute z-10 mt-1 w-72 max-w-[80vw] overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-lg">
        {list.map((p) => (
          <button key={p.id} type="button" onClick={() => { onPick(p.id); setOpen(false); }} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-neutral-50">
            <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: COLOUR[p.colour].dot }} />
            <span className="font-semibold">{p.name}</span>
            <span className="ml-auto text-xs text-neutral-500">{p.kind}{p.usualFeeCents ? ` · ${usd(p.usualFeeCents)}` : ''}</span>
          </button>
        ))}
        {list.length === 0 && !q.trim() && <p className="px-3 py-2 text-xs text-neutral-500">Nobody on the list yet. Type a name to add them.</p>}
        {list.length > 0 && q.trim() && !exact && <p className="border-t border-neutral-100 px-3 py-2 text-xs text-neutral-500">Not one of these? Type the full name to add a new person.</p>}
        {q.trim() && !exact && list.length === 0 && (
          <button type="button" disabled={busy} onClick={async () => { await onAddNew(q.trim()); setOpen(false); }}
            className="w-full border-t border-neutral-100 px-3 py-2 text-left text-sm font-semibold text-teal-800 hover:bg-teal-50">+ Add “{q.trim()}” as a new person</button>
        )}
      </div>
    </div>
  );
}
