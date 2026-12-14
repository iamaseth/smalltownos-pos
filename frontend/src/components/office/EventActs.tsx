'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Events → Acts (the event coordinator's month timetable, like her December
 * sheet). Switch between Riverside and Bassac Lane; the acts bar is shared by both. Drag an act onto a
 * day (iPad: tap the act, then the day), then fill in the time, price, poster, invoice and posts.
 * Checks only warn. Bassac Lane is only kept here: it is not in Riverside's money or reports.
 * Posters: every poster of the month, tap for full size. Posts to make: until Postiz is connected.
 */

type Venue = 'riverside' | 'bassac';
interface Act { id: string; name: string; usualFeeCents: number | null; active: boolean }
interface Post { id: string; when: string; whenName: string; at: string | null; channels: string[]; body: string | null; status: 'waiting' | 'done'; doneBy: string | null; sendAt: string | null }
interface Booking {
  id: string; venue: Venue; talentId: string; act: string; date: string; start: string | null; end: string | null; priceCents: number | null; note: string | null;
  paid: { at: string; by: string | null; how: string | null } | null; poster: { id: string; mime: string } | null; invoice: { id: string; mime: string } | null;
  posts: Post[]; warnings: string[];
}
interface Month {
  month: string; venue: Venue; venueName: string; venues: { id: Venue; name: string }[]; days: string[]; talent: Act[]; bookings: Booking[];
  channels: string[]; postWhen: { id: string; name: string; needsTime: boolean }[];
  totals: { riversideCents: number; bassacCents: number; toPayCents: number; acts: number; postsWaiting: number; postersMissing: number };
}

