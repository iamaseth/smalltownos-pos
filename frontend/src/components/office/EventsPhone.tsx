'use client';

/**
 * BackStreet Riverside Events on a phone: an overview, not a place to change things.
 * - Calendar opens to the week: one line per day with that night's acts and prices; totals on one line;
 *   the acts list closed at the bottom. Day / Week / Month stay.
 * - Acts to pay: who played this month, owed or paid (with the date). Paying stays in Payables.
 * - Tapping a show opens its details on top (poster, invoice, posts, paid or not); closing it leaves the
 *   view exactly as it was. Booking, moving and paying are done on the computer.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';
import {
  CHANNEL_NAME, MODE_NAME, Sheet, Thumb, actColour, longDay, money, monthTitle, openPdf, plusDays, rangeOf, rangeTitle, setActOrder,
  step, timeText, todayLocal, type Booking, type Mode, type Month, type Venue,
} from '@/components/office/EventActs';

const MODE_KEY = 'backstreet.eventsPhoneView';
const readMode = (): Mode => { try { const m = localStorage.getItem(MODE_KEY); return m === 'day' || m === 'month' ? m : 'week'; } catch { return 'week'; } };
const keepMode = (m: Mode) => { try { localStorage.setItem(MODE_KEY, m); } catch { /* private mode */ } };
const loadErr = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not load. Check the connection, then tap Try again.');
const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
const dayNum = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDate();
const paidDay = (at: string) => new Date(at.replace(' ', 'T') + (at.endsWith('Z') ? '' : 'Z')).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Phnom_Penh' });

