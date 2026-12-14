'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Talent pay: Riverside's acts to pay, with their invoice. For the owner and whoever
 * she allows (events · pay), on the phone (Payroll → Talent and events) or in Office → Events → Talent pay.
 * From the drawer it is also a pay-out on the shift. Bassac Lane is only planned in Events, never paid here.
 */

interface Row {
  id: string; act: string; date: string; start: string | null; end: string | null; priceCents: number | null; invoice: { id: string; mime: string } | null;
  paid: { at: string; by: string | null; how: string; howName: string; note: string | null; fromDrawer: boolean } | null; done: boolean; payBy: string | null;
}
interface Page {
  today: string; hows: { id: string; name: string }[];
  toPay: Row[]; paid: Row[]; totals: { playedNotPaidCents: number; playedNotPaid: number; comingCents: number; noInvoice: number };
}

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
async function shrink(file: File): Promise<string> {
  const raw = await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => no(r.error); r.readAsDataURL(file); });
  if (!file.type.startsWith('image/')) return raw;
  try {
    const img = await new Promise<HTMLImageElement>((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = raw; });
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } catch { return raw; }
}
const addDaysLocal = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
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

/** payId: open just the Pay window for one act (from Payables → Who we pay); onDone when it closes. */
export function TalentPay({ payId, onDone }: { payId?: string; onDone?: () => void } = {}) {
  const embedded = !!payId;
  const [page, setPage] = useState<Page | null>(null);
  const [hidden, setHidden] = useState(false);
  const [later, setLater] = useState<null | { row: Row; by: string; text: string }>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paying, setPaying] = useState<null | { row: Row; how: string; text: string; pin: string }>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [big, setBig] = useState<string | null>(null);

  const load = useCallback(() => {
    api.get<Page>('/talent-pay').then(({ data }) => { setPage(data); setErr(null); })
      .catch((x) => { if (embedded && (x as { response?: { status?: number } })?.response?.status === 403) setHidden(true); else setErr(errText(x)); });
  }, [embedded]);
  // From Payables: open the Pay window for that act as soon as it is loaded.
  useEffect(() => {
    if (!payId || !page || paying) return;
    const row = page.toPay.find((r) => r.id === payId);
    if (row) void Promise.resolve().then(() => setPaying({ row, how: page.hows[0]?.id ?? 'bank', text: '', pin: '' }));
  }, [payId, page, paying]);
  const close = () => { setPaying(null); setLater(null); setErr(null); onDone?.(); };
  const saveLater = async () => {
    if (!later) return;
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Page }>('/talent-pay/later', { id: later.row.id, payBy: later.by, note: later.text });
      setPage(data.page); setErr(null); setLater(null); setPaying(null);
      if (embedded) { onDone?.(); return; }
      setNote(`${later.row.act}: pay later${later.by ? `, by ${day(later.by)}` : ''}. It stays in Payables, Payroll and Events until it is paid.`);
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  useEffect(() => { void Promise.resolve().then(load); }, [load]);

  const pay = async () => {
    if (!paying) return;
    setBusy(true);
    try {
      const { data } = await api.post<{ page: Page; warnings: string[] }>('/talent-pay/paid', { id: paying.row.id, how: paying.how, note: paying.text, ...(paying.how === 'drawer' ? { cashierPin: paying.pin } : {}) });
      setPage(data.page); setErr(null); setPaying(null);
      if (embedded) { onDone?.(); return; }
      setNote([`${paying.row.act}: paid ${money(paying.row.priceCents)}.`, ...data.warnings].join(' '));
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  /** The performer's invoice, taken right here (photos made smaller first). */
  const addInvoice = async (f: File) => {
    if (!paying) return;
    setBusy(true);
    try {
      const data = await shrink(f);
      const { data: res } = await api.post<{ page: Page }>('/talent-pay/invoice', { id: paying.row.id, data });
      setPage(res.page); setErr(null);
      const row = [...res.page.toPay, ...res.page.paid].find((x) => x.id === paying.row.id);
      if (row) setPaying({ ...paying, row });
    } catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };
  const undo = async (r: Row) => {
    setBusy(true);
    try { const { data } = await api.post<{ page: Page }>('/talent-pay/undo', { id: r.id }); setPage(data.page); setErr(null); setNote(`${r.act}: back to “to pay”.`); }
    catch (x) { setErr(errText(x)); } finally { setBusy(false); }
  };

  if (hidden) {
    return embedded ? (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => onDone?.()}>
        <p className="rounded-xl bg-white p-4 text-sm">Paying acts is not turned on for you (Payroll: talent and events). Ask the owner.</p>
      </div>
    ) : null;
  }
  if (!page) return embedded ? null : <p className="p-3 text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const played = page.toPay.filter((r) => r.done);
  const coming = page.toPay.filter((r) => !r.done);

  const row = (r: Row) => (
    <div key={r.id} className="flex items-center gap-3 border-t border-neutral-100 px-3 py-2 first:border-t-0">
      <Invoice inv={r.invoice} onBig={setBig} />
      <div className="min-w-0 flex-1">
        <p className="font-bold leading-tight">{r.act}</p>
        <p className="text-xs text-neutral-600">{day(r.date)}{time(r) ? ` · ${time(r)}` : ''}</p>
        {!r.paid && r.payBy && <p className={`text-xs font-semibold ${r.payBy <= page.today ? 'text-red-700' : 'text-sky-800'}`}>Pay later · by {day(r.payBy)}</p>}
        {r.paid && <p className="text-xs text-emerald-800">Paid · {r.paid.howName}{r.paid.by ? ` · ${r.paid.by}` : ''}{r.paid.note ? ` · ${r.paid.note}` : ''}</p>}
      </div>
      <span className="text-lg font-bold">{money(r.priceCents)}</span>
      {!r.paid && <button type="button" disabled={busy} onClick={() => { setNote(null); setPaying({ row: r, how: page.hows[0]?.id ?? 'bank', text: '', pin: '' }); }} className="h-10 rounded-lg bg-neutral-900 px-3 text-sm font-semibold text-white">Pay</button>}
      {r.paid && !r.paid.fromDrawer && <button type="button" disabled={busy} onClick={() => void undo(r)} className="text-xs font-semibold underline">Undo</button>}
    </div>
  );

  return (
    <section className="space-y-3" aria-label="Talent pay">
      {!embedded && (<>
      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2"><p className="text-xs text-neutral-600">Played, not paid ({page.totals.playedNotPaid})</p><p className="text-xl font-bold">{money(page.totals.playedNotPaidCents)}</p></div>
        <div className="rounded-xl border border-neutral-200 bg-white px-3 py-2"><p className="text-xs text-neutral-600">Coming up</p><p className="text-xl font-bold">{money(page.totals.comingCents)}</p></div>
      </div>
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

      </>)}

      {paying && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={close}>
          <div role="dialog" aria-label={`Pay ${paying.row.act}`} className="w-full max-w-md space-y-3 rounded-t-2xl bg-white p-4 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-lg font-bold">{paying.row.act} · {money(paying.row.priceCents)}</p>
            <p className="text-sm text-neutral-600">{day(paying.row.date)}</p>
            {paying.row.invoice
              ? <div className="flex items-center gap-2 text-sm"><Invoice inv={paying.row.invoice} onBig={setBig} /><span>Invoice added. Tap it to check.</span></div>
              : (
                <div className="space-y-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  <p>The performer must give an invoice before they are paid.</p>
                  <button type="button" disabled={busy} onClick={() => fileRef.current?.click()} className="h-10 rounded-lg bg-neutral-900 px-3 text-sm font-semibold text-white">Take photo or upload</button>
                  <input ref={fileRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void addInvoice(f); }} />
                </div>
              )}
            <div className="grid gap-2" role="radiogroup" aria-label="How">
              {page.hows.map((h) => (
                <button key={h.id} type="button" role="radio" aria-checked={paying.how === h.id} onClick={() => setPaying({ ...paying, how: h.id })}
                  className={`h-11 rounded-xl border text-sm font-semibold ${paying.how === h.id ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300'}`}>
                  {h.id === 'drawer' ? 'From the drawer' : h.id === 'bank' ? 'Bank (ABA / ACLEDA)' : 'Other'}
                </button>
              ))}
            </div>
            {paying.how === 'drawer' && (
              <label className="block text-xs font-semibold text-neutral-600">Cashier PIN (the person handing over the cash)
                <input type="password" inputMode="numeric" autoComplete="off" maxLength={8} className="mt-1 h-11 w-full rounded-lg border border-neutral-300 px-2 text-lg tracking-widest" value={paying.pin} onChange={(e) => setPaying({ ...paying, pin: e.target.value.replace(/\D/g, '') })} />
                <span className="mt-1 block font-normal">It goes on this shift as a pay-out with the invoice, so it shows in today&apos;s spending at closing.</span>
              </label>
            )}
            <label className="block text-xs font-semibold text-neutral-600">Note (optional)
              <input className="mt-1 h-10 w-full rounded-lg border border-neutral-300 px-2 text-sm" value={paying.text} onChange={(e) => setPaying({ ...paying, text: e.target.value })} />
            </label>
            {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}
            <div className="flex gap-2">
              <button type="button" disabled={busy || !paying.row.invoice || (paying.how === 'drawer' && paying.pin.length < 4)} onClick={() => void pay()} className="h-11 flex-1 rounded-xl bg-emerald-700 text-sm font-semibold text-white disabled:opacity-40">Paid {money(paying.row.priceCents)}</button>
              <button type="button" onClick={close} className="h-11 flex-1 rounded-xl border border-neutral-300 text-sm font-semibold">Cancel</button>
            </div>
            <div className="border-t border-neutral-100 pt-3">
              {later?.row.id === paying.row.id ? (
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-neutral-600">Pay by (optional)
                    <input type="date" className="mt-1 h-10 w-full rounded-lg border border-neutral-300 px-2 text-sm" value={later.by} onChange={(e) => setLater({ ...later, by: e.target.value })} />
                  </label>
                  <input className="h-10 w-full rounded-lg border border-neutral-300 px-2 text-sm" placeholder="Why later (optional)" value={later.text} onChange={(e) => setLater({ ...later, text: e.target.value })} />
                  <button type="button" disabled={busy} onClick={() => void saveLater()} className="h-11 w-full rounded-xl border border-neutral-900 text-sm font-semibold">Save: pay later</button>
                </div>
              ) : (
                <button type="button" onClick={() => setLater({ row: paying.row, by: paying.row.payBy ?? addDaysLocal(page.today, 7), text: '' })} className="h-11 w-full rounded-xl border border-neutral-300 text-sm font-semibold">Pay later</button>
              )}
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
