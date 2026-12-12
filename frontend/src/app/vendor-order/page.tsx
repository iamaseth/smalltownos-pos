'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { shrinkPhoto } from '@/lib/receipt-photo';

/**
 * The supplier's order page, opened from the link in their Telegram group (in a browser, or inside Telegram
 * as a Mini App), without a login. Kept simple: nothing is ticked; they tick what they will bring, change the
 * amount if needed, a price only if theirs is different, an optional photo of their bill, and one Send.
 */

type Line = {
  id: number; name: string; name_km: string | null; quantity: number | null; unit: string | null;
  price_minor: number | null; currency: string | null; vendor_answer: string | null; vendor_quantity: number | null; vendor_price_minor: number | null;
  photo_url: string | null;
  code?: string | null; packing?: string | null; our_number?: string | null; packs?: number | null;
};
type Order = {
  restaurant: string; vendor_name: string | null; number: string; date: string; language: 'km' | 'en'; terms_days: number | null;
  invoice_number: string | null; note: string | null; ready_at: string | null; expires_at: string; lines: Line[];
  invoices?: Array<{ kind: 'photo' | 'link'; host: string | null }>;
};
type Draft = { ok: boolean; qty: number; price: number | null };

const WORDS = {
  km: {
    order: 'ការបញ្ជាទិញ', price: 'តម្លៃ', per: '/', fix: 'កែ', needPrice: 'ដាក់តម្លៃ', poNumber: 'លេខវិក្កយបត្ររបស់អ្នក', total: 'សរុបត្រូវបង់', confirmTotal: 'សរុបនេះត្រឹមត្រូវ', confirmFirst: 'ធីក «សរុបនេះត្រឹមត្រូវ» ជាមុន', priceFirst: 'ដាក់តម្លៃសម្រាប់មុខទំនិញដែលបានធីក', cash: 'បង់ប្រាក់សុទ្ធពេលដឹក', credit: (d: number, by: string) => `ឥណទាន ${d} ថ្ងៃ · បង់មុន ${by}`, terms: 'ការបង់ប្រាក់',
    photo: 'រូបវិក្កយបត្ររបស់អ្នក (បើមាន)', takePhoto: 'ថតរូប', upload: 'ផ្ទុកឡើង', photoReady: 'រូបថតរួចរាល់', remove: 'លុប', send: (n: number) => `ផ្ញើទៅ BackStreet · ${n} មុខ`,
    sent: 'បានផ្ញើ។ អ្នកនៅតែអាចកែបានរហូតដល់ពេលដឹក។', tickOne: 'ធីកយ៉ាងហោចណាស់មួយ', newPrice: 'តម្លៃថ្មី', ok: 'យល់ព្រម', cancel: 'បោះបង់',
    loading: 'កំពុងបើក…', noLink: 'តំណនេះមិនពេញលេញ។ សូមបើកតំណចុងក្រោយក្នុងក្រុម Telegram។', badPhoto: 'មិនអាចអានរូបថតបានទេ។ សូមថតម្តងទៀត។',
    sentPhoto: 'បានផ្ញើរូបវិក្កយបត្រ', other: 'English',
  },
  en: {
    order: 'Order', price: 'Price', per: '/', fix: 'change', needPrice: 'add price', poNumber: 'Your invoice number', total: 'Total to be paid', confirmTotal: 'This total is correct', confirmFirst: 'Tick “This total is correct” first', priceFirst: 'Add a price for each ticked item', cash: 'Cash on delivery', credit: (d: number, by: string) => `Credit ${d} days · pay by ${by}`, terms: 'Payment',
    photo: 'Photo of your bill (if you have it)', takePhoto: 'Take photo', upload: 'Upload', photoReady: 'Photo ready', remove: 'Remove', send: (n: number) => `Send to BackStreet · ${n} item${n === 1 ? '' : 's'}`,
    sent: 'Sent. You can still change it until you deliver.', tickOne: 'Tick at least one item', newPrice: 'New price', ok: 'OK', cancel: 'Cancel',
    loading: 'Opening…', noLink: 'This link is not complete. Open the latest link in the Telegram group.', badPhoto: 'The photo could not be read. Take it again.',
    sentPhoto: 'Bill photo sent', other: 'ខ្មែរ',
  },
} as const;

function money(minor: number | null, currency: string | null): string {
  if (minor === null) return '—';
  return currency === 'KHR' ? `${Math.round(minor).toLocaleString()}៛` : `$${(minor / 100).toFixed(2)}`;
}

function toMinor(text: string, currency: string | null): number | null {
  const value = Number(text.replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(value) || value < 0 || !text.trim()) return null;
  return currency === 'KHR' ? Math.round(value) : Math.round(value * 100);
}

