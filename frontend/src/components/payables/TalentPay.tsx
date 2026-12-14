'use client';

import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Talent pay: the acts to pay, with their invoice. For the owner and whoever she
 * allows (events · pay), on the phone (Payables app → Talent pay) or in Office → Events → Talent pay.
 * Riverside can be paid from the drawer (also a pay-out on the shift); Bassac Lane only Bank or Other.
 */

type Venue = 'riverside' | 'bassac';
interface Row {
  id: string; act: string; date: string; start: string | null; end: string | null; priceCents: number | null; invoice: { id: string; mime: string } | null;
  paid: { at: string; by: string | null; how: string; howName: string; note: string | null; fromDrawer: boolean } | null; done: boolean;
}
interface Page {
  venue: Venue; venueName: string; venues: { id: Venue; name: string }[]; today: string; hows: { id: string; name: string }[];
  toPay: Row[]; paid: Row[]; totals: { playedNotPaidCents: number; playedNotPaid: number; comingCents: number; noInvoice: number };
}

const KEY = 'backstreet.talentPayVenue';
const money = (c: number | null) => (c == null ? 'price?' : `$${(c / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const time = (r: Row) => (r.start ? `${r.start}${r.end ? `–${r.end}` : ''}` : '');
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');

/** The invoice needs the login: fetched and shown as a data URL (blob: pictures are not allowed). */
function useInvoice(id: string | null): string | null {
  const [got, setGot] = useState<{ id: string; url: string } | null>(null);
  useEffect(() => {
    if (!id) return undefined;
    let live = true;
    api.get(`/talent-pay/invoice/${id}`, { responseType: 'blob' })
      .then(({ data }) => { const r = new FileReader(); r.onload = () => { if (live) setGot({ id, url: String(r.result) }); }; r.readAsDataURL(data as Blob); })
      .catch(() => { /* shown as missing */ });
    return () => { live = false; };
  }, [id]);
  return got && got.id === id ? got.url : null;
}
function openPdf(id: string) {
  const tab = window.open('', '_blank');
  api.get(`/talent-pay/invoice/${id}`, { responseType: 'blob' })
    .then(({ data }) => { const url = URL.createObjectURL(data as Blob); if (tab) tab.location.href = url; else window.location.href = url; })
    .catch(() => { tab?.close(); });
}

function Invoice({ inv, onBig }: { inv: Row['invoice']; onBig: (url: string) => void }) {
  const url = useInvoice(inv && inv.mime !== 'application/pdf' ? inv.id : null);
  if (!inv) return <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-900">Invoice missing</span>;
  if (inv.mime === 'application/pdf') return <button type="button" onClick={() => openPdf(inv.id)} className="h-9 rounded-lg border border-neutral-300 px-2 text-xs font-semibold">Invoice (PDF)</button>;
  return url ? <button type="button" onClick={() => onBig(url)}><img src={url} alt="Invoice" className="h-14 w-11 rounded border border-neutral-200 object-cover" /></button> : <span className="block h-14 w-11 rounded bg-neutral-100" />;
}

export function TalentPay() {
  const [page, setPage] = useState<Page | null>(null);
  const [venue, setVenue] = useState<Venue>('riverside');
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paying, setPaying] = useState<null | { row: Row; how: string; text: string }>(null);
  const [big, setBig] = useState<string | null>(null);

  const load = useCallback((v: Venue) => {
    api.get<Page>('/talent-pay', { params: { venue: v } }).then(({ data }) => { setPage(data); setErr(null); }).catch((x) => setErr(errText(x)));
  }, []);
  useEffect(() => {
    void Promise.resolve().then(() => {
      let v: Venue = 'riverside';
      try { if (localStorage.getItem(KEY) === 'bassac') v = 'bassac'; } catch { /* private mode */ }
      setVenue(v); load(v);
    });
  }, [load]);
  const switchVenue = (v: Venue) => { setVenue(v); setPaying(null); setNote(null); try { localStorage.setItem(KEY, v); } catch { /* private mode */ } load(v); };

  const pay = async () => {
    if (!paying) return;
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Page; warnings: string[] }>('/talent-pay/paid', { id: paying.row.id, how: paying.how, note: paying.text, venue });
      setPage(data.page); setErr(null); setPaying(null);
      setNote([`${paying.row.act}: paid ${money(paying.row.priceCents)}.`, ...data.warnings].join(' '));
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const undo = async (r: Row) => {
    setBusy(true);
    try { const { data } = await api.post<{ page: Page }>('/talent-pay/undo', { id: r.id, venue }); setPage(data.page); setErr(null); setNote(`${r.act}: back to “to pay”.`); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };

  if (!page) return <p className="p-3 text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const played = page.toPay.filter((r) => r.done);
  const coming = page.toPay.filter((r) => !r.done);

  const row = (r: Row) => (
    <div key={r.id} className="flex items-center gap-3 border-t border-neutral-100 px-3 py-2 first:border-t-0">
      <Invoice inv={r.invoice} onBig={setBig} />
      <div className="min-w-0 flex-1">
        <p className="font-bold leading-tight">{r.act}</p>
        <p className="text-xs text-neutral-600">{day(r.date)}{time(r) ? ` · ${time(r)}` : ''}</p>
        {r.paid && <p className="text-xs text-emerald-800">Paid · {r.paid.howName}{r.paid.by ? ` · ${r.paid.by}` : ''}{r.paid.note ? ` · ${r.paid.note}` : ''}</p>}
      </div>
      <span className="text-lg font-bold">{money(r.priceCents)}</span>
      {!r.paid && <button type="button" disabled={busy} onClick={() => { setNote(null); setPaying({ row: r, how: page.hows[0]?.id ?? 'bank', text: '' }); }} className="h-10 rounded-lg bg-neutral-900 px-3 text-sm font-semibold text-white">Pay</button>}
      {r.paid && !r.paid.fromDrawer && <button type="button" disabled={busy} onClick={() => void undo(r)} className="text-xs font-semibold underline">Undo</button>}
    </div>
  );

  return (
    <section className="space-y-3" aria-label="Talent pay">
      <div className="flex rounded-xl border border-neutral-300 bg-white p-1" role="radiogroup" aria-label="Place">
        {page.venues.map((v) => (
          <button key={v.id} type="button" role="radio" aria-checked={venue === v.id} onClick={() => switchVenue(v.id)}
            className={`h-9 flex-1 rounded-lg px-4 text-sm font-semibold ${venue === v.id ? 'bg-neutral-900 text-white' : ''}`}>{v.name}</button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2"><p className="text-xs text-neutral-600">Played, not paid ({page.totals.playedNotPaid})</p><p className="text-xl font-bold">{money(page.totals.playedNotPaidCents)}</p></div>
        <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2"><p className="text-xs text-neutral-600">Coming up</p><p className="text-xl font-bold">{money(page.totals.comingCents)}</p></div>
      </div>
      {venue === 'bassac' && <p className="rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">Bassac Lane is never paid from the Riverside drawer.</p>}
      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
      {note && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{note}</p>}

      <h2 className="text-sm font-bold">To pay: played</h2>
      <div className="rounded-2xl border border-neutral-200 bg-white">{played.length ? played.map(row) : <p className="p-3 text-sm text-neutral-600">Nothing to pay.</p>}</div>
      {coming.length > 0 && (<>
        <h2 className="text-sm font-bold">Coming up</h2>
        <div className="rounded-2xl border border-neutral-200 bg-white">{coming.map(row)}</div>
      </>)}
      {page.paid.length > 0 && (
        <details className="rounded-2xl border border-neutral-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Paid ({page.paid.length})</summary>
          {page.paid.map(row)}
        </details>
      )}

      {paying && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={() => setPaying(null)}>
          <div role="dialog" aria-label={`Pay ${paying.row.act}`} className="w-full max-w-md space-y-3 rounded-t-2xl bg-white p-4 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-lg font-bold">{paying.row.act} · {money(paying.row.priceCents)}</p>
            <p className="text-sm text-neutral-600">{day(paying.row.date)} · {page.venueName}</p>
            {!paying.row.invoice && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">No invoice yet. You can still pay; ask for the invoice.</p>}
            <div className="grid gap-2" role="radiogroup" aria-label="How">
              {page.hows.map((h) => (
                <button key={h.id} type="button" role="radio" aria-checked={paying.how === h.id} onClick={() => setPaying({ ...paying, how: h.id })}
                  className={`h-11 rounded-xl border text-sm font-semibold ${paying.how === h.id ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300'}`}>
                  {h.id === 'drawer' ? 'From the Riverside drawer' : h.id === 'bank' ? 'Bank (ABA / ACLEDA)' : 'Other'}
                </button>
              ))}
            </div>
            {paying.how === 'drawer' && <p className="text-xs text-neutral-600">Goes on this shift as a pay-out, so the cash count stays right.</p>}
            <label className="block text-xs font-semibold text-neutral-600">Note (optional)
              <input className="mt-1 h-10 w-full rounded-lg border border-neutral-300 px-2 text-sm" value={paying.text} onChange={(e) => setPaying({ ...paying, text: e.target.value })} />
            </label>
            <div className="flex gap-2">
              <button type="button" disabled={busy} onClick={() => void pay()} className="h-11 flex-1 rounded-xl bg-emerald-700 text-sm font-semibold text-white">Paid {money(paying.row.priceCents)}</button>
              <button type="button" onClick={() => setPaying(null)} className="h-11 flex-1 rounded-xl border border-neutral-300 text-sm font-semibold">Cancel</button>
            </div>
          </div>
        </div>
      )}
      {big && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setBig(null)}>
          <img src={big} alt="Invoice, full size" className="max-h-full max-w-full rounded-xl bg-white" />
        </div>
      )}
    </section>
  );
}
