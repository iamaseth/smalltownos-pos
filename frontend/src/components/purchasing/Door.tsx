'use client';

/**
 * BackStreet deliveries on the kitchen phone: what is coming, and the count at the door.
 * Khmer first, big − / +, one optional invoice photo, one button. Stock and money are for the manager.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Check, Minus, Plus, ShoppingBasket, Truck } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, Label, Phone, bigName, errorText, inputClass, smallName, timeText, totalsText, tr, type Lang } from './common';
import { PhotoThumb } from './ItemPhoto';

export interface ArrivingLine { id: number; name: string; name_km: string | null; photo: string | null; unit: string | null; expected: number; not_available: boolean; counted: number | null }
export interface ArrivingOrder {
  id: number; number: string; vendor_name: string; sent_at: string | null; ready_at: string | null;
  door_checked_at: string | null; door_checked_by_name: string | null; invoices: number; lines: ArrivingLine[];
  invoice_number?: string | null; paid?: { usd_cents: number; khr_riel: number; paid_at: string; by_name: string | null } | null;
  is_market?: boolean;
}

const unitShort = (unit: string | null) => (!unit || unit === 'each' ? '' : unit === 'pack' ? 'pk' : unit);
const amount = (q: number, unit: string | null) => `${Math.round(q * 1000) / 1000}${unitShort(unit) ? ` ${unitShort(unit)}` : ''}`;
const stepOf = (unit: string | null) => (unit === 'g' || unit === 'ml' ? 100 : unit === 'kg' || unit === 'l' ? 0.5 : 1);

/** "Arriving" cards for the kitchen list. Hidden when nothing is on its way. */
export function Arriving({ onOpen, lang, compact }: { onOpen: (o: ArrivingOrder) => void; lang?: Lang; compact?: boolean }) {
  const [orders, setOrders] = useState<ArrivingOrder[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    api.get('/purchasing/door').then(({ data }) => { if (live) setOrders(data.orders); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  if (orders.length === 0) return null;
  // On the AI list: one small button; the deliveries open only when tapped.
  if (compact && !open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="flex w-full items-center justify-between rounded-2xl border border-[#C1C8C2] bg-white px-4 py-3 text-left">
        <span className="flex items-center gap-2 font-semibold"><Truck className="size-5" /> {tr(lang, 'ទទួលទំនិញ', 'Deliveries')}</span>
        <span className="text-sm font-bold">{orders.length} ›</span>
      </button>
    );
  }
  const card = (o: ArrivingOrder) => (
    <button key={o.id} type="button" onClick={() => onOpen(o)}
      className={`flex w-full items-center gap-3 rounded-2xl p-3 text-left active:scale-[0.99] ${o.door_checked_at && !o.is_market ? 'bg-emerald-50' : 'bg-white'}`}>
      {o.is_market ? <ShoppingBasket className="size-7 shrink-0" /> : <Truck className="size-7 shrink-0" />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-lg font-bold">{o.is_market ? tr(lang, 'ផ្សារ', 'Market') : o.vendor_name}</span>
        <span className="block text-xs text-neutral-500">
          #{o.number}{o.invoice_number ? ` · inv ${o.invoice_number}` : ''} · {o.is_market
            ? `${o.lines.filter((l) => (l.counted ?? 0) > 0).length} / ${o.lines.length} ${tr(lang, 'ទិញរួច', 'bought')}`
            : `${o.lines.length} items`}{o.ready_at ? ' · ready' : ''}{o.paid ? ' · paid' : ''}{!o.is_market && o.door_checked_at ? ` · counted ${timeText(o.door_checked_at)}${o.door_checked_by_name ? ` by ${o.door_checked_by_name}` : ''}` : ''}
        </span>
      </span>
      <span className="shrink-0 text-sm font-bold">{o.door_checked_at && !o.is_market ? <Check className="size-6 text-emerald-700" /> : `${o.is_market ? tr(lang, 'ទិញ', 'shop') : tr(lang, 'ពិនិត្យ', 'check')} ›`}</span>
    </button>
  );
  const market = orders.filter((o) => o.is_market);
  const coming = orders.filter((o) => !o.is_market);
  return (
    <div className="space-y-2">
      {market.length > 0 && <Label>{tr(lang, 'ត្រូវទិញនៅផ្សារ', 'market list')}</Label>}
      {market.map(card)}
      {coming.length > 0 && <Label>{tr(lang, 'មកដល់', 'arriving')}</Label>}
      {coming.map(card)}
    </div>
  );
}

/**
 * At the door: tick each item as it is received (− / + only if the amount is different).
 * Anything not ticked counts as not received. Items the supplier marked not available are shown greyed.
 */
export function DoorCheck({ order, onDone, onBack, right, lang }: { order: ArrivingOrder; onDone: () => void; onBack: () => void; right?: React.ReactNode; lang?: Lang }) {
  const [counts, setCounts] = useState<Record<number, number>>(() => Object.fromEntries(order.lines.map((l) => [l.id, l.counted ?? l.expected])));
  const [ticked, setTicked] = useState<Record<number, boolean>>(() => Object.fromEntries(order.lines.map((l) => [l.id, (l.counted ?? 0) > 0])));
  const [photo, setPhoto] = useState<string | null>(null);
  const [goods, setGoods] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [confirmUnticked, setConfirmUnticked] = useState(false);
  const [invoiceNo, setInvoiceNo] = useState(order.invoice_number ?? '');
  const [payNow, setPayNow] = useState(false);
  const [usd, setUsd] = useState('');
  const [khr, setKhr] = useState('');
  const [payPhoto, setPayPhoto] = useState<string | null>(null);
  const [pinStage, setPinStage] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const goodsFile = useRef<HTMLInputElement>(null);
  const payFile = useRef<HTMLInputElement>(null);

  const set = (id: number, q: number) => setCounts((c) => ({ ...c, [id]: Math.max(0, Math.round(q * 1000) / 1000) }));
  const toggle = (l: ArrivingLine) => {
    const on = !ticked[l.id];
    setTicked((t) => ({ ...t, [l.id]: on }));
    if (on && !(counts[l.id] > 0)) set(l.id, l.expected > 0 ? l.expected : stepOf(l.unit));
    setConfirmUnticked(false);
  };
  const pick = useCallback((f: File | undefined, into: 'invoice' | 'goods' | 'pay') => {
    if (!f) return;
    shrinkPhoto(f)
      .then((data) => { if (into === 'invoice') setPhoto(data); else if (into === 'pay') setPayPhoto(data); else setGoods((g) => [...g, data].slice(0, 3)); })
      .catch(() => toast.error(tr(lang, 'មិនអាចអានរូបថតបានទេ', 'The photo could not be read. Take it again.')));
  }, [lang]);
  const waiting = order.lines.filter((l) => !l.not_available && !ticked[l.id]);
  const usdCents = Math.round((Number(usd.replace(/[^0-9.]/g, '')) || 0) * 100);
  const khrRiel = Math.round(Number(khr.replace(/[^0-9]/g, '')) || 0);
  const save = () => {
    if (waiting.length > 0 && !confirmUnticked) { setConfirmUnticked(true); return; }
    if (payNow && !order.paid) {
      if (usdCents === 0 && khrRiel === 0) { toast.error(tr(lang, 'បញ្ចូលចំនួនទឹកប្រាក់', 'Enter how much was paid')); return; }
      if (!payPhoto) { toast.error(tr(lang, 'ថតរូបភស្តុតាងនៃការបង់ប្រាក់', 'Take a photo of the payment proof')); return; }
    }
    setSaving(true);
    api.post(`/purchasing/door/${order.id}`, {
      lines: order.lines.map((l) => ({ id: l.id, quantity: ticked[l.id] ? counts[l.id] ?? 0 : 0 })), photo, goods_photos: goods, invoice_number: invoiceNo,
    })
      .then(() => {
        if (payNow && !order.paid) { setPinStage(true); setPin(''); setPinMsg(null); return; }
        toast.success(tr(lang, 'បានរក្សាទុក', 'Saved. The manager will receive it.'));
        onDone();
      })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };
  const payWith = (value: string) => {
    setSaving(true);
    api.post(`/purchasing/door/${order.id}/pay`, { usd_cents: usdCents, khr_riel: khrRiel, photo: payPhoto, pin: value })
      .then(({ data }) => { toast.success(`${tr(lang, 'បានបង់', 'Paid')} ${totalsText(data.payment.usd_cents, data.payment.khr_riel)} · ${data.payment.by_name ?? ''}`); onDone(); })
      .catch((error) => { setPin(''); setPinMsg(errorText(error, 'Could not pay')); })
      .finally(() => setSaving(false));
  };
  const short = order.lines.filter((l) => ticked[l.id] && (counts[l.id] ?? 0) < l.expected).length;
  const market = !!order.is_market;
  const gotWord = market ? tr(lang, 'ទិញរួច', 'Bought') : tr(lang, 'បានទទួល', 'Received');
  /** Market: save the ticks so far and keep shopping. */
  const saveProgress = () => {
    setSaving(true);
    api.post(`/purchasing/door/${order.id}`, { lines: order.lines.map((l) => ({ id: l.id, quantity: ticked[l.id] ? counts[l.id] ?? 0 : 0 })), invoice_number: invoiceNo })
      .then(() => toast.success(tr(lang, 'បានរក្សាទុក', 'Saved. Keep shopping.')))
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };

  if (pinStage) {
    const press = (d: string) => {
      if (saving) return;
      const next = (pin + d).slice(0, 4);
      setPin(next);
      if (next.length === 4) payWith(next);
    };
    return (
      <Phone title={tr(lang, 'អ្នកគិតលុយ', 'Cashier')} sub={`${tr(lang, 'វាយលេខសម្ងាត់របស់អ្នក', 'type your PIN')} · ${totalsText(usdCents, khrRiel)} → ${order.vendor_name}`} right={right}>
        <Card tone="yellow"><p className="font-semibold">{tr(lang, 'ប្រាក់ចេញពីថតប្រាក់', 'Cash out of the till')}: {totalsText(usdCents, khrRiel)}</p><p className="text-sm">{tr(lang, 'វានឹងចូលក្នុងវេនរបស់អ្នក', 'It goes into your open shift, under your name.')}</p></Card>
        {pinMsg && <Card tone="red"><p className="font-semibold">{pinMsg}</p></Card>}
        <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
        <div className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">{d}</button>)}
          <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">Clear</button>
          <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">0</button>
          <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">⌫</button>
        </div>
        <button type="button" onClick={() => { toast(tr(lang, 'បង់ពេលក្រោយ', 'Not paid: it becomes a bill')); onDone(); }} className="block w-full py-3 text-center text-sm underline">{tr(lang, 'បង់ពេលក្រោយ', 'Pay later instead')}</button>
      </Phone>
    );
  }

  return (
    <Phone title={market ? tr(lang, 'ផ្សារ', 'Market') : order.vendor_name}
      sub={`${market ? tr(lang, 'ធីកអ្វីដែលបានទិញ', 'tick what you bought') : tr(lang, 'ពិនិត្យអ្វីដែលមកដល់', 'tick what you received')} · #${order.number}`} onBack={onBack} right={right}
      footer={market
        ? <div className="grid grid-cols-2 gap-2"><Btn disabled={saving} onClick={saveProgress}>{tr(lang, 'រក្សាទុក', 'Save, still shopping')}</Btn><Btn tone="black" disabled={saving} onClick={save}>{saving ? '…' : tr(lang, 'ទិញរួចហើយ', 'Done shopping')}</Btn></div>
        : <Btn tone="black" className="w-full text-lg" disabled={saving} onClick={save}>{saving ? '…' : tr(lang, 'បានទទួល', 'Received')}</Btn>}>
      <Card className="divide-y p-0">
        {order.lines.map((l) => {
          const on = !!ticked[l.id];
          const q = counts[l.id] ?? 0;
          const step = stepOf(l.unit);
          const small = smallName(lang, l.name, l.name_km);
          return (
            <div key={l.id} className={`flex items-center gap-2 p-3 ${l.not_available && !on ? 'opacity-50' : on && q < l.expected ? 'bg-amber-50' : on ? 'bg-emerald-50' : ''}`}>
              <button type="button" onClick={() => toggle(l)} aria-pressed={on} aria-label={gotWord}
                className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border-2 ${on ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-neutral-400 bg-white text-transparent'}`}>
                <Check className="size-7" />
              </button>
              {l.photo && <PhotoThumb src={l.photo} size={40} />}
              <button type="button" onClick={() => toggle(l)} className="min-w-0 flex-1 text-left">
                <p className="line-clamp-2 break-words text-lg font-semibold leading-snug">{bigName(lang, l.name, l.name_km)}</p>
                <p className="text-xs text-neutral-500">
                  {small ? `${small} · ` : ''}{l.not_available ? tr(lang, 'អស់ស្តុក', 'supplier: not available') : `${market ? tr(lang, 'ត្រូវទិញ', 'to buy') : tr(lang, 'រំពឹង', 'expected')} ${amount(l.expected, l.unit)}`}
                </p>
              </button>
              {on ? (
                <div className="flex items-center gap-1">
                  <button type="button" aria-label="Less" onClick={() => set(l.id, q - step)} className="flex h-10 w-10 items-center justify-center rounded-full border bg-white"><Minus className="size-5" /></button>
                  <span className="min-w-[3rem] text-center text-base font-bold">{amount(q, l.unit)}</span>
                  <button type="button" aria-label="More" onClick={() => set(l.id, q + step)} className="flex h-10 w-10 items-center justify-center rounded-full border bg-white"><Plus className="size-5" /></button>
                </div>
              ) : <span className="text-sm text-neutral-400">{amount(l.expected, l.unit)}</span>}
            </div>
          );
        })}
      </Card>
      {short > 0 && <p className="px-1 text-sm font-semibold text-amber-800">{tr(lang, `ខ្វះ ${short}`, `${short} item${short === 1 ? '' : 's'} short`)}</p>}
      {confirmUnticked && (
        <Card tone="yellow" className="space-y-1">
          <p className="font-semibold text-amber-900">{tr(lang, 'មិនទាន់ធីក', 'Not ticked')}: {waiting.map((l) => bigName(lang, l.name, l.name_km)).join(', ')}</p>
          <p className="text-sm">{market ? tr(lang, 'ចុចម្តងទៀត បើរកមិនឃើញ', 'Tap Done shopping again if you could not get them.') : tr(lang, 'ចុច បានទទួល ម្តងទៀត បើមិនបានមកដល់', 'Tap Received again if they did not come.')}</p>
        </Card>
      )}
      <label className="block space-y-1"><span className="px-1 text-sm font-semibold">{market ? tr(lang, 'លេខបង្កាន់ដៃ', 'Receipt number') : tr(lang, 'លេខវិក្កយបត្រ', 'Invoice number')} <span className="font-normal text-neutral-500">({tr(lang, 'បើមាន', 'if there is one')})</span></span>
        <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} maxLength={60} className={inputClass} />
      </label>
      <Label>{tr(lang, 'ការបង់ប្រាក់', 'payment')}</Label>
      {order.paid ? (
        <Card tone="green"><p className="font-semibold">{tr(lang, 'បានបង់ពីថតប្រាក់', 'Paid from the till')}: {totalsText(order.paid.usd_cents, order.paid.khr_riel)}</p><p className="text-sm">{order.paid.by_name} · {timeText(order.paid.paid_at)}</p></Card>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setPayNow(false)} className={`min-h-16 rounded-2xl px-2 text-base font-bold ${!payNow ? 'bg-[#1B4332] text-white' : 'bg-white'}`}>{tr(lang, 'បង់ពេលក្រោយ', market ? 'Not paid yet' : 'Pay later')}<span className="block text-xs font-normal">{tr(lang, 'វិក្កយបត្រត្រូវបង់', market ? 'someone is owed' : 'goes to bills')}</span></button>
            <button type="button" onClick={() => setPayNow(true)} className={`min-h-16 rounded-2xl px-2 text-base font-bold ${payNow ? 'bg-[#1B4332] text-white' : 'bg-white'}`}>{market ? tr(lang, 'សងពីថតប្រាក់', 'Paid back from the till') : tr(lang, 'បង់ឥឡូវពីថតប្រាក់', 'Paid now from the till')}</button>
          </div>
          {payNow && (
            <Card className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <label className="block"><span className="text-sm font-semibold">$ USD</span><input inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="0.00" className={inputClass} /></label>
                <label className="block"><span className="text-sm font-semibold">៛ KHR</span><input inputMode="numeric" value={khr} onChange={(e) => setKhr(e.target.value)} placeholder="0" className={inputClass} /></label>
              </div>
              {payPhoto
                ? <div className="flex items-center gap-3"><img src={payPhoto} alt="" className="h-16 w-16 rounded-lg object-cover" /><span className="flex-1 text-sm font-semibold">{tr(lang, 'ភស្តុតាង', 'Payment proof')} ✓</span><button type="button" className="text-sm underline" onClick={() => setPayPhoto(null)}>Remove</button></div>
                : <Btn className="w-full" onClick={() => payFile.current?.click()}><Camera className="size-5" /> {tr(lang, 'ថតភស្តុតាងបង់ប្រាក់', 'Photo of payment proof')}</Btn>}
              <p className="text-xs text-neutral-500">{tr(lang, 'បន្ទាប់មក អ្នកគិតលុយវាយលេខសម្ងាត់', 'Then the cashier types their PIN: the cash comes out of their shift.')}</p>
            </Card>
          )}
        </>
      )}
      <input ref={payFile} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { pick(e.target.files?.[0], 'pay'); e.target.value = ''; }} />
      <input ref={file} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { pick(e.target.files?.[0], 'invoice'); e.target.value = ''; }} />
      <input ref={goodsFile} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { pick(e.target.files?.[0], 'goods'); e.target.value = ''; }} />
      {goods.length > 0 && (
        <Card tone="green" className="space-y-2">
          <p className="font-semibold">{tr(lang, 'រូបថតទំនិញ', 'Photos of what arrived')} ✓</p>
          <div className="flex gap-2">
            {goods.map((g, k) => (
              <button key={k} type="button" onClick={() => setGoods((all) => all.filter((_, j) => j !== k))} className="relative" aria-label="Remove photo">
                <img src={g} alt="" className="h-16 w-16 rounded-lg object-cover" /><span className="absolute -right-1 -top-1 rounded-full bg-white px-1.5 text-xs font-bold shadow">✕</span>
              </button>
            ))}
          </div>
        </Card>
      )}
      {goods.length < 3 && <Btn className="w-full" onClick={() => goodsFile.current?.click()}><Camera className="size-5" /> {market ? tr(lang, 'ថតរូបទំនិញដែលបានទិញ', 'Photo of what you bought') : tr(lang, 'ថតរូបទំនិញដែលមកដល់', 'Photo of what arrived')}</Btn>}
      {photo
        ? <Card tone="green" className="flex items-center gap-3"><img src={photo} alt="Invoice" className="h-16 w-16 rounded-lg object-cover" /><span className="flex-1 font-semibold">{tr(lang, 'រូបវិក្កយបត្រ', 'Invoice photo')} ✓</span><button type="button" className="text-sm underline" onClick={() => setPhoto(null)}>Remove</button></Card>
        : <Btn className="w-full" onClick={() => file.current?.click()}><Camera className="size-5" /> {market ? tr(lang, 'ថតបង្កាន់ដៃ', 'Photo of the receipt') : tr(lang, 'ថតវិក្កយបត្រ', 'Photo of the invoice')}</Btn>}
      {order.invoices > 0 && !photo && <p className="px-1 text-xs text-neutral-500">The supplier already sent {order.invoices} invoice photo{order.invoices === 1 ? '' : 's'} or link{order.invoices === 1 ? '' : 's'}.</p>}
    </Phone>
  );
}