const stepOf = (unit: string | null) => (unit === 'g' || unit === 'ml' ? 100 : unit === 'kg' || unit === 'l' ? 0.5 : 1);
const unitText = (unit: string | null) => (!unit || unit === 'each' ? '' : unit === 'pack' ? 'pk' : unit);
const qtyText = (q: number, unit: string | null) => `${Math.round(q * 1000) / 1000}${unitText(unit) ? ` ${unitText(unit)}` : ''}`;

async function readError(res: Response, fallback: string): Promise<string> {
  try { return (await res.json()).error || fallback; } catch { return fallback; }
}

/** Nothing is ticked until the supplier says they have it (an answer they already sent is kept). */
function draftsFrom(order: Order): Record<number, Draft> {
  return Object.fromEntries(order.lines.map((l) => [l.id, {
    ok: l.vendor_answer === 'have' || l.vendor_answer === 'changed',
    qty: l.vendor_quantity ?? l.quantity ?? 1,
    price: l.vendor_price_minor ?? l.price_minor,
  }]));
}

/** The order code: ?t=… on the web; inside Telegram (Mini App) it comes as the start parameter. */
function tokenFromPage(): string | null {
  const q = new URLSearchParams(window.location.search);
  const direct = q.get('t') || q.get('tgWebAppStartParam');
  if (direct) return direct;
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const data = hash.get('tgWebAppData');
  if (data) { const start = new URLSearchParams(data).get('start_param'); if (start) return start; }
  return null;
}