const CHANNEL_NAME: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', telegram: 'Telegram' };
const VENUE_KEY = 'backstreet.eventsVenue';
const money = (c: number | null | undefined) => (c == null ? 'price?' : `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const toCents = (s: string): number | null => { const t = s.trim().replace(/^\$/, ''); if (!t) return null; const n = Math.round(Number(t) * 100); return Number.isFinite(n) && n >= 0 ? n : NaN; };
const dayName = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
const longDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const monthTitle = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m: string, n: number) => { const [y, mm] = m.split('-').map(Number); const x = new Date(Date.UTC(y, mm - 1 + n, 1)); return x.toISOString().slice(0, 7); };
const timeText = (b: Booking) => (b.start ? `${b.start}${b.end ? `–${b.end}` : ''}` : 'time?');
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const input = 'h-10 w-full rounded-lg border border-neutral-300 bg-white px-2 text-sm';
const label = 'block text-xs font-semibold text-neutral-600';
const isWeekend = (d: string) => [0, 5, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay());

function readVenue(): Venue { try { return localStorage.getItem(VENUE_KEY) === 'bassac' ? 'bassac' : 'riverside'; } catch { return 'riverside'; } }
function keepVenue(v: Venue) { try { localStorage.setItem(VENUE_KEY, v); } catch { /* private mode */ } }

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
function useFileUrl(id: string | null | undefined): string | null {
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
function openPdf(id: string) {
  const tab = window.open('', '_blank');
  api.get(`/office/events/acts/file/${id}`, { responseType: 'blob' })
    .then(({ data }) => { const url = URL.createObjectURL(data as Blob); if (tab) tab.location.href = url; else window.location.href = url; })
    .catch(() => { tab?.close(); });
}

function Thumb({ id, className, alt }: { id: string | null | undefined; className: string; alt: string }) {
  const url = useFileUrl(id);
  return url ? <img src={url} alt={alt} className={`${className} object-cover`} /> : <span className={`${className} block bg-neutral-100`} />;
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

export function ActsView({ view }: { view: 'acts' | 'posters' | 'posts' }) {
  const [page, setPage] = useState<Month | null>(null);
  const [venue, setVenue] = useState<Venue>('riverside');
  const [month, setMonth] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [warn, setWarn] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [bigId, setBigId] = useState<string | null>(null);
  const [newAct, setNewAct] = useState<null | { name: string; price: string }>(null);

  const load = useCallback((m: string | null, v: Venue) => {
    api.get<Month>('/office/events/acts/month', { params: { venue: v, ...(m ? { month: m } : {}) } })
      .then(({ data }) => { setPage(data); setMonth(data.month); setErr(null); })
      .catch((x) => setErr(errText(x)));
  }, []);
  // After the first paint, so the page renders the same on the server and in the browser.
  useEffect(() => { void Promise.resolve().then(() => { const v = readVenue(); setVenue(v); load(null, v); }); }, [load]);

  const post = useCallback(async <R,>(p: string, body: Record<string, unknown>): Promise<R | null | false> => {
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Month; result: R }>(`/office/events/acts${p}`, { month, venue, ...body });
      setPage(data.page); setErr(null);
      return data.result;
    } catch (x) { setErr(errText(x)); return false; } finally { setBusy(false); }
  }, [month, venue]);

  const switchVenue = (v: Venue) => { setVenue(v); keepVenue(v); setOpenId(null); setPicked(null); load(month, v); };
  const actOf = useMemo(() => new Map((page?.talent ?? []).map((t) => [t.id, t])), [page]);
  const open = page?.bookings.find((b) => b.id === openId) ?? null;
  const big = page?.bookings.find((b) => b.id === bigId) ?? null;

  const book = async (talentId: string, date: string) => {
    setPicked(null); setOver(null);
    const r = await post<{ id: string; warnings: string[] }>('/booking', { booking: { venue, talentId, date } });
    if (r) { setWarn(r.warnings.filter((w) => !w.startsWith('No time yet'))); setOpenId(r.id); }
  };
  const move = async (id: string, date: string) => {
    setOver(null);
    const r = await post<{ id: string; warnings: string[] }>('/booking', { booking: { id, date } });
    if (r && r.warnings.length) setWarn(r.warnings.filter((w) => !w.startsWith('No time yet')));
  };
  const drop = (date: string, data: string) => {
    const [kind, id] = data.split(':');
    if (kind === 'act' && id) void book(id, date);
    if (kind === 'booking' && id) void move(id, date);
  };
  const upload = async (b: Booking, kind: 'poster' | 'invoice', f: File) => {
    setBusy(true);
    try { const data = await fileToData(f); setBusy(false); await post('/file', { bookingId: b.id, kind, data }); } catch { setBusy(false); setErr('That file could not be read. Try again.'); }
  };

  if (!page) return <p className="text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const mine = page.bookings;

  const top = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-xl border border-neutral-300 bg-white p-1" role="radiogroup" aria-label="Place">
          {page.venues.map((v) => (
            <button key={v.id} type="button" role="radio" aria-checked={venue === v.id} onClick={() => switchVenue(v.id)}
              className={`h-9 rounded-lg px-4 text-sm font-semibold ${venue === v.id ? 'bg-neutral-900 text-white' : ''}`}>{v.name}</button>
          ))}
        </div>
        <div className="flex h-10 items-center rounded-lg border border-neutral-200 bg-white">
          <button type="button" aria-label="Previous month" className="h-10 w-10 text-lg" onClick={() => load(shiftMonth(page.month, -1), venue)}>‹</button>
          <span className="min-w-36 text-center font-bold">{monthTitle(page.month)}</span>
          <button type="button" aria-label="Next month" className="h-10 w-10 text-lg" onClick={() => load(shiftMonth(page.month, 1), venue)}>›</button>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {([
          [`${page.venueName} acts this month`, money(venue === 'riverside' ? page.totals.riversideCents : page.totals.bassacCents)],
          ['Still to pay', money(page.totals.toPayCents)],
          ['Posts waiting', String(page.totals.postsWaiting)],
          ['Without a poster', String(page.totals.postersMissing)],
        ] as [string, string][]).map(([k, v]) => (
          <div key={k} className="flex items-center justify-between rounded-xl border border-neutral-200 bg-white px-4 py-3">
            <span className="text-sm text-neutral-700">{k}</span><span className="text-xl font-bold">{v}</span>
          </div>
        ))}
      </div>
      {venue === 'bassac' && <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">Bassac Lane is only kept here: it is not in Riverside&apos;s drawer, sales or reports.</p>}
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
  return (
    <section className="space-y-3" aria-label="Acts">
      {top}
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-2xl border border-neutral-200 bg-white p-3 shadow-sm">
        <span className="text-sm font-semibold">Acts: drag onto a day</span>
        {acts.map((t) => (
          <button key={t.id} type="button" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `act:${t.id}`)}
            onClick={() => setPicked((p) => (p === t.id ? null : t.id))} aria-pressed={picked === t.id}
            className={`cursor-grab rounded-lg border px-3 py-1.5 text-sm font-semibold ${picked === t.id ? 'border-teal-700 bg-teal-700 text-white' : 'border-pink-200 bg-pink-50 text-pink-900'}`}>
            {t.name}
          </button>
        ))}
        <button type="button" onClick={() => setNewAct({ name: '', price: '' })} className="h-9 rounded-lg border border-dashed border-neutral-400 px-3 text-sm font-semibold">+ New act</button>
        {picked && <p className="w-full text-sm text-teal-900">Now tap a day for <b>{actOf.get(picked)?.name}</b>. Tap the act again to cancel.</p>}
      </div>

      <div className="overflow-hidden rounded-2xl border border-neutral-200 bg-white">
        {page.days.map((d) => {
          const list = mine.filter((b) => b.date === d);
          return (
            <div key={d}
              onDragOver={(e) => { e.preventDefault(); setOver(d); }} onDragLeave={() => setOver((k) => (k === d ? null : k))}
              onDrop={(e) => { e.preventDefault(); drop(d, e.dataTransfer.getData('text/plain')); }}
              onClick={() => { if (picked) void book(picked, d); }}
              className={`grid grid-cols-[72px_1fr] gap-2 border-t border-neutral-100 p-1.5 first:border-t-0 ${over === d ? 'bg-teal-50' : isWeekend(d) ? 'bg-slate-50' : ''} ${picked ? 'cursor-pointer' : ''}`}>
              <span className="pt-2 text-sm font-semibold text-neutral-700">{dayName(d)}</span>
              <div className="flex min-h-11 flex-wrap items-start gap-2">
                {list.map((b) => (
                  <button key={b.id} type="button" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `booking:${b.id}`)}
                    onClick={(e) => { e.stopPropagation(); setPicked(null); setOpenId(b.id); }}
                    className="flex min-w-44 items-center gap-2 rounded-xl border border-neutral-300 bg-white p-1.5 text-left hover:border-teal-700">
                    {b.poster ? <Thumb id={b.poster.id} alt="" className="h-10 w-8 rounded" /> : <span className="flex h-10 w-8 items-center justify-center rounded border border-dashed border-neutral-300 text-xs text-neutral-500">+</span>}
                    <span className="flex-1 leading-tight">
                      <span className="block text-sm font-bold">{b.act}</span>
                      <span className="block text-xs text-neutral-600">{timeText(b)} · {money(b.priceCents)}</span>
                      {(b.warnings.some((w) => !w.startsWith('No time yet')) || !b.invoice) && (
                        <span className="block text-xs text-amber-800">{b.warnings.some((w) => !w.startsWith('No time yet')) ? 'Check times' : 'Invoice missing'}</span>
                      )}
                    </span>
                    <span className={`rounded-md px-1.5 py-0.5 text-xs font-semibold ${b.paid ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>{b.paid ? 'Paid' : 'To pay'}</span>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-xs text-neutral-600">Tap an act to change its time, price, poster, invoice and posts. Drag it to move it to another day. Times after midnight belong to that night (01:00 on Sat is Saturday night).</p>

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

        <div className="rounded-xl border border-neutral-200 p-3">
          <p className="mb-2 text-sm font-bold">Invoice {!b.invoice && <span className="ml-1 rounded-md bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">Invoice missing</span>}</p>
          <div className="flex flex-wrap items-center gap-2">
            {b.invoice && b.invoice.mime === 'application/pdf' && <button type="button" onClick={() => openPdf(b.invoice?.id ?? '')} className="h-10 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Open invoice (PDF)</button>}
            {b.invoice && invoiceUrl && <button type="button" onClick={() => setBigInvoice(true)}><img src={invoiceUrl} alt="Invoice" className="h-24 rounded-lg border border-neutral-200" /></button>}
            <PickFile text={b.invoice ? 'Change invoice' : 'Take photo or upload'} accept="image/*,application/pdf" busy={busy} onFile={(f) => onFile('invoice', f)} />
          </div>
          <p className="mt-2 text-xs text-neutral-600">{b.paid ? `Paid${b.paid.by ? ` by ${b.paid.by}` : ''}.` : 'To pay.'}</p>
        </div>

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
