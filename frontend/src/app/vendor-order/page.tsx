'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { shrinkPhoto } from '@/lib/receipt-photo';

/**
 * Vendor's live order page. Opened from the link we post in the vendor's Telegram group,
 * without a login. One line per item: tick, amount (− / +) and price (tap to change).
 * Anything changed shows our value crossed out next to theirs.
 */

type Line = {
  id: number; name: string; name_km: string | null; quantity: number | null; unit: string | null;
  price_minor: number | null; currency: string | null; vendor_answer: string | null; vendor_quantity: number | null; vendor_price_minor: number | null;
  photo_url: string | null;
};
type Order = {
  restaurant: string; vendor_name: string | null; number: string; date: string; language: 'km' | 'en'; terms_days: number | null;
  invoice_number: string | null; note: string | null; ready_at: string | null; expires_at: string; lines: Line[];
  invoices?: Array<{ kind: 'photo' | 'link'; host: string | null }>;
};
type Draft = { ok: boolean; qty: number; price: number | null };

const WORDS = {
  km: {
    orderFor: 'ការបញ្ជាទិញសម្រាប់', terms: (d: number) => (d === 0 ? 'បង់ប្រាក់សុទ្ធ' : `ឥណទាន ${d} ថ្ងៃ`), item: 'ទំនិញ', qty: 'ចំនួន', price: 'តម្លៃ',
    total: 'សរុប', invoice: 'លេខវិក្កយបត្ររបស់អ្នក (មិនចាំបាច់)', note: 'កំណត់ចំណាំ (មិនចាំបាច់)', save: 'រក្សាទុក', ready: 'ត្រៀមដឹកជញ្ជូន',
    readyDone: 'បានផ្ញើរួច។ អ្នកនៅតែអាចកែបានរហូតដល់ពេលដឹក។', saved: 'បានរក្សាទុក', notAvailable: 'អស់ស្តុក', tapPrice: 'ចុចដើម្បីកែតម្លៃ',
    newPrice: 'តម្លៃថ្មី', ok: 'យល់ព្រម', cancel: 'បោះបង់', loading: 'កំពុងបើក…', expires: 'តំណនេះផុតកំណត់', noLink: 'តំណនេះមិនពេញលេញ។ សូមបើកតំណចុងក្រោយក្នុងក្រុម Telegram។',
    invoiceTitle: 'វិក្កយបត្រ', invoiceNumber: 'លេខវិក្កយបត្រ', photo: 'ថតរូបវិក្កយបត្រ', photoReady: 'រូបថតរួចរាល់ (ផ្ញើពេលរក្សាទុក)', remove: 'លុប', link: 'ឬដាក់តំណវិក្កយបត្រ (https://…)',
    sentPhoto: 'បានផ្ញើរូបវិក្កយបត្រ', sentLink: 'បានផ្ញើតំណ', badPhoto: 'មិនអាចអានរូបថតបានទេ។ សូមថតម្តងទៀត។',
  },
  en: {
    orderFor: 'Order for', terms: (d: number) => (d === 0 ? 'Cash' : `Credit ${d} days`), item: 'Item', qty: 'Qty', price: 'Price',
    total: 'Total', invoice: 'Your invoice number (optional)', note: 'Note (optional)', save: 'Save', ready: 'Ready to deliver',
    readyDone: 'Sent. You can still change it until delivery.', saved: 'Saved', notAvailable: 'not available', tapPrice: 'Tap to change the price',
    newPrice: 'New price', ok: 'OK', cancel: 'Cancel', loading: 'Opening…', expires: 'This link expires', noLink: 'This link is not complete. Open the latest link in the Telegram group.',
    invoiceTitle: 'Invoice', invoiceNumber: 'Invoice number', photo: 'Take a photo of the invoice', photoReady: 'Photo ready (sent when you save)', remove: 'Remove', link: 'Or paste a link to the invoice (https://…)',
    sentPhoto: 'Invoice photo sent', sentLink: 'Link sent', badPhoto: 'The photo could not be read. Take it again.',
  },
} as const;

function money(minor: number | null, currency: string | null): string {
  if (minor === null) return '—';
  return currency === 'KHR' ? `${Math.round(minor).toLocaleString()}៛` : `$${(minor / 100).toFixed(2)}`;
}

function toMinor(text: string, currency: string | null): number | null {
  const value = Number(text.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(value) || value < 0) return null;
  return currency === 'KHR' ? Math.round(value) : Math.round(value * 100);
}

async function readError(res: Response, fallback: string): Promise<string> {
  try { return (await res.json()).error || fallback; } catch { return fallback; }
}

function draftsFrom(order: Order): Record<number, Draft> {
  return Object.fromEntries(order.lines.map((l) => [l.id, {
    ok: l.vendor_answer !== 'unavailable',
    qty: l.vendor_quantity ?? l.quantity ?? 1,
    price: l.vendor_price_minor ?? l.price_minor,
  }]));
}