export default function VendorOrderPage() {
  const [token, setToken] = useState<string | null>(null);
  const [order, setOrder] = useState<Order | null>(null);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [lang, setLang] = useState<'km' | 'en'>('km');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [invoicePhoto, setInvoicePhoto] = useState<string | null>(null);
  const [invoice, setInvoice] = useState('');
  const [totalOk, setTotalOk] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = tokenFromPage();
    queueMicrotask(() => setToken(t));
    if (!t) { queueMicrotask(() => setError(WORDS.km.noLink)); return; }
    fetch(`/api/vendor-order?t=${encodeURIComponent(t)}`, { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(await readError(res, 'This link is not valid')); return res.json(); })
      .then((data: { order: Order }) => { setOrder(data.order); setDrafts(draftsFrom(data.order)); setLang(data.order.language); setInvoice(data.order.invoice_number ?? ''); })
      .catch((e: Error) => setError(e.message));
  }, []);

  const w = WORDS[lang];
  const ticked = useMemo(() => (order ? order.lines.filter((l) => drafts[l.id]?.ok).length : 0), [order, drafts]);
  const total = useMemo(() => {
    if (!order) return { usd: 0, khr: 0 };
    return order.lines.reduce((sum, l) => {
      const d = drafts[l.id];
      if (!d?.ok || d.price === null) return sum;
      const amount = Math.round(d.price * d.qty);
      return l.currency === 'KHR' ? { ...sum, khr: sum.khr + amount } : { ...sum, usd: sum.usd + amount };
    }, { usd: 0, khr: 0 });
  }, [order, drafts]);
  const totalText = [total.usd ? money(total.usd, 'USD') : null, total.khr ? money(total.khr, 'KHR') : null].filter(Boolean).join(' + ') || '—';
  /** Terms come from the supplier's settings: cash, or credit with the date to pay by. */
  const termsText = (() => {
    if (!order || order.terms_days === null) return null;
    if (order.terms_days === 0) return w.cash;
    const by = new Date(Date.parse(`${order.date}T00:00:00Z`) + order.terms_days * 86400000).toISOString().slice(0, 10);
    return w.credit(order.terms_days, by);
  })();
  const setDraft = (id: number, change: Partial<Draft>) => setDrafts((cur) => ({ ...cur, [id]: { ...cur[id], ...change } }));

  const send = async () => {
    if (!order || !token) return;
    if (ticked === 0) { setError(w.tickOne); return; }
    if (order.lines.some((l) => drafts[l.id].ok && drafts[l.id].price === null)) { setError(w.priceFirst); return; }
    if (!totalOk) { setError(w.confirmFirst); return; }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch('/api/vendor-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          t: token, ready: true, invoice_number: invoice,
          ...(invoicePhoto ? { invoice_photo: invoicePhoto } : {}),
          lines: order.lines.map((l) => ({ id: l.id, ok: drafts[l.id].ok, quantity: drafts[l.id].qty, price_minor: drafts[l.id].price })),
        }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Could not send'));
      const data = (await res.json()) as { order: Order };
      setOrder(data.order);
      setDrafts(draftsFrom(data.order));
      setInvoicePhoto(null);
      setFlash(w.sent);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (!order) {
    return (
      <main className="mx-auto min-h-screen max-w-md bg-[#F9FAF6] p-5 text-[#1A1C1A]">
        <h1 className="text-2xl font-bold">BackStreet</h1>
        {error ? <p className="mt-4 rounded-xl bg-red-50 p-4 text-base font-semibold text-red-700">{error}</p> : <p className="mt-4 text-[#414844]">{WORDS.km.loading}</p>}
      </main>
    );
  }

  return (
    <main className="mx-auto min-h-screen max-w-md bg-[#F9FAF6] pb-28 text-[#1A1C1A]">
      <header className="border-b border-[#C1C8C2] bg-[#E8F1EA] px-4 pb-4 pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-[#414844]">{order.restaurant}</p>
            <h1 className="text-3xl font-bold leading-tight">{w.order} {order.number}</h1>
            <p className="text-base text-[#414844]">{order.vendor_name} · {order.date}</p>
          </div>
          <button type="button" onClick={() => setLang(lang === 'km' ? 'en' : 'km')} className="shrink-0 rounded-full border border-[#C1C8C2] bg-white px-4 py-2 text-sm font-semibold">{w.other}</button>
        </div>
      </header>

      <div className="h-3" />

      <section className="mx-3 overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
        {order.lines.map((l, i) => {
          const d = drafts[l.id];
          const name = lang === 'km' && l.name_km ? l.name_km : l.name;
          const step = stepOf(l.unit);
          const priceChanged = d.ok && d.price !== null && d.price !== l.price_minor;
          return (
            <div key={l.id} className={`px-4 py-3 ${i ? 'border-t border-[#E2E3E0]' : ''}`}>
              <div className="flex items-center gap-3">
                <button type="button" aria-label={d.ok ? 'Untick' : 'Tick'} aria-pressed={d.ok} onClick={() => setDraft(l.id, { ok: !d.ok })}
                  className={`flex size-10 shrink-0 items-center justify-center rounded-lg border-2 text-xl font-bold ${d.ok ? 'border-[#1B4332] bg-[#1B4332] text-white' : 'border-[#C1C8C2] bg-white text-transparent'}`}>✓</button>
                <button type="button" onClick={() => setDraft(l.id, { ok: !d.ok })} className="min-w-0 flex-1 text-left">
                  <span className={`block break-words text-xl font-semibold leading-snug ${d.ok ? '' : 'text-[#414844]'}`}>{name}</span>
                  {(l.code || l.packing) && <span className="block text-sm text-[#414844]">{[name !== l.name ? l.name : null, l.code ? `#${l.code}` : null, l.packs ? `${l.packs} × ${l.packing || 'pack'}` : l.packing, l.our_number ? `BackStreet ${l.our_number}` : null].filter(Boolean).join(' · ')}</span>}
                  {!d.ok && <span className="block text-sm text-[#414844]">{qtyText(l.quantity ?? 0, l.unit)}</span>}
                </button>
                {d.ok && (
                  <div className="flex shrink-0 items-center rounded-full border border-[#C1C8C2] bg-[#F3F4F1] p-0.5">
                    <button type="button" aria-label="−" disabled={d.qty <= step} onClick={() => setDraft(l.id, { qty: Math.round((d.qty - step) * 1000) / 1000 })}
                      className="flex size-10 items-center justify-center rounded-full border border-[#C1C8C2] bg-white text-xl font-bold text-[#1B4332] disabled:opacity-40">−</button>
                    <span className="min-w-[4rem] text-center text-lg font-bold tabular-nums">{qtyText(d.qty, l.unit)}</span>
                    <button type="button" aria-label="+" onClick={() => setDraft(l.id, { qty: Math.round((d.qty + step) * 1000) / 1000 })}
                      className="flex size-10 items-center justify-center rounded-full border border-[#C1C8C2] bg-white text-xl font-bold text-[#1B4332]">+</button>
                  </div>
                )}
              </div>
              {d.ok && (
                <button type="button" onClick={() => setEditing({ id: l.id, text: d.price === null ? '' : l.currency === 'KHR' ? String(d.price) : (d.price / 100).toFixed(2) })}
                  className="ms-[3.25rem] mt-2 flex items-center gap-2 text-left">
                  {d.price === null
                    ? <span className="rounded-full border-2 border-dashed border-orange-400 px-3 py-1 text-base font-semibold text-orange-700">+ {w.needPrice}</span>
                    : <>
                        <span className={`text-base font-semibold ${priceChanged ? 'text-amber-700' : ''}`}>{money(d.price, l.currency)}{unitText(l.unit) ? ` ${w.per} ${unitText(l.unit)}` : ''}</span>
                        <span className="text-base text-[#414844]">= {money(Math.round(d.price * d.qty), l.currency)}</span>
                        <span className="text-sm text-[#414844] underline">{w.fix}</span>
                      </>}
                </button>
              )}
            </div>
          );
        })}
      </section>

      <section className="mx-3 mt-3 overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
        <div className="flex items-center justify-between bg-[#E8F1EA] px-4 py-3">
          <span className="text-lg font-bold">{w.total}</span>
          <span className="text-2xl font-bold tabular-nums">{totalText}</span>
        </div>
        {termsText && <p className="border-t border-[#E2E3E0] px-4 py-2.5 text-base"><span className="text-[#414844]">{w.terms}:</span> <b>{termsText}</b></p>}
        <label className="flex items-center gap-3 border-t border-[#E2E3E0] px-4 py-3">
          <input type="checkbox" checked={totalOk} onChange={(e) => setTotalOk(e.target.checked)} className="size-6 accent-[#1B4332]" />
          <span className="text-base font-semibold">{w.confirmTotal}</span>
        </label>
        <label className="block border-t border-[#E2E3E0] px-4 py-3">
          <span className="text-sm text-[#414844]">{w.poNumber}</span>
          <input value={invoice} onChange={(e) => setInvoice(e.target.value)} maxLength={60} className="mt-1 w-full rounded-xl border border-[#C1C8C2] px-3 py-2.5 text-lg" />
        </label>
      </section>

      <div className="mx-3 mt-3">
        {(order.invoices ?? []).filter((x) => x.kind === 'photo').length > 0 && <p className="mb-2 text-sm font-semibold text-[#1B4332]">✓ {w.sentPhoto}</p>}
        <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) shrinkPhoto(f).then(setInvoicePhoto).catch(() => setError(w.badPhoto)); e.target.value = ''; }} />
        <input ref={uploadRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) shrinkPhoto(f).then(setInvoicePhoto).catch(() => setError(w.badPhoto)); e.target.value = ''; }} />
        {invoicePhoto ? (
          <div className="flex items-center gap-3 rounded-2xl border border-[#C1C8C2] bg-white p-3">
            <img src={invoicePhoto} alt="" className="h-16 w-16 rounded-lg border object-cover" />
            <span className="flex-1 text-base font-semibold">{w.photoReady}</span>
            <button type="button" onClick={() => setInvoicePhoto(null)} className="text-sm underline">{w.remove}</button>
          </div>
        ) : (
          <div className="rounded-2xl border-2 border-dashed border-[#C1C8C2] bg-white p-3">
            <p className="mb-2 text-center text-sm text-[#414844]">{w.photo}</p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => fileRef.current?.click()} className="h-12 rounded-full border border-[#C1C8C2] bg-[#F3F4F1] text-base font-semibold">📷 {w.takePhoto}</button>
              <button type="button" onClick={() => uploadRef.current?.click()} className="h-12 rounded-full border border-[#C1C8C2] bg-[#F3F4F1] text-base font-semibold">⬆ {w.upload}</button>
            </div>
          </div>
        )}
      </div>

      {error && <p className="mx-3 mt-3 rounded-xl bg-red-50 p-3 text-base font-semibold text-red-700">{error}</p>}
      {flash && !error && <p className="mx-3 mt-3 rounded-xl bg-[#D5E7DB] p-3 text-base font-semibold text-[#1B4332]">✓ {flash}</p>}

      <div className="fixed inset-x-0 bottom-0 border-t border-[#C1C8C2] bg-white p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <button type="button" disabled={saving} onClick={() => void send()}
          className="mx-auto block h-14 w-full max-w-md rounded-full bg-[#1B4332] text-lg font-bold text-white disabled:opacity-50">{saving ? '…' : w.send(ticked)}</button>
      </div>

      {editing && (
        <div className="fixed inset-0 z-10 flex items-end justify-center bg-black/40 p-4" onClick={() => setEditing(null)}>
          <div className="w-full max-w-md rounded-2xl bg-white p-4" onClick={(e) => e.stopPropagation()}>
            <p className="text-sm text-[#414844]">{w.newPrice}</p>
            <input autoFocus inputMode="decimal" value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              className="mt-1 w-full rounded-lg border border-[#C1C8C2] px-3 py-3 text-2xl tabular-nums" />
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setEditing(null)} className="h-12 rounded-full border border-[#C1C8C2] font-semibold">{w.cancel}</button>
              <button type="button" onClick={() => {
                const line = order.lines.find((x) => x.id === editing.id);
                const minor = toMinor(editing.text, line?.currency ?? 'USD');
                if (minor !== null) setDraft(editing.id, { price: minor });
                setEditing(null);
              }} className="h-12 rounded-full bg-[#1B4332] font-bold text-white">{w.ok}</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
