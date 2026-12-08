'use client';

/**
 * BackStreet deliveries on the kitchen phone: what is coming, and the count at the door.
 * Khmer first, big − / +, one optional invoice photo, one button. Stock and money are for the manager.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Check, Minus, Plus, Truck } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, Label, Phone, errorText, timeText } from './common';
import { PhotoThumb } from './ItemPhoto';

export interface ArrivingLine { id: number; name: string; name_km: string | null; photo: string | null; unit: string | null; expected: number; not_available: boolean; counted: number | null }
export interface ArrivingOrder {
  id: number; number: string; vendor_name: string; sent_at: string | null; ready_at: string | null;
  door_checked_at: string | null; door_checked_by_name: string | null; invoices: number; lines: ArrivingLine[];
}

const unitShort = (unit: string | null) => (!unit || unit === 'each' ? '' : unit === 'pack' ? 'pk' : unit);
const amount = (q: number, unit: string | null) => `${Math.round(q * 1000) / 1000}${unitShort(unit) ? ` ${unitShort(unit)}` : ''}`;
const stepOf = (unit: string | null) => (unit === 'g' || unit === 'ml' ? 100 : unit === 'kg' || unit === 'l' ? 0.5 : 1);

/** "Arriving" cards for the kitchen list. Hidden when nothing is on its way. */
export function Arriving({ onOpen }: { onOpen: (o: ArrivingOrder) => void }) {
  const [orders, setOrders] = useState<ArrivingOrder[]>([]);
  useEffect(() => {
    let live = true;
    api.get('/purchasing/door').then(({ data }) => { if (live) setOrders(data.orders); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  if (orders.length === 0) return null;
  return (
    <div className="space-y-2">
      <Label>មកដល់ · arriving</Label>
      {orders.map((o) => (
        <button key={o.id} type="button" onClick={() => onOpen(o)}
          className={`flex w-full items-center gap-3 rounded-2xl p-3 text-left active:scale-[0.99] ${o.door_checked_at ? 'bg-emerald-50' : 'bg-white'}`}>
          <Truck className="size-7 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-lg font-bold">{o.vendor_name}</span>
            <span className="block text-xs text-neutral-500">
              {o.lines.length} items{o.ready_at ? ' · ready to deliver' : ''}{o.door_checked_at ? ` · counted ${timeText(o.door_checked_at)}${o.door_checked_by_name ? ` by ${o.door_checked_by_name}` : ''}` : ''}
            </span>
          </span>
          <span className="shrink-0 text-sm font-bold">{o.door_checked_at ? <Check className="size-6 text-emerald-700" /> : 'ពិនិត្យ · check ›'}</span>
        </button>
      ))}
    </div>
  );
}

/** Count what arrived. Starts at what the supplier said they would bring. */
export function DoorCheck({ order, onDone, onBack, right }: { order: ArrivingOrder; onDone: () => void; onBack: () => void; right?: React.ReactNode }) {
  const [counts, setCounts] = useState<Record<number, number>>(() => Object.fromEntries(order.lines.map((l) => [l.id, l.counted ?? l.expected])));
  const [photo, setPhoto] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const set = (id: number, q: number) => setCounts((c) => ({ ...c, [id]: Math.max(0, Math.round(q * 1000) / 1000) }));
  const pick = useCallback((f: File | undefined) => {
    if (!f) return;
    shrinkPhoto(f).then(setPhoto).catch(() => toast.error('The photo could not be read. Take it again.'));
  }, []);
  const save = () => {
    setSaving(true);
    api.post(`/purchasing/door/${order.id}`, { lines: order.lines.map((l) => ({ id: l.id, quantity: counts[l.id] ?? 0 })), photo })
      .then(() => { toast.success('បានរក្សាទុក · Saved. The manager will receive it.'); onDone(); })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };
  const short = order.lines.filter((l) => (counts[l.id] ?? 0) < l.expected).length;

  return (
    <Phone title={order.vendor_name} sub={`មកដល់ · count what arrived · #${order.number}`} onBack={onBack} right={right}
      footer={<Btn tone="black" className="w-full text-lg" disabled={saving} onClick={save}>{saving ? '…' : 'បានទទួល · Arrived'}</Btn>}>
      <Card className="divide-y p-0">
        {order.lines.map((l) => {
          const q = counts[l.id] ?? 0;
          const step = stepOf(l.unit);
          return (
            <div key={l.id} className={`flex items-center gap-2 p-3 ${q < l.expected ? 'bg-amber-50' : ''}`}>
              {l.photo && <PhotoThumb src={l.photo} size={44} />}
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 break-words text-lg font-semibold leading-snug">{l.name_km || l.name}</p>
                <p className="text-xs text-neutral-500">
                  {l.name_km ? `${l.name} · ` : ''}{l.not_available ? 'supplier: not available' : `expected ${amount(l.expected, l.unit)}`}
                </p>
              </div>
              <div className="flex items-center gap-1">
                <button type="button" aria-label="Less" onClick={() => set(l.id, q - step)} className="flex h-11 w-11 items-center justify-center rounded-full border bg-white"><Minus className="size-5" /></button>
                <span className="min-w-[3.25rem] text-center text-base font-bold">{amount(q, l.unit)}</span>
                <button type="button" aria-label="More" onClick={() => set(l.id, q + step)} className="flex h-11 w-11 items-center justify-center rounded-full border bg-white"><Plus className="size-5" /></button>
              </div>
            </div>
          );
        })}
      </Card>
      {short > 0 && <p className="px-1 text-sm font-semibold text-amber-800">{short} item{short === 1 ? '' : 's'} short</p>}
      <input ref={file} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
      {photo
        ? <Card tone="green" className="flex items-center gap-3"><img src={photo} alt="Invoice" className="h-16 w-16 rounded-lg object-cover" /><span className="flex-1 font-semibold">រូបវិក្កយបត្រ · invoice photo ✓</span><button type="button" className="text-sm underline" onClick={() => setPhoto(null)}>Remove</button></Card>
        : <Btn className="w-full" onClick={() => file.current?.click()}><Camera className="size-5" /> ថតវិក្កយបត្រ · photo of the invoice</Btn>}
      {order.invoices > 0 && !photo && <p className="px-1 text-xs text-neutral-500">The supplier already sent {order.invoices} invoice photo{order.invoices === 1 ? '' : 's'} or link{order.invoices === 1 ? '' : 's'}.</p>}
    </Phone>
  );
}

export interface InvoiceRow { id: number; source: 'vendor' | 'door'; has_photo: boolean; url: string | null; host: string | null; created_at: string; by_name: string | null }

/** Manager: the invoice photos (opened on tap) and links (shown with their website, opened only on tap). */
export function InvoiceList({ orderId, invoices }: { orderId: number; invoices: InvoiceRow[] }) {
  const [open, setOpen] = useState<Record<number, string>>({});
  if (invoices.length === 0) return null;
  const show = (id: number) => {
    api.get(`/purchasing/orders/${orderId}/invoices/${id}`).then(({ data }) => setOpen((o) => ({ ...o, [id]: data.photo })))
      .catch((error) => toast.error(errorText(error, 'Could not open the photo')));
  };
  return (
    <Card className="space-y-2">
      <p className="font-bold">Invoice</p>
      {invoices.map((i) => (
        <div key={i.id} className="space-y-1">
          <p className="text-xs text-neutral-500">{i.source === 'vendor' ? 'From the supplier' : `At the door${i.by_name ? ` · ${i.by_name}` : ''}`} · {timeText(i.created_at)}</p>
          {i.has_photo && (open[i.id]
            ? <img src={open[i.id]} alt="Invoice" className="w-full rounded-lg border" />
            : <Btn className="w-full" onClick={() => show(i.id)}><Camera className="size-4" /> Show invoice photo</Btn>)}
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