function useMonthPage(venue: Venue, q: Record<string, string>) {
  const [page, setPage] = useState<Month | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const key = JSON.stringify([venue, q]);
  const load = useCallback(() => {
    api.get<Month>('/office/events/acts/month', { params: { venue, ...q } })
      .then(({ data }) => { setActOrder(data.talent.map((t) => t.id)); setPage(data); setErr(null); })
      .catch((x) => { setPage(null); setErr(loadErr(x)); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { void Promise.resolve().then(load); }, [load]);
  return { page, err, load };
}

function Problem({ err, onRetry }: { err: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">
      <span role="alert">{err}</span>
      <button type="button" onClick={onRetry} className="h-8 rounded-lg border border-red-300 bg-white px-3 font-semibold">Try again</button>
    </div>
  );
}

/** One show, read only: what the coordinator needs to check. */
function ShowDetails({ b, venueName, onClose }: { b: Booking; venueName: string; onClose: () => void }) {
  return (
    <Sheet title={b.act} onClose={onClose}>
      <dl className="grid grid-cols-[6rem_1fr] gap-y-2 text-sm">
        <dt className="text-neutral-500">When</dt><dd className="font-semibold">{longDay(b.date)} · {timeText(b)}</dd>
        <dt className="text-neutral-500">Where</dt><dd>{venueName}</dd>
        <dt className="text-neutral-500">Price</dt><dd className="font-semibold">{money(b.priceCents)}</dd>
        <dt className="text-neutral-500">Paid</dt>
        <dd>{b.paid ? <span className="rounded-md bg-green-100 px-2 py-0.5 font-semibold text-green-800">Paid {paidDay(b.paid.at)}{b.paid.how ? ` · ${b.paid.how}` : ''}</span>
          : <span className="rounded-md bg-amber-100 px-2 py-0.5 font-semibold text-amber-900">Not paid yet</span>}</dd>
        {b.note && (<><dt className="text-neutral-500">Note</dt><dd>{b.note}</dd></>)}
      </dl>
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-neutral-500">Poster</p>
          {b.poster ? <Thumb id={b.poster.id} alt="Poster" className="aspect-[3/4] w-full rounded-lg" /> : <p className="rounded-lg bg-neutral-100 px-2 py-6 text-center text-xs text-neutral-500">No poster yet</p>}
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-neutral-500">Invoice</p>
          {b.invoice
            ? (b.invoice.mime === 'application/pdf'
              ? <button type="button" onClick={() => openPdf(b.invoice!.id)} className="h-10 w-full rounded-lg border border-neutral-300 text-sm font-semibold">Open invoice (PDF)</button>
              : <Thumb id={b.invoice.id} alt="Invoice" className="aspect-[3/4] w-full rounded-lg" />)
            : <p className="rounded-lg bg-neutral-100 px-2 py-6 text-center text-xs text-neutral-500">No invoice yet</p>}
        </div>
      </div>
      <p className="mt-4 mb-1 text-xs font-semibold text-neutral-500">Posts</p>
      {b.posts.length === 0 ? <p className="text-sm text-neutral-500">No posts planned.</p> : (
        <ul className="space-y-1 text-sm">
          {b.posts.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 rounded-lg bg-neutral-50 px-2 py-1.5">
              <span>{p.whenName}{p.at ? ` ${p.at}` : ''} · {p.channels.map((c) => CHANNEL_NAME[c] ?? c).join(', ')}</span>
              <span className={`rounded-md px-1.5 py-0.5 text-xs font-semibold ${p.status === 'done' ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-900'}`}>{p.status === 'done' ? 'Done' : 'Waiting'}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-5 text-xs text-neutral-500">To change this show, use Office → Events on the computer. Paying is done in Payables.</p>
    </Sheet>
  );
}

function ShowLine({ b, onOpen }: { b: Booking; onOpen: () => void }) {
  const c = actColour(b.talentId);
  return (
    <button type="button" onClick={onOpen} className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm font-semibold ${c.soft} border`}>
      <span className="min-w-0 truncate">{b.start ? <span className="mr-1 font-normal opacity-80">{b.start}</span> : null}{b.act}</span>
      <span className="shrink-0 font-bold">{money(b.priceCents)}</span>
    </button>
  );
}

export function PhoneCalendar({ venue }: { venue: Venue }) {
  const [mode, setMode] = useState<Mode>('week');
  const [anchor, setAnchor] = useState(todayLocal());
  const [actsOpen, setActsOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => { void Promise.resolve().then(() => setMode(readMode())); }, []);
  const q = useMemo(() => rangeOf(mode, anchor), [mode, anchor]);
  const { page, err, load } = useMonthPage(venue, q);
  const days = useMemo(() => {
    if (mode === 'day') return [anchor];
    if (mode === 'week') { const mon = q.from; return Array.from({ length: 7 }, (_, i) => plusDays(mon, i)); }
    return page?.days ?? [];
  }, [mode, anchor, q, page]);
  const byDay = useMemo(() => {
    const m = new Map<string, Booking[]>();
    for (const b of page?.bookings ?? []) { const l = m.get(b.date) ?? []; l.push(b); m.set(b.date, l); }
    for (const l of m.values()) l.sort((a, b) => (a.start ?? '99').localeCompare(b.start ?? '99'));
    return m;
  }, [page]);
  const open = page?.bookings.find((b) => b.id === openId) ?? null;
  const today = todayLocal();
  const switchMode = (m: Mode) => { setMode(m); keepMode(m); };
  const total = page ? (venue === 'riverside' ? page.totals.riversideCents : page.totals.bassacCents) : 0;
  const shownDays = mode === 'month' ? days.filter((d) => byDay.has(d)) : days;

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <div className="flex flex-1 items-center justify-between rounded-xl border border-violet-200 bg-white px-1 text-sm font-bold text-violet-950">
          <button type="button" aria-label="Back" className="h-9 w-8 text-lg" onClick={() => setAnchor(step(mode, anchor, -1))}>‹</button>
          <button type="button" onClick={() => setAnchor(todayLocal())} className="truncate" title="Today">{rangeTitle(mode, anchor)}</button>
          <button type="button" aria-label="Forward" className="h-9 w-8 text-lg" onClick={() => setAnchor(step(mode, anchor, 1))}>›</button>
        </div>
        <div className="flex overflow-hidden rounded-xl border border-violet-200 bg-white" role="radiogroup" aria-label="View">
          {(['day', 'week', 'month'] as Mode[]).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => switchMode(m)}
              className={`h-9 px-2 text-xs font-bold ${mode === m ? 'bg-fuchsia-600 text-white' : 'text-violet-950'}`}>{MODE_NAME[m]}</button>
          ))}
        </div>
      </div>
      {err && <Problem err={err} onRetry={load} />}
      {page && (
        <>
          <p className="flex flex-wrap items-center justify-between gap-x-3 rounded-xl border border-neutral-200 bg-white px-3 py-2 text-sm">
            <span><b>{page.totals.acts} {page.totals.acts === 1 ? 'act' : 'acts'}</b> · {money(total)}</span>
            <span>{venue === 'riverside' && <>To pay <b>{money(page.totals.toPayCents)}</b> · </>}Posts <b>{page.totals.postsWaiting}</b> · No poster <b>{page.totals.postersMissing}</b></span>
          </p>
          <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white">
            {shownDays.length === 0 && <p className="px-3 py-4 text-sm text-neutral-500">No acts this month.</p>}
            {shownDays.map((d) => {
              const list = byDay.get(d) ?? [];
              return (
                <div key={d} className={`flex gap-3 border-t border-neutral-100 px-3 py-2 first:border-t-0 ${d === today ? 'bg-fuchsia-50' : ''}`}>
                  <div className="w-11 shrink-0 pt-1 text-[13px] font-extrabold leading-tight text-violet-900">{shortDay(d)}<span className="block text-[11px] font-semibold text-neutral-400">{dayNum(d)}</span></div>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    {list.length === 0 ? <span className="pt-1 text-sm text-neutral-400">No acts</span> : list.map((b) => <ShowLine key={b.id} b={b} onOpen={() => setOpenId(b.id)} />)}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white">
            <button type="button" onClick={() => setActsOpen((o) => !o)} aria-expanded={actsOpen} className="flex w-full items-center justify-between px-3 py-2.5 text-sm font-bold">
              <span>Acts <span className="font-normal text-neutral-500">· {page.talent.filter((t) => t.active).length}</span></span><span>{actsOpen ? '▾' : '▸'}</span>
            </button>
            {actsOpen && page.talent.filter((t) => t.active).map((t) => (
              <div key={t.id} className="flex items-center justify-between border-t border-neutral-100 px-3 py-2 text-sm">
                <span className="flex items-center gap-2"><span className={`h-2.5 w-2.5 rounded-full ${actColour(t.id).dot}`} />{t.name}</span>
                <span className="text-neutral-600">{t.usualFeeCents != null ? money(t.usualFeeCents) : ''}</span>
              </div>
            ))}
          </div>
          <p className="px-1 text-xs text-neutral-500">Tap a show for its poster, invoice and posts. To book or move an act, use the Office on the computer.</p>
        </>
      )}
      {!page && !err && <p className="text-sm text-neutral-500">Loading…</p>}
      {open && page && <ShowDetails b={open} venueName={page.venueName} onClose={() => setOpenId(null)} />}
    </div>
  );
}

/** Acts to pay: this month's shows, owed or paid. Seeing only; the manager pays in Payables. */
export function PhoneActsToPay({ venue }: { venue: Venue }) {
  const [month, setMonth] = useState(todayLocal().slice(0, 7));
  const [openId, setOpenId] = useState<string | null>(null);
  const q = useMemo(() => ({ month }), [month]);
  const { page, err, load } = useMonthPage(venue, q);
  const list = useMemo(() => [...(page?.bookings ?? [])].sort((a, b) => (a.paid ? 1 : 0) - (b.paid ? 1 : 0) || a.date.localeCompare(b.date)), [page]);
  const owed = list.filter((b) => !b.paid).reduce((s, b) => s + (b.priceCents ?? 0), 0);
  const paid = list.filter((b) => b.paid).reduce((s, b) => s + (b.priceCents ?? 0), 0);
  const open = list.find((b) => b.id === openId) ?? null;
  const shift = (n: number) => { const [y, m] = month.split('-').map(Number); setMonth(new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)); };
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between rounded-xl border border-violet-200 bg-white px-1 text-sm font-bold text-violet-950">
        <button type="button" aria-label="Back" className="h-9 w-8 text-lg" onClick={() => shift(-1)}>‹</button>
        <span>{monthTitle(month)}</span>
        <button type="button" aria-label="Forward" className="h-9 w-8 text-lg" onClick={() => shift(1)}>›</button>
      </div>
      {err && <Problem err={err} onRetry={load} />}
      {venue === 'bassac' && <p className="rounded-xl bg-sky-50 px-3 py-2 text-sm text-sky-900">Bassac Lane acts are not paid from here.</p>}
      {page && venue === 'riverside' && (
        <>
          <p className="flex items-center justify-between rounded-xl border border-neutral-200 bg-white px-3 py-2 text-sm">
            <span>Owed <b className={owed ? 'text-red-700' : ''}>{money(owed)}</b></span>
            <span>Paid <b>{money(paid)}</b> · {list.length} {list.length === 1 ? 'show' : 'shows'}</span>
          </p>
          <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white">
            {list.length === 0 && <p className="px-3 py-4 text-sm text-neutral-500">No shows this month.</p>}
            {list.map((b) => (
              <button key={b.id} type="button" onClick={() => setOpenId(b.id)} className="flex w-full items-center justify-between gap-2 border-t border-neutral-100 px-3 py-2 text-left first:border-t-0">
                <span className="min-w-0"><span className="block truncate text-sm font-semibold">{b.act}</span><span className="block text-xs text-neutral-500">{longDay(b.date)}</span></span>
                {b.paid
                  ? <span className="shrink-0 rounded-md bg-green-100 px-2 py-0.5 text-xs font-bold text-green-800">Paid {paidDay(b.paid.at)} · {money(b.priceCents)}</span>
                  : <span className="shrink-0 rounded-md bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-900">Owed · {money(b.priceCents)}</span>}
              </button>
            ))}
          </div>
          <p className="px-1 text-xs text-neutral-500">The manager pays acts in Payables → Talent and events.</p>
        </>
      )}
      {open && page && <ShowDetails b={open} venueName={page.venueName} onClose={() => setOpenId(null)} />}
    </div>
  );
}