export default function VendorOrderPage() {
  const [token, setToken] = useState<string | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [invoice, setInvoice] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [invoicePhoto, setInvoicePhoto] = useState<string | null>(null);
  const [invoiceUrl, setInvoiceUrl] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('t');
    queueMicrotask(() => setToken(t));
    if (!t) { queueMicrotask(() => setError(WORDS.km.noLink)); return; }
    fetch(`/api/vendor-order?t=${encodeURIComponent(t)}`, { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res, 'This link is not valid')); return res.json(); })
      .then((data: { order: Order }) => {
        setOrder(data.order);
        setDrafts(draftsFrom(data.order));
        setInvoice(data.order.invoice_number ?? '');
        setNote(data.order.note ?? '');
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  const w = WORDS[order?.language ?? 'km'];
  const total = useMemo(() => {
    if (!order) return { usd: 0, khr: 0 };
    return order.lines.reduce((sum, l) => {
      const d = drafts[l.id];
      if (!d?.ok || d.price === null) return sum;
      const amount = d.price * d.qty;
      return l.currency === 'KHR' ? { ...sum, khr: sum.khr + amount } : { ...sum, usd: sum.usd + amount };
    }, { usd: 0, khr: 0 });
  }, [order, drafts]);

  const setDraft = (id: number, change: Partial<Draft>) => setDrafts((cur) => ({ ...cur, [id]: { ...cur[id], ...change } }));

  const save = async (ready: boolean) => {
    if (!order || !token) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/vendor-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          t: token, ready, invoice_number: invoice, note,
          ...(invoicePhoto ? { invoice_photo: invoicePhoto } : {}), ...(invoiceUrl.trim() ? { invoice_url: invoiceUrl.trim() } : {}),
          lines: order.lines.map((l) => ({ id: l.id, ok: drafts[l.id].ok, quantity: drafts[l.id].qty, price_minor: drafts[l.id].price })),
        }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Could not save'));
      const data = (await res.json()) as { order: Order };
      setOrder(data.order);
      setDrafts(draftsFrom(data.order));
      setInvoicePhoto(null);
      setInvoiceUrl('');
      setFlash(ready ? w.readyDone : w.saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (!order) {
    return (
      <main className="mx-auto min-h-screen max-w-md bg-white p-5 text-neutral-900">
        <h1 className="text-xl font-bold">BackStreet</h1>
        {error ? <p className="mt-4 rounded-xl bg-red-50 p-4 text-base font-semibold text-red-700">{error}</p> : <p className="mt-4 text-neutral-500">{WORDS.km.loading}</p>}
      </main>
    );
  }

  return (
    <main className="mx-auto min-h-screen max-w-md bg-white px-3 pb-10 pt-4 text-neutral-900">
      <p className="text-sm text-neutral-500">{order.restaurant} · {w.orderFor}</p>
      <h1 className="text-xl font-bold">{order.vendor_name}</h1>
      <div className="mb-3 flex justify-between text-sm text-neutral-500">
        <span>{order.number} · {order.date}</span>
        {order.terms_days !== null && <span>{w.terms(order.terms_days)}</span>}
      </div>

      <div className="grid grid-cols-[32px_minmax(0,1fr)_104px_72px] items-center gap-2 border-b border-neutral-200 px-1 pb-1 text-xs text-neutral-500">
        <span>✓</span><span>{w.item}</span><span className="text-center">{w.qty}</span><span className="text-end">{w.price}</span>
      </div>
      {order.lines.map((l) => {
        const d = drafts[l.id];
        const qtyChanged = d.ok && d.qty !== l.quantity;
        const priceChanged = d.ok && d.price !== null && d.price !== l.price_minor;
        const primary = order.language === 'km' && l.name_km ? l.name_km : l.name;
        const secondary = primary === l.name ? l.name_km : l.name;
        return (
          <div key={l.id} className={`grid grid-cols-[32px_minmax(0,1fr)_104px_72px] items-center gap-2 border-b border-neutral-100 px-1 py-2.5 ${d.ok ? '' : 'opacity-50'}`}>
            <button type="button" aria-label={d.ok ? 'Untick' : 'Tick'} onClick={() => setDraft(l.id, { ok: !d.ok })}
              className={`flex h-7 w-7 items-center justify-center rounded-md text-base font-bold ${d.ok ? 'bg-emerald-600 text-white' : 'border border-neutral-400 text-transparent'}`}>✓</button>
            <div className="flex min-w-0 items-center gap-1.5">
              {l.photo_url && <img src={l.photo_url} alt="" loading="lazy" className="h-9 w-9 shrink-0 rounded-md border border-neutral-200 bg-white object-contain" />}
              <div className="min-w-0">
              <div className="line-clamp-3 break-words text-[15px] font-medium leading-snug">{primary}</div>
              <div className="line-clamp-2 break-words text-xs text-neutral-500">{d.ok ? [secondary, l.unit].filter(Boolean).join(' · ') : w.notAvailable}</div>
              </div>
            </div>
            <div className="flex flex-col items-center">
              <div className="flex w-full items-center overflow-hidden rounded-lg border border-neutral-300">
                <button type="button" aria-label="−" disabled={!d.ok || d.qty <= 1} onClick={() => setDraft(l.id, { qty: Math.max(1, d.qty - 1) })} className="h-9 w-9 bg-neutral-100 text-lg font-bold disabled:opacity-40">−</button>
                <span className="flex-1 text-center text-base font-semibold tabular-nums">{d.qty}</span>
                <button type="button" aria-label="+" disabled={!d.ok} onClick={() => setDraft(l.id, { qty: d.qty + 1 })} className="h-9 w-9 bg-neutral-100 text-lg font-bold disabled:opacity-40">+</button>
              </div>
              {qtyChanged && <span className="text-[11px] text-neutral-400 line-through">{l.quantity}</span>}
            </div>
            <button type="button" disabled={!d.ok} title={w.tapPrice} onClick={() => setEditing({ id: l.id, text: d.price === null ? '' : l.currency === 'KHR' ? String(d.price) : (d.price / 100).toFixed(2) })}
              className="text-end">
              <span className={`border-b border-dashed border-neutral-400 text-[15px] tabular-nums ${priceChanged ? 'font-semibold text-amber-700' : ''}`}>{money(d.price, l.currency)}</span>
              {priceChanged && <span className="block text-[11px] text-neutral-400 line-through">{money(l.price_minor, l.currency)}</span>}
            </button>
          </div>
        );
      })}

      <div className="flex justify-between px-1 py-3 text-lg font-bold">
        <span>{w.total}</span>
        <span>{[total.usd ? money(total.usd, 'USD') : null, total.khr ? money(total.khr, 'KHR') : null].filter(Boolean).join(' + ') || '—'}</span>
      </div>

      <div className="mb-3 space-y-2 rounded-xl border border-neutral-200 p-3">
        <p className="font-semibold">{w.invoiceTitle}</p>
        <label className="block text-sm text-neutral-600">{w.invoiceNumber}
          <input value={invoice} onChange={(e) => setInvoice(e.target.value)} maxLength={60} className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-base" />
        </label>
        {(order.invoices ?? []).map((i, k) => (
          <p key={k} className="text-sm font-semibold text-emerald-700">✓ {i.kind === 'photo' ? w.sentPhoto : `${w.sentLink}: ${i.host ?? ''}`}</p>
        ))}
        <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) shrinkPhoto(f).then(setInvoicePhoto).catch(() => setError(w.badPhoto)); e.target.value = ''; }} />
        {invoicePhoto ? (
          <div className="flex items-center gap-3">
            <img src={invoicePhoto} alt="" className="h-16 w-16 rounded-lg border object-cover" />
            <span className="flex-1 text-sm font-semibold">{w.photoReady}</span>
            <button type="button" onClick={() => setInvoicePhoto(null)} className="text-sm underline">{w.remove}</button>
          </div>
        ) : (
          <button type="button" onClick={() => fileRef.current?.click()} className="h-12 w-full rounded-xl border border-neutral-300 text-base font-semibold">📷 {w.photo}</button>
        )}
        <input value={invoiceUrl} onChange={(e) => setInvoiceUrl(e.target.value)} maxLength={500} inputMode="url" placeholder={w.link}
          className="w-full rounded-lg border border-neutral-300 px-3 py-2 text-base" />
      </div>

      <label className="block text-sm text-neutral-600">{w.note}
        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-base" />
      </label>

      {error && <p className="mt-3 rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
      {flash && !error && <p className="mt-3 rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-800">✓ {flash}</p>}

      <div className="mt-4 grid grid-cols-[1fr_2fr] gap-2">
        <button type="button" disabled={saving} onClick={() => void save(false)} className="h-12 rounded-xl border border-neutral-300 text-base font-semibold disabled:opacity-50">{w.save}</button>
        <button type="button" disabled={saving} onClick={() => void save(true)} className="h-12 rounded-xl bg-neutral-900 text-base font-bold text-white disabled:opacity-50">{w.ready}</button>
      </div>
      <p className="mt-3 text-center text-xs text-neutral-400">{w.expires}: {order.expires_at.slice(0, 10)}</p>

      {editing && (
        <div className="fixed inset-0 z-10 flex items-end justify-center bg-black/40 p-4" onClick={() => setEditing(null)}>
          <div className="w-full max-w-md rounded-2xl bg-white p-4" onClick={(e) => e.stopPropagation()}>
            <p className="text-sm text-neutral-600">{w.newPrice}</p>
            <input autoFocus inputMode="decimal" value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-3 text-2xl tabular-nums" />
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setEditing(null)} className="h-11 rounded-xl border border-neutral-300 font-semibold">{w.cancel}</button>
              <button type="button" onClick={() => {
                const line = order.lines.find((x) => x.id === editing.id);
                const minor = toMinor(editing.text, line?.currency ?? 'USD');
                if (minor !== null) setDraft(editing.id, { price: minor });
                setEditing(null);
              }} className="h-11 rounded-xl bg-neutral-900 font-bold text-white">{w.ok}</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