export interface InvoiceRow { id: number; source: 'vendor' | 'door'; kind?: 'invoice' | 'goods'; has_photo: boolean; url: string | null; host: string | null; created_at: string; by_name: string | null }

/** Manager: the invoice photos (opened on tap) and links (shown with their website, opened only on tap). */
export function InvoiceList({ orderId, invoices, number }: { orderId: number; invoices: InvoiceRow[]; number?: string | null }) {
  const [open, setOpen] = useState<Record<number, string>>({});
  if (invoices.length === 0 && !number) return null;
  const show = (id: number) => {
    api.get(`/purchasing/orders/${orderId}/invoices/${id}`).then(({ data }) => setOpen((o) => ({ ...o, [id]: data.photo })))
      .catch((error) => toast.error(errorText(error, 'Could not open the photo')));
  };
  return (
    <Card className="space-y-2">
      <p className="font-bold">Invoice and photos</p>
      {number && <p className="text-sm">Supplier’s invoice number: <span className="font-bold">{number}</span></p>}
      {invoices.map((i) => (
        <div key={i.id} className="space-y-1">
          <p className="text-xs text-neutral-500">{i.kind === 'goods' ? 'Photo of what arrived' : 'Invoice'} · {i.source === 'vendor' ? 'from the supplier' : `at the door${i.by_name ? ` · ${i.by_name}` : ''}`} · {timeText(i.created_at)}</p>
          {i.has_photo && (open[i.id]
            ? <img src={open[i.id]} alt="Invoice" className="w-full rounded-lg border" />
            : <Btn className="w-full" onClick={() => show(i.id)}><Camera className="size-4" /> {i.kind === 'goods' ? 'Show photo' : 'Show invoice photo'}</Btn>)}
          {i.url && (
            <a href={i.url} target="_blank" rel="noopener noreferrer nofollow" className="block break-all rounded-lg border bg-white p-2 text-sm">
              <span className="font-semibold">Link from {i.host ?? 'the supplier'}</span>
              <span className="block text-xs text-neutral-500">Opens outside the POS. Only open it if you expect it.</span>
            </a>
          )}
        </div>
      ))}
    </Card>
  );
}
