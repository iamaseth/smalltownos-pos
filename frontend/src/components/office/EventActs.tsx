'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Events → Acts (the event coordinator's month timetable, like her December
 * sheet). Switch between Riverside and Bassac Lane; the acts bar is shared by both. Drag an act onto a
 * day (iPad: tap the act, then the day), then fill in the time, price, poster, invoice and posts.
 * Checks only warn. Bassac Lane is only planned here: never paid here, not in Riverside's money or reports.
 * Posters: every poster of the month, tap for full size. Posts to make: until Postiz is connected.
 */

export type Venue = 'riverside' | 'bassac';
interface Act { id: string; name: string; usualFeeCents: number | null; active: boolean }
interface Post { id: string; when: string; whenName: string; at: string | null; channels: string[]; body: string | null; status: 'waiting' | 'done'; doneBy: string | null; sendAt: string | null }
export interface Booking {
  id: string; venue: Venue; talentId: string; act: string; date: string; start: string | null; end: string | null; priceCents: number | null; note: string | null;
  paid: { at: string; by: string | null; how: string | null } | null; payBy?: string | null; poster: { id: string; mime: string } | null; invoice: { id: string; mime: string } | null;
  posts: Post[]; warnings: string[];
}
export interface Month {
  month: string; venue: Venue; venueName: string; venues: { id: Venue; name: string }[]; days: string[]; talent: Act[]; bookings: Booking[];
  channels: string[]; postWhen: { id: string; name: string; needsTime: boolean }[];
  totals: { riversideCents: number; bassacCents: number; toPayCents: number; acts: number; postsWaiting: number; postersMissing: number };
}

export const CHANNEL_NAME: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', telegram: 'Telegram' };
const VENUE_KEY = 'backstreet.eventsVenue';
/** Acts get soft rainbow colours in the order of the acts list, so the list reads red → orange → … → pink. */
const ACT_COLOURS = [
  { block: 'border border-red-200 border-l-4 border-l-red-500 bg-red-100 text-red-950', chip: 'border-red-300 bg-red-100 text-red-900', dot: 'bg-red-500', soft: 'bg-red-50 text-red-900 border-red-300' },
  { block: 'border border-orange-200 border-l-4 border-l-orange-500 bg-orange-100 text-orange-950', chip: 'border-orange-300 bg-orange-100 text-orange-900', dot: 'bg-orange-500', soft: 'bg-orange-50 text-orange-900 border-orange-300' },
  { block: 'border border-amber-200 border-l-4 border-l-amber-500 bg-amber-100 text-amber-950', chip: 'border-amber-300 bg-amber-100 text-amber-900', dot: 'bg-amber-500', soft: 'bg-amber-50 text-amber-900 border-amber-300' },
  { block: 'border border-yellow-200 border-l-4 border-l-yellow-500 bg-yellow-100 text-yellow-950', chip: 'border-yellow-300 bg-yellow-100 text-yellow-900', dot: 'bg-yellow-500', soft: 'bg-yellow-50 text-yellow-900 border-yellow-300' },
  { block: 'border border-lime-200 border-l-4 border-l-lime-500 bg-lime-100 text-lime-950', chip: 'border-lime-300 bg-lime-100 text-lime-900', dot: 'bg-lime-500', soft: 'bg-lime-50 text-lime-900 border-lime-300' },
  { block: 'border border-green-200 border-l-4 border-l-green-500 bg-green-100 text-green-950', chip: 'border-green-300 bg-green-100 text-green-900', dot: 'bg-green-500', soft: 'bg-green-50 text-green-900 border-green-300' },
  { block: 'border border-teal-200 border-l-4 border-l-teal-500 bg-teal-100 text-teal-950', chip: 'border-teal-300 bg-teal-100 text-teal-900', dot: 'bg-teal-500', soft: 'bg-teal-50 text-teal-900 border-teal-300' },
  { block: 'border border-sky-200 border-l-4 border-l-sky-500 bg-sky-100 text-sky-950', chip: 'border-sky-300 bg-sky-100 text-sky-900', dot: 'bg-sky-500', soft: 'bg-sky-50 text-sky-900 border-sky-300' },
  { block: 'border border-blue-200 border-l-4 border-l-blue-500 bg-blue-100 text-blue-950', chip: 'border-blue-300 bg-blue-100 text-blue-900', dot: 'bg-blue-500', soft: 'bg-blue-50 text-blue-900 border-blue-300' },
  { block: 'border border-indigo-200 border-l-4 border-l-indigo-500 bg-indigo-100 text-indigo-950', chip: 'border-indigo-300 bg-indigo-100 text-indigo-900', dot: 'bg-indigo-500', soft: 'bg-indigo-50 text-indigo-900 border-indigo-300' },
  { block: 'border border-violet-200 border-l-4 border-l-violet-500 bg-violet-100 text-violet-950', chip: 'border-violet-300 bg-violet-100 text-violet-900', dot: 'bg-violet-500', soft: 'bg-violet-50 text-violet-900 border-violet-300' },
  { block: 'border border-fuchsia-200 border-l-4 border-l-fuchsia-500 bg-fuchsia-100 text-fuchsia-950', chip: 'border-fuchsia-300 bg-fuchsia-100 text-fuchsia-900', dot: 'bg-fuchsia-500', soft: 'bg-fuchsia-50 text-fuchsia-900 border-fuchsia-300' },
  { block: 'border border-pink-200 border-l-4 border-l-pink-500 bg-pink-100 text-pink-950', chip: 'border-pink-300 bg-pink-100 text-pink-900', dot: 'bg-pink-500', soft: 'bg-pink-50 text-pink-900 border-pink-300' },
];
const actOrder = new Map<string, number>();
export function setActOrder(ids: string[]) { actOrder.clear(); ids.forEach((id, i) => actOrder.set(id, i)); }
export function actColour(key: string) {
  const i = actOrder.get(key);
  if (i != null) return ACT_COLOURS[Math.floor((i * ACT_COLOURS.length) / Math.max(actOrder.size, 1)) % ACT_COLOURS.length];
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ACT_COLOURS[h % ACT_COLOURS.length];
}
/** Day headings go light to dark through the week (Monday light lilac → Sunday deep purple), like the paper sheet. */
const WEEK_SHADES = ['bg-violet-200 text-violet-950', 'bg-violet-300 text-violet-950', 'bg-violet-400 text-white', 'bg-violet-500 text-white', 'bg-violet-600 text-white', 'bg-violet-700 text-white', 'bg-violet-800 text-white'];
const shadeOf = (d: string) => WEEK_SHADES[(new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7];
const PICK_ON = 'bg-fuchsia-600 text-white shadow-sm';
const PICK_OFF = 'text-violet-950 hover:bg-violet-200';
const STAT_TONES = ['text-violet-800', 'text-purple-800', 'text-fuchsia-700', 'text-pink-700'];
export const money = (c: number | null | undefined) => (c == null ? 'price?' : `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const toCents = (s: string): number | null => { const t = s.trim().replace(/^\$/, ''); if (!t) return null; const n = Math.round(Number(t) * 100); return Number.isFinite(n) && n >= 0 ? n : NaN; };
export const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
export const longDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
export const monthTitle = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m: string, n: number) => { const [y, mm] = m.split('-').map(Number); const x = new Date(Date.UTC(y, mm - 1 + n, 1)); return x.toISOString().slice(0, 7); };
export const timeText = (b: Booking) => (b.start ? `${b.start}${b.end ? `–${b.end}` : ''}` : 'time?');
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const loadErr = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not load the calendar. Check the connection, then tap Try again.');
const input = 'h-10 w-full rounded-lg border border-neutral-300 bg-white px-2 text-sm';
const label = 'block text-xs font-semibold text-neutral-600';
const isWeekend = (d: string) => [0, 5, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay());

export function readVenue(): Venue { try { return localStorage.getItem(VENUE_KEY) === 'bassac' ? 'bassac' : 'riverside'; } catch { return 'riverside'; } }
export function keepVenue(v: Venue) { try { localStorage.setItem(VENUE_KEY, v); } catch { /* private mode */ } }

/** Photos are made smaller before upload (long side 1600 px); a PDF goes as it is. */
async function fileToData(file: File): Promise<string> {
  const raw = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => no(r.error); r.readAsDataURL(file); });
  if (!file.type.startsWith('image/')) return raw;
  try {
    const img = await new Promise<HTMLImageElement>((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = raw; });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } catch { return raw; }
}

/** Posters and invoices need the login, so they are fetched and shown as a data URL
 * (the page's security rules only allow data: pictures, not blob:). */
export function useFileUrl(id: string | null | undefined): string | null {
  const [got, setGot] = useState<{ id: string; url: string } | null>(null);
  useEffect(() => {
    if (!id) return undefined;
    let live = true;
    api.get(`/office/events/acts/file/${id}`, { responseType: 'blob' })
      .then(({ data }) => {
        const reader = new FileReader();
        reader.onload = () => { if (live) setGot({ id, url: String(reader.result) }); };
        reader.readAsDataURL(data as Blob);
      })
      .catch(() => { /* shown as empty */ });
    return () => { live = false; };
  }, [id]);
  return got && got.id === id ? got.url : null;
}
/** A PDF invoice opens in a new tab (a blob: link is fine for that, just not as a picture). */
export function openPdf(id: string) {
  const tab = window.open('', '_blank');
  api.get(`/office/events/acts/file/${id}`, { responseType: 'blob' })
    .then(({ data }) => { const url = URL.createObjectURL(data as Blob); if (tab) tab.location.href = url; else window.location.href = url; })
    .catch(() => { tab?.close(); });
}

export function Thumb({ id, className, alt }: { id: string | null | undefined; className: string; alt: string }) {
  const url = useFileUrl(id);
  return url ? <img src={url} alt={alt} className={`${className} object-cover`} /> : <span className={`${className} block bg-neutral-100`} />;
}

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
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

function PickFile({ text, accept, busy, onFile, className }: { text: string; accept: string; busy: boolean; onFile: (f: File) => void; className?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" disabled={busy} onClick={() => ref.current?.click()} className={className ?? 'h-10 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold'}>{text}</button>
      <input ref={ref} type="file" accept={accept} className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); }} />
    </>
  );
}

function BigPoster({ b, busy, onClose, onChange }: { b: Booking; busy: boolean; onClose: () => void; onChange: (f: File) => void }) {
  const url = useFileUrl(b.poster?.id);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div role="dialog" aria-label={`Poster: ${b.act}`} className="max-h-full w-full max-w-lg overflow-y-auto rounded-2xl bg-white p-3" onClick={(e) => e.stopPropagation()}>
        {url ? <img src={url} alt={`Poster for ${b.act}`} className="w-full rounded-xl" /> : <p className="p-8 text-center text-sm text-neutral-600">{b.poster ? 'Loading…' : 'No poster yet.'}</p>}
        <p className="mt-2 font-bold">{b.act} · {longDay(b.date)} · {timeText(b)}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" onClick={onClose} className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white">Looks right</button>
          <PickFile text={b.poster ? 'Change photo' : 'Upload poster'} accept="image/*" busy={busy} onFile={onChange} />
        </div>
      </div>
    </div>
  );
}

export function ActsView({ view, fixedVenue }: { view: 'acts' | 'posters' | 'posts'; fixedVenue?: Venue }) {
  const [page, setPage] = useState<Month | null>(null);
  const [venueState, setVenue] = useState<Venue>('riverside');
  const venue = fixedVenue ?? venueState;
  const [mode, setMode] = useState<Mode>('week');
  const [anchor, setAnchor] = useState<string>(todayLocal());
  const [err, setErr] = useState<string | null>(null);
  const [warn, setWarn] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [bigId, setBigId] = useState<string | null>(null);
  const [newAct, setNewAct] = useState<null | { name: string; price: string }>(null);
  const shown: Mode = view === 'acts' ? mode : 'month';
  const query = useMemo(() => rangeOf(shown, anchor), [shown, anchor]);

  const load = useCallback((q: Record<string, string>, v: Venue) => {
    api.get<Month>('/office/events/acts/month', { params: { venue: v, ...q } })
      .then(({ data }) => { setPage(data); setErr(null); })
      // Never keep showing the old days under a new title (e.g. a week under "December").
      .catch((x) => { setPage(null); setErr(loadErr(x)); });
  }, []);
  // After the first paint, so the page renders the same on the server and in the browser.
  useEffect(() => { void Promise.resolve().then(() => { const v = readVenue(); setVenue(v); setMode(readMode()); }); }, []);
  useEffect(() => { void Promise.resolve().then(() => load(query, venue)); }, [load, query, venue]);

  const post = useCallback(async <R,>(p: string, body: Record<string, unknown>): Promise<R | null | false> => {
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Month; result: R }>(`/office/events/acts${p}`, { ...query, venue, ...body });
      setPage(data.page); setErr(null);
      return data.result;
    } catch (x) { setErr(errText(x)); return false; } finally { setBusy(false); }
  }, [query, venue]);

  const switchVenue = (v: Venue) => { setVenue(v); keepVenue(v); setOpenId(null); setPicked(null); };
  const switchMode = (m: Mode) => { setMode(m); keepMode(m); };
  const actOf = useMemo(() => new Map((page?.talent ?? []).map((t) => [t.id, t])), [page]);
  const open = page?.bookings.find((b) => b.id === openId) ?? null;
  const big = page?.bookings.find((b) => b.id === bigId) ?? null;
  const shownWarn = (w: string[]) => setWarn(w.filter((x) => !x.startsWith('No time yet')));

  /** A new booking: on a day (Month), or on a time (Day / Week: 1 hour, then drag its edge). */
  const book = async (talentId: string, date: string, startMin: number | null) => {
    setPicked(null);
    const times = startMin == null ? {} : { start: hhmm(startMin), end: hhmm(startMin + 60) };
    const r = await post<{ id: string; warnings: string[] }>('/booking', { booking: { venue, talentId, date, ...times } });
    if (r) { shownWarn(r.warnings); if (startMin == null) setOpenId(r.id); }
  };
  /** Move a booking to another day (Month) or another day and time (Day / Week), keeping its length. */
  const move = async (b: Booking, date: string, startMin: number | null) => {
    const fields: Record<string, unknown> = { id: b.id, date };
    if (startMin != null) {
      const len = b.start ? span(b.start, b.end)[1] - span(b.start, b.end)[0] : 60;
      fields.start = hhmm(startMin); fields.end = hhmm(startMin + len);
    }
    const r = await post<{ id: string; warnings: string[] }>('/booking', { booking: fields });
    if (r) shownWarn(r.warnings);
  };
  const resize = async (b: Booking, endMin: number) => {
    const r = await post<{ id: string; warnings: string[] }>('/booking', { booking: { id: b.id, end: hhmm(endMin) } });
    if (r) shownWarn(r.warnings);
  };
  const drop = (date: string, startMin: number | null, data: string) => {
    const [kind, id] = data.split(':');
    if (kind === 'act' && id) void book(id, date, startMin);
    const b = kind === 'booking' ? page?.bookings.find((x) => x.id === id) : undefined;
    if (b) void move(b, date, startMin);
  };
  const upload = async (b: Booking, kind: 'poster' | 'invoice', f: File) => {
    setBusy(true);
    try { const data = await fileToData(f); setBusy(false); await post('/file', { bookingId: b.id, kind, data }); } catch { setBusy(false); setErr('That file could not be read. Try again.'); }
  };

  if (!page) {
    return err ? (
      <div className="flex flex-wrap items-center gap-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">
        <span role="alert">{err}</span>
        <button type="button" onClick={() => load(query, venue)} className="h-9 rounded-lg border border-red-300 bg-white px-3 font-semibold">Try again</button>
      </div>
    ) : <p className="text-sm text-neutral-600">Loading…</p>;
  }
  const mine = page.bookings;

  const top = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {!fixedVenue && <div className="flex rounded-xl border-2 border-violet-300 bg-violet-100 p-1" role="radiogroup" aria-label="Place">
          {page.venues.map((v) => (
            <button key={v.id} type="button" role="radio" aria-checked={venue === v.id} onClick={() => switchVenue(v.id)}
              className={`h-9 rounded-lg px-4 text-sm font-bold ${venue === v.id ? PICK_ON : PICK_OFF}`}>{v.name}</button>
          ))}
        </div>}
        {view === 'acts' && (
          <div className="flex rounded-xl border-2 border-violet-300 bg-violet-100 p-1" role="radiogroup" aria-label="View">
            {(['day', 'week', 'month'] as Mode[]).map((m) => (
              <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => switchMode(m)}
                className={`h-9 rounded-lg px-4 text-sm font-bold ${mode === m ? PICK_ON : PICK_OFF}`}>{MODE_NAME[m]}</button>
            ))}
          </div>
        )}
        <div className="flex h-10 items-center rounded-lg border-2 border-violet-300 bg-white text-violet-950">
          <button type="button" aria-label="Back" className="h-10 w-10 text-lg" onClick={() => setAnchor(step(shown, anchor, -1))}>‹</button>
          <span className="min-w-40 px-1 text-center font-bold">{rangeTitle(shown, anchor)}</span>
          <button type="button" aria-label="Forward" className="h-10 w-10 text-lg" onClick={() => setAnchor(step(shown, anchor, 1))}>›</button>
        </div>
        <button type="button" onClick={() => setAnchor(todayLocal())} className="h-10 rounded-lg border-2 border-violet-300 bg-white px-4 text-sm font-bold text-violet-900 hover:bg-violet-50">Today</button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {([
          [`${page.venueName} acts ${shown === 'day' ? 'this day' : shown === 'week' ? 'this week' : 'this month'}`, money(venue === 'riverside' ? page.totals.riversideCents : page.totals.bassacCents)],
          ...(venue === 'riverside' ? [['Still to pay', money(page.totals.toPayCents)]] : []),
          ['Posts waiting', String(page.totals.postsWaiting)],
          ['Without a poster', String(page.totals.postersMissing)],
        ] as [string, string][]).map(([k, v], i) => (
          <div key={k} className="flex items-center justify-between rounded-xl border border-violet-200 bg-white px-4 py-3">
            <span className="text-sm font-semibold text-neutral-700">{k}</span><span className={`text-2xl font-bold ${STAT_TONES[i % STAT_TONES.length]}`}>{v}</span>
          </div>
        ))}
      </div>
      {venue === 'bassac' && <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">Bassac Lane is only planned here: its acts are not paid here and are not in Riverside&apos;s drawer, sales or reports.</p>}
      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
      {warn.length > 0 && (
        <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {warn.map((w) => <p key={w}>{w}</p>)}
          <button type="button" onClick={() => setWarn([])} className="mt-1 text-xs font-semibold underline">OK</button>
        </div>
      )}
    </div>
  );

  const sheet = open && (
    <BookingSheet key={open.id} b={open} page={page} busy={busy}
      onClose={() => { setOpenId(null); setWarn([]); }}
      onSave={async (fields) => { const r = await post<{ warnings: string[] }>('/booking', { booking: { id: open.id, ...fields } }); if (r) setWarn(r.warnings.filter((w) => !w.startsWith('No time yet'))); return !!r; }}
      onRemove={async () => { if (await post('/booking/remove', { id: open.id }) !== false) setOpenId(null); }}
      onFile={(kind, f) => upload(open, kind, f)}
      onAddPost={async (p) => (await post('/post', { bookingId: open.id, ...p })) !== false}
      onRemovePost={(id) => post('/post/remove', { id })}
      onBigPoster={() => setBigId(open.id)} />
  );
  const bigView = big && <BigPoster b={big} busy={busy} onClose={() => setBigId(null)} onChange={(f) => upload(big, 'poster', f)} />;

  /* ── Posters ── */
  if (view === 'posters') {
    const days = page.days.filter((d) => mine.some((b) => b.date === d));
    return (
      <section className="space-y-3" aria-label="Posters">
        {top}
        {days.length === 0 && <p className="rounded-2xl border border-dashed border-neutral-300 bg-white p-6 text-center text-sm text-neutral-600">No acts at {page.venueName} this month yet. Add them on the Acts tab.</p>}
        {days.map((d) => (
          <div key={d}>
            <p className="mb-1 text-sm font-bold">{longDay(d)}</p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
              {mine.filter((b) => b.date === d).map((b) => (
                <button key={b.id} type="button" onClick={() => (b.poster ? setBigId(b.id) : setOpenId(b.id))} className="text-left">
                  {b.poster ? <Thumb id={b.poster.id} alt={`Poster for ${b.act}`} className="aspect-[4/5] w-full rounded-xl border border-neutral-200" />
                    : <span className="flex aspect-[4/5] w-full items-center justify-center rounded-xl border-2 border-dashed border-amber-400 text-sm font-semibold text-amber-800">+ add poster</span>}
                  <span className="mt-1 block text-sm font-semibold leading-tight">{b.act}</span>
                  <span className="block text-xs text-neutral-600">{timeText(b)}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
        {bigView}{sheet}
      </section>
    );
  }

  /* ── Posts to make ── */
  if (view === 'posts') {
    const all = mine.flatMap((b) => b.posts.map((p) => ({ p, b })));
    const waiting = all.filter((x) => x.p.status === 'waiting').sort((a, z) => (a.p.sendAt ?? '9999').localeCompare(z.p.sendAt ?? '9999'));
    const done = all.filter((x) => x.p.status === 'done');
    const copy = (s: string) => { try { void navigator.clipboard.writeText(s); } catch { /* not allowed */ } };
    return (
      <section className="space-y-3" aria-label="Posts to make">
        {top}
        <p className="text-sm text-neutral-600">Postiz is not connected yet, so these are made by hand: copy the text, save the poster, post it, then tap <b>Posted</b>. Once Postiz is connected they go out by themselves.</p>
        {waiting.length === 0 && <p className="rounded-2xl border border-dashed border-neutral-300 bg-white p-6 text-center text-sm text-neutral-600">No posts waiting at {page.venueName}. Add posts inside an act.</p>}
        {waiting.map(({ p, b }) => (
          <div key={p.id} className="flex gap-3 rounded-2xl border border-neutral-200 bg-white p-3">
            <button type="button" onClick={() => (b.poster ? setBigId(b.id) : setOpenId(b.id))} className="w-20 shrink-0">
              {b.poster ? <Thumb id={b.poster.id} alt={`Poster for ${b.act}`} className="aspect-[4/5] w-20 rounded-lg" /> : <span className="flex aspect-[4/5] w-20 items-center justify-center rounded-lg border-2 border-dashed border-amber-400 text-xs text-amber-800">no poster</span>}
            </button>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-bold">{p.sendAt ? `${longDay(p.sendAt.slice(0, 10))} ${p.sendAt.slice(11)}` : 'Waiting for the act’s time'}</p>
              <p className="text-sm">{b.act} · {longDay(b.date)} · {timeText(b)} · {p.whenName}</p>
              <p className="text-xs text-neutral-600">{p.channels.map((c) => CHANNEL_NAME[c] ?? c).join(', ')}</p>
              {p.body && <p className="whitespace-pre-wrap rounded-lg bg-neutral-50 p-2 text-sm">{p.body}</p>}
              <div className="flex flex-wrap gap-2 pt-1">
                {p.body && <button type="button" onClick={() => copy(p.body ?? '')} className="h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Copy text</button>}
                <button type="button" disabled={busy} onClick={() => void post('/post/done', { id: p.id, done: true })} className="h-9 rounded-lg bg-neutral-900 px-3 text-sm font-semibold text-white">Posted</button>
              </div>
            </div>
          </div>
        ))}
        {done.length > 0 && (
          <details className="rounded-2xl border border-neutral-200 bg-white p-3">
            <summary className="cursor-pointer text-sm font-semibold">Already posted ({done.length})</summary>
            {done.map(({ p, b }) => (
              <p key={p.id} className="mt-2 flex items-center justify-between gap-2 text-sm">
                <span>{b.act} · {longDay(b.date)} · {p.whenName}{p.doneBy ? ` · by ${p.doneBy}` : ''}</span>
                <button type="button" onClick={() => void post('/post/done', { id: p.id, done: false })} className="text-xs font-semibold underline">Undo</button>
              </p>
            ))}
          </details>
        )}
        {bigView}{sheet}
      </section>
    );
  }

  /* ── Acts (the timetable) ── */
  const acts = page.talent.filter((t) => t.active);
  setActOrder(acts.map((t) => t.id));
  return (
    <section className="space-y-3" aria-label="Acts">
      {top}
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-2xl border border-violet-200 bg-violet-50 p-3 shadow-sm">
        <span className="text-sm font-bold text-violet-900">{shown === 'month' ? 'Acts: drag onto a day' : 'Acts: drag onto a time'}</span>
        {acts.map((t) => (
          <button key={t.id} type="button" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `act:${t.id}`)}
            onClick={() => setPicked((p) => (p === t.id ? null : t.id))} aria-pressed={picked === t.id}
            className={`flex cursor-grab items-center gap-1.5 rounded-full border px-3 py-1 text-sm font-semibold ${picked === t.id ? 'border-fuchsia-600 bg-fuchsia-600 text-white' : actColour(t.id).chip}`}>
            <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${actColour(t.id).dot}`} />{t.name}
          </button>
        ))}
        <button type="button" onClick={() => setNewAct({ name: '', price: '' })} className="h-8 rounded-full border border-dashed border-violet-400 px-3 text-sm font-semibold text-violet-800 hover:bg-violet-100">+ New act</button>
        {picked && <p className="w-full text-sm font-semibold text-fuchsia-800">Now tap {shown === 'month' ? 'a day' : 'a time'} for <b>{actOf.get(picked)?.name}</b>. Tap the act again to cancel.</p>}
      </div>

      {shown === 'month'
        ? <MonthGrid days={page.days} bookings={mine} picked={picked} onDrop={(d, data) => drop(d, null, data)} onTapDay={(d) => { if (picked) void book(picked, d, null); else { setAnchor(d); switchMode('day'); } }} onOpen={(id) => { setPicked(null); setOpenId(id); }} />
        : <TimeGrid days={page.days} bookings={mine} picked={picked} busy={busy}
            onDrop={(d, m, data) => drop(d, m, data)} onTapSlot={(d, m) => { if (picked) void book(picked, d, m); }}
            onOpen={(id) => { setPicked(null); setOpenId(id); }} onResize={(b, endMin) => void resize(b, endMin)}
            onDayName={(d) => { setAnchor(d); switchMode('day'); }} />}
      <p className="text-xs text-neutral-600">{shown === 'month'
        ? 'Drop an act on a day, then add the time in Day or Week. Tap a day to open it.'
        : 'Drop an act on a time: it starts there, 1 hour long. Drag its bottom edge to make it longer or shorter (30 minutes at a time). Drag the act to move it. Tap it for price, poster, invoice and posts. Times after midnight belong to that night.'}</p>

      {newAct && (
        <Sheet title="New act" onClose={() => setNewAct(null)}>
          <div className="space-y-3">
            <label className={label}>Name<input className={input} value={newAct.name} autoFocus onChange={(e) => setNewAct({ ...newAct, name: e.target.value })} placeholder="DJ, band, show…" /></label>
            <label className={label}>Usual price $ (can be changed on each night)<input className={input} inputMode="decimal" value={newAct.price} onChange={(e) => setNewAct({ ...newAct, price: e.target.value })} /></label>
            <p className="text-xs text-neutral-600">The act is shared by Riverside and Bassac Lane. Contact and other details: Talent tab.</p>
            <button type="button" disabled={busy || !newAct.name.trim()} onClick={async () => {
              const c = toCents(newAct.price);
              if (Number.isNaN(c)) { setErr('Price: type a dollar amount, like 75.'); return; }
              if (await post('/act', { name: newAct.name, usualFeeCents: c }) !== false) setNewAct(null);
            }} className="h-11 w-full rounded-lg bg-neutral-900 text-sm font-semibold text-white disabled:opacity-50">Add act</button>
          </div>
        </Sheet>
      )}
      {bigView}{sheet}
    </section>
  );
}

/* ── the calendar: Day, Week and Month ── */
export type Mode = 'day' | 'week' | 'month';
export const MODE_NAME: Record<Mode, string> = { day: 'Day', week: 'Week', month: 'Month' };
const MODE_KEY = 'backstreet.eventsView';
/** The last view used; the first time, Day on a phone (a week does not fit) and Week on an iPad or computer. */
function readMode(): Mode {
  const first: Mode = typeof window !== 'undefined' && window.innerWidth < 640 ? 'day' : 'week';
  try { const m = localStorage.getItem(MODE_KEY); return m === 'day' || m === 'week' || m === 'month' ? m : first; } catch { return first; }
}
function keepMode(m: Mode) { try { localStorage.setItem(MODE_KEY, m); } catch { /* private mode */ } }
export function todayLocal(): string { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
export function plusDays(d: string, n: number): string { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
export function mondayOf(d: string): string { return plusDays(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7)); }
export function rangeOf(m: Mode, a: string): Record<string, string> {
  if (m === 'month') return { month: a.slice(0, 7) };
  if (m === 'day') return { from: a, to: a };
  const mon = mondayOf(a);
  return { from: mon, to: plusDays(mon, 6) };
}
export function step(m: Mode, a: string, n: number): string {
  if (m === 'day') return plusDays(a, n);
  if (m === 'week') return plusDays(a, 7 * n);
  return `${shiftMonth(a.slice(0, 7), n)}-01`;
}
export function rangeTitle(m: Mode, a: string): string {
  if (m === 'month') return monthTitle(a.slice(0, 7));
  if (m === 'day') return longDay(a);
  const mon = mondayOf(a); const sun = plusDays(mon, 6);
  const f = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
  return `${f(mon, { day: 'numeric', month: 'short' })} – ${f(sun, { day: 'numeric', month: 'short' })}`;
}
/** Minutes from midnight of the night's date: 01:00 after midnight is 25:00 of that night. */
const NIGHT = 6 * 60;
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const nightMin = (t: string) => { const m = toMin(t); return m < NIGHT ? m + 1440 : m; };
function span(start: string, end: string | null): [number, number] {
  const a = nightMin(start);
  if (!end) return [a, a + 60];
  let b = nightMin(end);
  if (b <= a) b += 1440;
  return [a, b];
}
const hhmm = (m: number) => { const x = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };
const ROW_H = 26;
const FIRST = NIGHT; const LAST = 27 * 60; // 06:00 to 03:00
const FOLD_FROM = 10 * 60; const FOLD_TO = 17 * 60; // the quiet middle of the day, folded unless used

function TimeGrid({ days, bookings, picked, busy, onDrop, onTapSlot, onOpen, onResize, onDayName }: {
  days: string[]; bookings: Booking[]; picked: string | null; busy: boolean;
  onDrop: (d: string, m: number, data: string) => void; onTapSlot: (d: string, m: number) => void; onOpen: (id: string) => void;
  onResize: (b: Booking, endMin: number) => void; onDayName: (d: string) => void;
}) {
  const [showDay, setShowDay] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  const [grow, setGrow] = useState<null | { id: string; y0: number; len0: number; len: number; start: number }>(null);
  const timed = bookings.filter((b) => b.start);
  const usesDay = timed.some((b) => { const [a, z] = span(b.start as string, b.end); return a < FOLD_TO && z > FOLD_FROM; });
  const open = showDay || usesDay;
  const rows: number[] = [];
  for (let m = FIRST; m < LAST; m += 30) if (open || m < FOLD_FROM || m >= FOLD_TO) rows.push(m);
  const yOf = (m: number) => {
    let i = rows.findIndex((r) => r + 30 > m);
    if (i < 0) i = rows.length;
    const r = rows[i];
    return i * ROW_H + (r != null && m > r ? ((m - r) / 30) * ROW_H : 0);
  };
  const untimed = bookings.filter((b) => !b.start);
  return (
    <div className="overflow-x-auto rounded-2xl border-2 border-violet-300 bg-white">
      <div className="grid" style={{ gridTemplateColumns: `52px repeat(${days.length}, minmax(${days.length > 1 ? 110 : 200}px, 1fr))` }}>
        <div className="border-b border-violet-200 bg-violet-100" />
        {days.map((d) => (
          <div key={d} className={`border-b border-l border-white/40 px-2 py-2 ${d === todayLocal() ? 'bg-fuchsia-600 text-white' : shadeOf(d)}`}>
            <button type="button" onClick={() => onDayName(d)} className="text-sm font-bold hover:underline">{dayName(d)}</button>
            {untimed.filter((b) => b.date === d).map((b) => (
              <button key={b.id} type="button" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `booking:${b.id}`)} onClick={() => onOpen(b.id)}
                className={`mt-1 block w-full truncate rounded-md border-2 border-dashed px-1.5 py-0.5 text-left text-xs font-semibold ${actColour(b.talentId).soft}`}>{b.act} · time?</button>
            ))}
          </div>
        ))}
        <div className="relative">
          {rows.map((m, i) => (
            <div key={m} style={{ height: ROW_H }} className={`border-b border-violet-100 bg-violet-50 pr-1 text-right text-[11px] font-semibold text-violet-800 ${i > 0 && rows[i - 1] + 30 !== m ? 'border-t-2 border-t-violet-300' : ''}`}>{m % 60 === 0 ? hhmm(m) : ''}</div>
          ))}
        </div>
        {days.map((d) => {
          const list = timed.filter((b) => b.date === d).map((b) => ({ b, s: span(b.start as string, b.end) })).sort((x, y) => x.s[0] - y.s[0]);
          const lanes: number[] = [];
          const laneOf = list.map(({ s }) => { let k = lanes.findIndex((endAt) => endAt <= s[0]); if (k < 0) { k = lanes.length; lanes.push(s[1]); } else lanes[k] = s[1]; return k; });
          const n = Math.max(1, lanes.length);
          return (
            <div key={d} className={`relative border-l border-violet-200 ${isWeekend(d) ? 'bg-purple-50/60' : ''}`} style={{ height: rows.length * ROW_H }}>
              {rows.map((m) => {
                const key = `${d}|${m}`;
                return (
                  <div key={m} style={{ height: ROW_H }}
                    onDragOver={(e) => { e.preventDefault(); setOver(key); }} onDragLeave={() => setOver((k) => (k === key ? null : k))}
                    onDrop={(e) => { e.preventDefault(); setOver(null); onDrop(d, m, e.dataTransfer.getData('text/plain')); }}
                    onClick={() => onTapSlot(d, m)}
                    className={`border-b ${m % 60 === 0 ? 'border-violet-100' : 'border-dashed border-violet-50'} ${over === key ? 'bg-yellow-200' : ''} ${picked ? 'cursor-pointer hover:bg-yellow-100' : ''}`} />
                );
              })}
              {list.map(({ b, s }, i) => {
                const len = grow?.id === b.id ? grow.len : s[1] - s[0];
                const top = yOf(s[0]);
                const height = Math.max(ROW_H - 2, yOf(s[0] + len) - top - 2);
                const warn = b.warnings.some((w) => !w.startsWith('No time yet'));
                return (
                  <div key={b.id} draggable={!grow} onDragStart={(e) => e.dataTransfer.setData('text/plain', `booking:${b.id}`)}
                    onClick={(e) => { e.stopPropagation(); onOpen(b.id); }} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(b.id); }}
                    className={`absolute cursor-pointer overflow-hidden rounded-md px-1.5 py-0.5 text-xs leading-tight ${actColour(b.talentId).block}`}
                    style={{ top: top + 1, height, left: `calc(${(i < laneOf.length ? laneOf[i] : 0) * (100 / n)}% + 2px)`, width: `calc(${100 / n}% - 4px)` }}>
                    <span className="block truncate font-bold">{b.act}</span>
                    <span className="block truncate">{hhmm(s[0])}–{hhmm(s[0] + len)} · {money(b.priceCents)}{b.paid ? ' · paid' : ''}</span>
                    {warn && <span className="block truncate font-semibold text-amber-700">⚠ Check times</span>}
                    <span aria-label="Drag to make longer or shorter" role="slider" aria-valuenow={len} tabIndex={-1}
                      onClick={(e) => e.stopPropagation()}
                      // The handle holds the pointer while resizing, so letting go anywhere (even outside the day) finishes it.
                      onPointerDown={(e) => { if (busy) return; e.stopPropagation(); e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setGrow({ id: b.id, y0: e.clientY, len0: s[1] - s[0], len: s[1] - s[0], start: s[0] }); }}
                      onPointerMove={(e) => { if (grow?.id === b.id) { const steps = Math.round((e.clientY - grow.y0) / ROW_H); setGrow({ ...grow, len: Math.max(30, Math.min(grow.len0 + steps * 30, LAST - grow.start)) }); } }}
                      onPointerUp={(e) => { if (grow?.id === b.id) { e.currentTarget.releasePointerCapture(e.pointerId); const g = grow; setGrow(null); if (g.len !== g.len0) onResize(b, g.start + g.len); } }}
                      onPointerCancel={() => setGrow(null)}
                      onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }} draggable={false}
                      className="absolute inset-x-0 bottom-0 flex h-3 cursor-ns-resize touch-none items-center justify-center">
                      <span className="block h-1 w-7 rounded bg-current opacity-30" />
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      {!usesDay && (
        <button type="button" onClick={() => setShowDay((x) => !x)} className="w-full border-t-2 border-violet-200 bg-violet-50 py-1.5 text-xs font-bold text-violet-800">
          {showDay ? 'Hide 10:00 – 17:00' : 'Show 10:00 – 17:00'}
        </button>
      )}
    </div>
  );
}

function MonthGrid({ days, bookings, picked, onDrop, onTapDay, onOpen }: {
  days: string[]; bookings: Booking[]; picked: string | null; onDrop: (d: string, data: string) => void; onTapDay: (d: string) => void; onOpen: (id: string) => void;
}) {
  const [over, setOver] = useState<string | null>(null);
  const pad = days.length ? (new Date(`${days[0]}T12:00:00Z`).getUTCDay() + 6) % 7 : 0;
  return (
    <div className="grid grid-cols-7 overflow-hidden rounded-2xl border-2 border-violet-300 bg-white">
      {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((w, i) => <div key={w} className={`border-b border-white/40 px-2 py-1.5 text-xs font-bold ${WEEK_SHADES[i]}`}>{w}</div>)}
      {Array.from({ length: pad }, (_, i) => <div key={`p${i}`} className="border-b border-l border-violet-100 bg-violet-50" />)}
      {days.map((d) => (
        <div key={d} onDragOver={(e) => { e.preventDefault(); setOver(d); }} onDragLeave={() => setOver((k) => (k === d ? null : k))}
          onDrop={(e) => { e.preventDefault(); setOver(null); onDrop(d, e.dataTransfer.getData('text/plain')); }}
          onClick={() => onTapDay(d)}
          className={`min-h-24 cursor-pointer border-b border-l border-violet-100 p-1 ${over === d ? 'bg-yellow-200' : isWeekend(d) ? 'bg-purple-50' : ''} ${picked ? 'hover:bg-yellow-100' : ''}`}>
          <span className={`inline-block rounded px-1 text-xs font-bold ${d === todayLocal() ? 'bg-fuchsia-600 text-white' : 'text-violet-900'}`}>{Number(d.slice(8))}</span>
          {bookings.filter((b) => b.date === d).map((b) => (
            <button key={b.id} type="button" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `booking:${b.id}`)}
              onClick={(e) => { e.stopPropagation(); onOpen(b.id); }}
              className={`mt-0.5 block w-full truncate rounded px-1 text-left text-[11px] font-semibold ${actColour(b.talentId).block}`}>{b.start ?? 'time?'} {b.act}</button>
          ))}
        </div>
      ))}
    </div>
  );
}

function BookingSheet({ b, page, busy, onClose, onSave, onRemove, onFile, onAddPost, onRemovePost, onBigPoster }: {
  b: Booking; page: Month; busy: boolean; onClose: () => void;
  onSave: (f: Record<string, unknown>) => Promise<boolean>; onRemove: () => void; onFile: (kind: 'poster' | 'invoice', f: File) => void;
  onAddPost: (p: Record<string, unknown>) => Promise<boolean>; onRemovePost: (id: string) => void; onBigPoster: () => void;
}) {
  const [start, setStart] = useState(b.start ?? '');
  const [end, setEnd] = useState(b.end ?? '');
  const [price, setPrice] = useState(b.priceCents == null ? '' : String(b.priceCents / 100));
  const [note, setNote] = useState(b.note ?? '');
  const [local, setLocal] = useState<string | null>(null);
  const [when, setWhen] = useState('');
  const [at, setAt] = useState('');
  const [ch, setCh] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [bigInvoice, setBigInvoice] = useState(false);
  const invoiceUrl = useFileUrl(b.invoice && b.invoice.mime !== 'application/pdf' ? b.invoice.id : null);
  const needsTime = page.postWhen.find((w) => w.id === when)?.needsTime ?? false;
  const changed = start !== (b.start ?? '') || end !== (b.end ?? '') || price !== (b.priceCents == null ? '' : String(b.priceCents / 100)) || note !== (b.note ?? '');
  const toggle = (c: string) => setCh((x) => (c === 'all' ? (x.length === page.channels.length ? [] : [...page.channels]) : x.includes(c) ? x.filter((y) => y !== c) : [...x, c]));

  return (
    <Sheet title={`${b.act} · ${longDay(b.date)} · ${b.venue === 'bassac' ? 'Bassac Lane' : 'Riverside'}`} onClose={onClose}>
      <div className="space-y-4">
        {b.warnings.length > 0 && <div className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{b.warnings.map((w) => <p key={w}>{w}</p>)}</div>}
        <div className="grid grid-cols-3 gap-2">
          <label className={label}>Starts<input type="time" className={input} value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label className={label}>Ends<input type="time" className={input} value={end} onChange={(e) => setEnd(e.target.value)} /></label>
          <label className={label}>Price $<input className={input} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
        </div>
        <label className={label}>Note<input className={input} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Sound check 18:30, two mics…" /></label>
        {local && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{local}</p>}
        <button type="button" disabled={busy || !changed} onClick={async () => {
          const c = toCents(price);
          if (Number.isNaN(c)) { setLocal('Price: type a dollar amount, like 75.'); return; }
          setLocal(null);
          await onSave({ start: start || null, end: end || null, priceCents: c, note });
        }} className="h-11 w-full rounded-lg bg-neutral-900 text-sm font-semibold text-white disabled:opacity-40">{changed ? 'Save' : 'Saved'}</button>

        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="mb-2 text-sm font-bold">Poster</p>
          <div className="flex items-center gap-3">
            {b.poster ? <button type="button" onClick={onBigPoster}><Thumb id={b.poster.id} alt={`Poster for ${b.act}`} className="h-24 w-20 rounded-lg" /></button>
              : <span className="flex h-24 w-20 items-center justify-center rounded-lg border-2 border-dashed border-amber-400 text-xs text-amber-800">no poster</span>}
            <PickFile text={b.poster ? 'Change photo' : 'Upload poster'} accept="image/*" busy={busy} onFile={(f) => onFile('poster', f)} />
          </div>
        </div>

        {b.venue === 'riverside' && <div className="rounded-xl border border-neutral-200 p-3">
          <p className="mb-2 text-sm font-bold">Invoice {!b.invoice && <span className="ml-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">Invoice missing</span>}</p>
          <div className="flex flex-wrap items-center gap-2">
            {b.invoice && b.invoice.mime === 'application/pdf' && <button type="button" onClick={() => openPdf(b.invoice?.id ?? '')} className="h-10 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Open invoice (PDF)</button>}
            {b.invoice && invoiceUrl && <button type="button" onClick={() => setBigInvoice(true)}><img src={invoiceUrl} alt="Invoice" className="h-24 rounded-lg border border-neutral-200" /></button>}
            <PickFile text={b.invoice ? 'Change invoice' : 'Take photo or upload'} accept="image/*,application/pdf" busy={busy} onFile={(f) => onFile('invoice', f)} />
          </div>
          <p className="mt-2 text-xs text-neutral-600">{b.paid ? `Paid${b.paid.by ? ` by ${b.paid.by}` : ''}.` : b.payBy ? `To pay later, by ${longDay(b.payBy)} (Payroll → Talent and events, or Payables).` : 'To pay (Payroll → Talent and events, or Payables).'}</p>
        </div>}

        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="text-sm font-bold">Posts</p>
          <p className="mb-2 text-xs text-neutral-600">One post for each time you add. They go to Postiz once it is connected; until then they wait in Posts to make.</p>
          {b.posts.length === 0 && <p className="text-xs text-neutral-600">No posts yet.</p>}
          {b.posts.map((p) => (
            <div key={p.id} className="mb-1 flex items-center justify-between gap-2 rounded-lg bg-neutral-50 px-2 py-1.5 text-sm">
              <span>{p.whenName}{p.at ? ` at ${p.at}` : ''} · {p.channels.map((c) => CHANNEL_NAME[c] ?? c).join(', ')}{p.status === 'done' ? ' · posted' : ''}</span>
              <button type="button" aria-label="Remove post" disabled={busy} onClick={() => onRemovePost(p.id)} className="h-8 w-8 rounded-lg border border-neutral-300">×</button>
            </div>
          ))}
          <div className="mt-3 space-y-2 border-t border-neutral-100 pt-3">
            <div className="grid grid-cols-2 gap-2">
              <label className={label}>When<select className={input} value={when} onChange={(e) => setWhen(e.target.value)}>
                <option value="">Pick…</option>
                {page.postWhen.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select></label>
              {needsTime && <label className={label}>At<input type="time" className={input} value={at} onChange={(e) => setAt(e.target.value)} /></label>}
            </div>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Channels">
              {['all', ...page.channels].map((c) => {
                const on = c === 'all' ? ch.length === page.channels.length : ch.includes(c);
                return (
                  <label key={c} className={`flex h-9 items-center gap-1.5 rounded-lg border px-2 text-sm ${on ? 'border-teal-700 bg-teal-50' : 'border-neutral-300'}`}>
                    <input type="checkbox" checked={on} onChange={() => toggle(c)} />{c === 'all' ? 'All' : CHANNEL_NAME[c]}
                  </label>
                );
              })}
            </div>
            <label className={label}>Post text<textarea className="w-full rounded-lg border border-neutral-300 p-2 text-sm" rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>
            <button type="button" disabled={busy || !when || ch.length === 0 || (needsTime && !at)} onClick={async () => {
              if (await onAddPost({ when, at: needsTime ? at : null, channels: ch, body: text })) { setWhen(''); setAt(''); }
            }} className="h-10 rounded-lg border border-neutral-900 px-4 text-sm font-semibold disabled:opacity-40">+ Add post</button>
          </div>
        </div>

        {bigInvoice && invoiceUrl && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" onClick={() => setBigInvoice(false)}>
            <img src={invoiceUrl} alt="Invoice, full size" className="max-h-full max-w-full rounded-xl bg-white" />
          </div>
        )}
        {!b.paid && (confirmRemove ? (
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={onRemove} className="h-10 flex-1 rounded-lg bg-red-700 text-sm font-semibold text-white">Yes, remove</button>
            <button type="button" onClick={() => setConfirmRemove(false)} className="h-10 flex-1 rounded-lg border border-neutral-300 text-sm font-semibold">Keep it</button>
          </div>
        ) : (
          <button type="button" onClick={() => setConfirmRemove(true)} className="h-10 w-full rounded-lg border border-red-300 text-sm font-semibold text-red-800">Remove from this day</button>
        ))}
      </div>
    </Sheet>
  );
}
