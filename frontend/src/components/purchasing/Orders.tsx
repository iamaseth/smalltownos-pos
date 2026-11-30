'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { MessageSquare, Send, Trash2 } from 'lucide-react';
import api from '@/lib/api';
import {
  BigButton, Choice, Field, ItemSearch, MoneyInput, PaidWith, PhotoButtons, Review, Screen, VendorPicker,
  emptyMoney, errorText, inputClass, lineName, lineUnits, money, moneyMinor, tillNote, totalsText, unitsFor,
  type Me, type MoneyValue, type Order, type Photo, type Picked, type Vendor,
} from './common';

const STATUS_LABEL: Record<Order['status'], string> = {
  draft: 'Draft', ordered: 'Ordered', confirmed: 'Confirmed', received: 'Received', cancelled: 'Cancelled',
};
const STATUS_TONE: Record<Order['status'], string> = {
  draft: 'bg-slate-100 text-slate-800', ordered: 'bg-sky-100 text-sky-900', confirmed: 'bg-violet-100 text-violet-900',
  received: 'bg-emerald-100 text-emerald-900', cancelled: 'bg-rose-100 text-rose-900',
};

export function StatusPill({ status }: { status: Order['status'] }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>;
}

const qtyText = (q: number | null, unit: string | null) => `${q ?? ''}${unit && unit !== 'each' ? ` ${unit}` : ''}`;
const shortDate = (s: string | null) => (s ? new Date(`${s.replace(' ', 'T')}Z`).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

/* ── new or edited order ──────────────────────────────────────────────── */

interface DraftLine { key: number; picked: Picked; quantity: string; unit: string }

export function OrderForm({ me, initial, onSaved, onBack }: { me: Me; initial?: Order | null; onSaved: (order: Order) => void; onBack: () => void }) {
  const [vendor, setVendor] = useState<Vendor | null>(initial?.vendor_id ? { id: initial.vendor_id, name: initial.vendor_name ?? '', phone: null, telegram: null, contact_name: null, address: null, send_via: null } : null);
  const [picking, setPicking] = useState(false);
  const [lines, setLines] = useState<DraftLine[]>(() => (initial?.lines ?? []).filter((l) => l.supply_id).map((l, i) => ({
    key: i + 1,
    picked: { kind: 'item', item: { id: l.supply_id as string, name: l.description, name_km: null, base_unit: l.base_unit ?? 'each', pack_size: l.unit === 'pack' ? 1 : null, pack_label: null, category: null, stock_quantity: 0, unit_cost: null, needs_review: l.needs_review, usual_vendor_id: null, usual_vendor_name: l.usual_vendor_name } },
    quantity: String(l.quantity ?? ''),
    unit: l.unit ?? l.base_unit ?? 'each',
  })));
  const [nextKey, setNextKey] = useState((initial?.lines.length ?? 0) + 1);
  const [note, setNote] = useState(initial?.note ?? '');
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);

  const add = (picked: Picked) => { setLines([...lines, { key: nextKey, picked, quantity: '', unit: lineUnits(picked)[0] }]); setNextKey(nextKey + 1); };
  const update = (key: number, patch: Partial<DraftLine>) => setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const save = async () => {
    setSaving(true);
    try {
      const body = {
        vendor_id: vendor?.id ?? null,
        note: note.trim() || null,
        lines: lines.map((l) => ({
          ...(l.picked.kind === 'item' ? { supply_id: l.picked.item.id } : { new_item: { name: l.picked.name, unit: l.picked.unit } }),
          quantity: Number(l.quantity), unit: l.unit,
        })),
      };
      const res = initial ? await api.put(`/purchasing/orders/${initial.id}`, body) : await api.post('/purchasing/orders', body);
      toast.success(initial ? 'Order saved' : `Order ${res.data.order.number} saved`);
      onSaved(res.data.order);
    } catch (error) {
      toast.error(errorText(error, 'Could not save the order'));
      setReview(false);
    } finally {
      setSaving(false);
    }
  };

  if (review) {
    return (
      <Review
        title={initial ? `Order ${initial.number}` : 'New order'}
        rows={[
          { label: 'Vendor', value: vendor?.name ?? 'Not chosen yet' },
          ...lines.map((l) => ({ label: lineName(l.picked), value: qtyText(Number(l.quantity), l.unit) })),
          ...(note.trim() ? [{ label: 'Note', value: note.trim() }] : []),
        ]}
        onEdit={() => setReview(false)}
        onConfirm={() => void save()}
        confirmLabel="Save order"
        saving={saving}
      />
    );
  }

  return (
    <Screen title={initial ? `Edit ${initial.number}` : 'Order'} onBack={onBack}>
      {picking ? (
        <VendorPicker canAdd={me.can_manage_vendors} onPick={(v) => { setVendor(v); setPicking(false); }} onCancel={() => setPicking(false)} />
      ) : (
        <div className="flex items-center justify-between rounded-xl border p-3">
          <span className="text-base">Vendor: <b>{vendor?.name ?? 'not needed now'}</b></span>
          <button type="button" className="text-sm underline" onClick={() => setPicking(true)}>{vendor ? 'Change' : 'Choose'}</button>
        </div>
      )}

      {lines.map((l) => (
        <div key={l.key} className="space-y-2 rounded-xl border p-3">
          <div className="flex items-center justify-between">
            <span>
              <span className="block text-lg font-semibold">{lineName(l.picked)}</span>
              {l.picked.kind === 'item' && l.picked.item.usual_vendor_name && <span className="block text-xs text-muted-foreground">Usually: {l.picked.item.usual_vendor_name}</span>}
              {l.picked.kind === 'new' && <span className="block text-xs text-amber-700">New item, a manager checks it</span>}
            </span>
            <button type="button" aria-label="Remove" className="p-2" onClick={() => setLines(lines.filter((x) => x.key !== l.key))}><Trash2 className="size-5" /></button>
          </div>
          <div className="flex gap-2">
            <input inputMode="decimal" className={inputClass} placeholder="Amount" value={l.quantity} onChange={(e) => update(l.key, { quantity: e.target.value })} />
            <select className="h-12 rounded-lg border px-2 text-base" value={l.unit} onChange={(e) => update(l.key, { unit: e.target.value })}>
              {lineUnits(l.picked).map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
          </div>
        </div>
      ))}
      <ItemSearch onPick={add} autoFocus={lines.length === 0} />
      <Field label="Note (optional)"><input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} /></Field>

      <div className="fixed inset-x-0 bottom-0 border-t bg-background p-3">
        <div className="mx-auto max-w-xl">
          <BigButton tone="primary" onClick={() => {
            if (lines.length === 0) { toast.error('Add at least one item'); return; }
            const missing = lines.find((l) => !(Number(l.quantity) > 0));
            if (missing) { toast.error(`How much ${lineName(missing.picked)}?`); return; }
            setReview(true);
          }}>Next: Review</BigButton>
        </div>
      </div>
    </Screen>
  );
}

/* ── one order: send, edit, cancel, receive ───────────────────────────── */

function orderText(order: Order): string {
  const lines = order.lines.map((l) => `- ${l.description}: ${qtyText(l.quantity, l.unit)}`);
  return [
    `BackStreet Riverside — order ${order.number}`,
    ...lines,
    ...(order.note ? [`Note: ${order.note}`] : []),
    'Please reply with what you can deliver. Thank you!',
  ].join('\n');
}

export function OrderDetail({ id, me, onBack, onEdit, onReceive }: { id: number; me: Me; onBack: () => void; onEdit: (order: Order) => void; onReceive: (id: number) => void }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [armCancel, setArmCancel] = useState(false);

  const load = useCallback(() => {
    api.get(`/purchasing/orders/${id}`)
      .then(({ data }) => {
        setOrder(data.order);
        if (data.order.vendor_id) {
          api.get('/purchasing/vendors', { params: { q: data.order.vendor_name } })
            .then((res) => setVendor((res.data.vendors as Vendor[]).find((v) => v.id === data.order.vendor_id) ?? null))
            .catch(() => setVendor(null));
        }
      })
      .catch((error) => toast.error(errorText(error, 'Could not load the order')));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  if (!order) return <Screen title="Order" onBack={onBack}><p className="text-muted-foreground">Loading…</p></Screen>;

  const open = ['draft', 'ordered', 'confirmed'].includes(order.status);
  const send = async (via: 'telegram' | 'sms') => {
    const text = orderText(order);
    try { await navigator.clipboard?.writeText(text); } catch { /* copy is a convenience only */ }
    if (via === 'sms') {
      window.location.href = `sms:${vendor?.phone ?? ''}?&body=${encodeURIComponent(text)}`;
    } else if (typeof navigator.share === 'function') {
      try { await navigator.share({ text }); } catch { return; }
    } else {
      window.open(`https://t.me/share/url?url=${encodeURIComponent(text)}`, '_blank', 'noopener');
    }
    try {
      const res = await api.post(`/purchasing/orders/${order.id}/ordered`, { sent_via: via });
      setOrder(res.data.order);
      toast.success('Marked as Ordered');
    } catch (error) {
      toast.error(errorText(error, 'Could not mark as Ordered'));
    }
  };
  const cancel = async () => {
    if (!armCancel) { setArmCancel(true); return; }
    try {
      const res = await api.post(`/purchasing/orders/${order.id}/cancel`);
      setOrder(res.data.order);
      toast.success('Order cancelled');
    } catch (error) {
      toast.error(errorText(error, 'Could not cancel'));
    } finally {
      setArmCancel(false);
    }
  };

  return (
    <Screen title={`${order.kind === 'order' ? 'Order' : order.kind === 'market' ? 'Market' : 'Other'} ${order.number}`} onBack={onBack}>
      <div className="space-y-1 rounded-xl border p-3">
        <div className="flex items-center justify-between"><StatusPill status={order.status} /><span className="text-xs text-muted-foreground">{shortDate(order.created_at)} · {order.created_by_name}</span></div>
        <p className="text-base">Vendor: <b>{order.vendor_name ?? 'not chosen'}</b></p>
        {order.sent_at && <p className="text-sm text-muted-foreground">Sent by {order.sent_via} · {shortDate(order.sent_at)}</p>}
        {order.note && <p className="text-sm">Note: {order.note}</p>}
      </div>
      <div className="rounded-xl border">
        {order.lines.map((l) => (
          <div key={l.id} className="flex justify-between gap-2 border-b p-3 text-base last:border-b-0">
            <span>{l.description}{l.needs_review ? <span className="ml-2 text-xs text-amber-700">new</span> : null}</span>
            <span className="text-right">
              {qtyText(l.quantity, l.unit)}
              {order.status === 'received' && l.received_quantity !== null && l.quantity !== null && (
                <span className={`block text-xs ${Number(l.received_quantity) < Number(l.quantity) ? 'text-rose-700' : 'text-emerald-700'}`}>
                  {Number(l.received_quantity) < Number(l.quantity) ? `short: got ${qtyText(l.received_quantity, l.unit)}` : 'arrived'}
                </span>
              )}
              {l.price_minor !== null && l.price_currency && <span className="block text-xs text-muted-foreground">{money(l.price_minor, l.price_currency)}</span>}
            </span>
          </div>
        ))}
      </div>
      {order.status === 'received' && (
        <p className="text-right text-lg font-semibold">Total {totalsText(order.total_usd_cents, order.total_khr_riel)}{order.paid_with === 'till' ? ' · cash from till' : ''}</p>
      )}

      {open && order.kind === 'order' && me.can_order && (
        <div className="grid grid-cols-2 gap-2">
          <BigButton onClick={() => void send('telegram')}><Send className="size-5" /> Send on Telegram</BigButton>
          <BigButton onClick={() => void send('sms')}><MessageSquare className="size-5" /> Send by SMS</BigButton>
        </div>
      )}
      {open && order.kind === 'order' && me.can_receive && <BigButton tone="green" onClick={() => onReceive(order.id)}>Receive ›</BigButton>}
      {order.status === 'draft' && me.can_order && <BigButton onClick={() => onEdit(order)}>Edit order</BigButton>}
      {open && order.kind === 'order' && me.can_order && (
        <button type="button" onClick={() => void cancel()} className={`w-full py-3 text-base ${armCancel ? 'font-semibold text-rose-700' : 'text-muted-foreground underline'}`}>
          {armCancel ? 'Tap again to cancel this order' : 'Cancel order'}
        </button>
      )}
    </Screen>
  );
}

/* ── receive ──────────────────────────────────────────────────────────── */

interface ReceiveLine { lineId: number; name: string; ordered: number | null; unit: string; units: string[]; ticked: boolean; got: string; price: MoneyValue }
interface ExtraLine { key: number; picked: Picked; got: string; unit: string; price: MoneyValue }

export function ReceiveForm({ id, me, onDone, onBack }: { id: number; me: Me; onDone: () => void; onBack: () => void }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [picking, setPicking] = useState(false);
  const [lines, setLines] = useState<ReceiveLine[]>([]);
  const [extras, setExtras] = useState<ExtraLine[]>([]);
  const [nextKey, setNextKey] = useState(1);
  const [remember, setRemember] = useState(true);
  const [bill, setBill] = useState<MoneyValue>(emptyMoney());
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [paid, setPaid] = useState<'till' | 'other'>('other');
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get(`/purchasing/orders/${id}`).then(({ data }) => {
      const o: Order = data.order;
      setOrder(o);
      if (o.vendor_id) setVendor({ id: o.vendor_id, name: o.vendor_name ?? '', phone: null, telegram: null, contact_name: null, address: null, send_via: null });
      setLines(o.lines.filter((l) => l.supply_id).map((l) => {
        const unit = l.unit ?? l.base_unit ?? 'each';
        const units = unitsFor(l.base_unit ?? 'each', unit === 'pack');
        return { lineId: l.id, name: l.description, ordered: l.quantity, unit, units: units.includes(unit) ? units : [unit, ...units], ticked: true, got: String(l.quantity ?? ''), price: emptyMoney() };
      }));
    }).catch((error) => toast.error(errorText(error, 'Could not load the order')));
  }, [id]);

  const updateLine = (lineId: number, patch: Partial<ReceiveLine>) => setLines(lines.map((l) => (l.lineId === lineId ? { ...l, ...patch } : l)));
  const updateExtra = (key: number, patch: Partial<ExtraLine>) => setExtras(extras.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  if (!order) return <Screen title="Receive" onBack={onBack}><p className="text-muted-foreground">Loading…</p></Screen>;

  const billMinor = moneyMinor(bill);
  const priced = [...lines.filter((l) => l.ticked).map((l) => l.price), ...extras.map((l) => l.price)];
  const lineTotals = priced.reduce((t, p) => {
    const m = moneyMinor(p);
    if (m === null) return t;
    return p.currency === 'USD' ? { ...t, usd: t.usd + m } : { ...t, khr: t.khr + m };
  }, { usd: 0, khr: 0 });
  const totals = billMinor !== null ? { usd: bill.currency === 'USD' ? billMinor : 0, khr: bill.currency === 'KHR' ? billMinor : 0 } : lineTotals;

  const check = (): string | null => {
    const arrived = lines.filter((l) => l.ticked && Number(l.got) > 0).length + extras.filter((l) => Number(l.got) > 0).length;
    if (arrived === 0) return 'Tick at least one item that arrived';
    if (bill.text.trim() && billMinor === null) return 'Check the bill total';
    if (paid === 'till' && totals.usd === 0 && totals.khr === 0) return 'Cash from till needs the bill total';
    return null;
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.post(`/purchasing/orders/${order.id}/receive`, {
        vendor_id: vendor?.id ?? null,
        remember_vendor: remember,
        paid_with: paid,
        photos: photos.map((p) => ({ media_id: p.media_id, kind: p.kind })),
        ...(billMinor === null ? {} : { bill_total_minor: billMinor, bill_currency: bill.currency }),
        lines: [
          ...lines.map((l) => ({
            line_id: l.lineId, received_quantity: l.ticked ? Number(l.got) || 0 : 0, unit: l.unit,
            ...(l.ticked && moneyMinor(l.price) !== null ? { price_minor: moneyMinor(l.price), currency: l.price.currency } : {}),
          })),
          ...extras.map((l) => ({
            ...(l.picked.kind === 'item' ? { supply_id: l.picked.item.id } : { new_item: { name: l.picked.name, unit: l.picked.unit } }),
            received_quantity: Number(l.got), unit: l.unit,
            ...(moneyMinor(l.price) === null ? {} : { price_minor: moneyMinor(l.price), currency: l.price.currency }),
          })),
        ],
      });
      toast.success('Received. Stock updated.');
      onDone();
    } catch (error) {
      toast.error(errorText(error, 'Could not save. Try again.'));
      setReview(false);
    } finally {
      setSaving(false);
    }
  };

  if (review) {
    return (
      <Review
        title={`Receive ${order.number}`}
        rows={[
          { label: 'Vendor', value: vendor?.name ?? 'none' },
          ...lines.map((l) => ({
            label: l.name,
            value: !l.ticked || !(Number(l.got) > 0) ? 'did not come'
              : `${qtyText(Number(l.got), l.unit)}${l.ordered !== null && Number(l.got) < Number(l.ordered) ? ' (short)' : ''}`,
          })),
          ...extras.map((l) => ({ label: `${lineName(l.picked)} (extra)`, value: qtyText(Number(l.got), l.unit) })),
          { label: 'Bill total', value: billMinor === null ? '—' : money(billMinor, bill.currency) },
          { label: 'Paid with', value: paid === 'till' ? 'Cash from till' : 'Other (bank / owner card)' },
          ...(vendor ? [{ label: `Remember ${vendor.name} for these items`, value: remember ? 'Yes' : 'No' }] : []),
        ]}
        totals={totalsText(totals.usd, totals.khr)}
        tillNote={tillNote(paid, totals.usd, totals.khr)}
        onEdit={() => setReview(false)}
        onConfirm={() => void save()}
        confirmLabel="Confirm"
        saving={saving}
      />
    );
  }

  return (
    <Screen title={`Receive ${order.number}`} onBack={onBack}>
      {picking ? (
        <VendorPicker canAdd={me.can_manage_vendors} onPick={(v) => { setVendor(v); setPicking(false); }} onCancel={() => setPicking(false)} />
      ) : (
        <div className="flex items-center justify-between rounded-xl border p-3">
          <span className="text-base">Vendor: <b>{vendor?.name ?? 'choose who delivered'}</b></span>
          <button type="button" className="text-sm underline" onClick={() => setPicking(true)}>{vendor ? 'Change' : 'Choose'}</button>
        </div>
      )}

      <p className="text-sm text-muted-foreground">Tick what arrived. Change the amount if it is short.</p>
      {lines.map((l) => (
        <div key={l.lineId} className={`space-y-2 rounded-xl border p-3 ${l.ticked ? '' : 'opacity-60'}`}>
          <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="size-6" checked={l.ticked} onChange={(e) => updateLine(l.lineId, { ticked: e.target.checked })} />
            <span className="text-lg font-semibold">{l.name}</span>
            <span className="ml-auto text-sm text-muted-foreground">ordered {qtyText(l.ordered, l.unit)}</span>
          </label>
          {l.ticked && (
            <>
              <div className="flex gap-2">
                <input inputMode="decimal" className={inputClass} value={l.got} onChange={(e) => updateLine(l.lineId, { got: e.target.value })} aria-label={`${l.name} arrived`} />
                <select className="h-12 rounded-lg border px-2 text-base" value={l.unit} onChange={(e) => updateLine(l.lineId, { unit: e.target.value })}>
                  {l.units.map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
              <MoneyInput value={l.price} onChange={(price) => updateLine(l.lineId, { price })} />
            </>
          )}
        </div>
      ))}
      {extras.map((l) => (
        <div key={l.key} className="space-y-2 rounded-xl border p-3">
          <div className="flex items-center justify-between">
            <span className="text-lg font-semibold">{lineName(l.picked)} <span className="text-xs font-normal text-muted-foreground">extra</span></span>
            <button type="button" aria-label="Remove" className="p-2" onClick={() => setExtras(extras.filter((x) => x.key !== l.key))}><Trash2 className="size-5" /></button>
          </div>
          <div className="flex gap-2">
            <input inputMode="decimal" className={inputClass} placeholder="Amount" value={l.got} onChange={(e) => updateExtra(l.key, { got: e.target.value })} />
            <select className="h-12 rounded-lg border px-2 text-base" value={l.unit} onChange={(e) => updateExtra(l.key, { unit: e.target.value })}>
              {lineUnits(l.picked).map((u) => <option key={u} value={u}>{u}</option>)}
            </select>
          </div>
          <MoneyInput value={l.price} onChange={(price) => updateExtra(l.key, { price })} />
        </div>
      ))}
      <ItemSearch onPick={(picked) => { setExtras([...extras, { key: nextKey, picked, got: '', unit: lineUnits(picked)[0], price: emptyMoney() }]); setNextKey(nextKey + 1); }} />

      {vendor && (
        <label className="flex min-h-12 items-center gap-3 rounded-xl border p-3">
          <input type="checkbox" className="size-6" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span className="text-base">Remember {vendor.name} for these items</span>
        </label>
      )}
      <Field label="Bill total"><MoneyInput value={bill} onChange={setBill} placeholder="Bill total (if you have it)" /></Field>
      <p className="text-sm text-muted-foreground">No prices per item? The bill total is shared over the items by what they cost now.</p>
      <PhotoButtons photos={photos} onChange={setPhotos} labels={{ items: 'Photo of items', receipt: 'Photo of bill' }} />
      <PaidWith value={paid} onChange={setPaid} till={me.till} />

      <div className="fixed inset-x-0 bottom-0 border-t bg-background p-3">
        <div className="mx-auto max-w-xl">
          <BigButton tone="primary" onClick={() => { const problem = check(); if (problem) toast.error(problem); else setReview(true); }}>Next: Review</BigButton>
        </div>
      </div>
    </Screen>
  );
}

/* ── list ─────────────────────────────────────────────────────────────── */

export interface OrderSummary {
  id: number; number: string; kind: Order['kind']; status: Order['status']; vendor_name: string | null; created_at: string;
  sent_at: string | null; received_at: string | null; total_usd_cents: number; total_khr_riel: number; line_count: number; created_by_name: string | null;
}

type Filter = 'waiting' | 'draft' | 'received' | 'all';
const FILTER_STATUS: Record<Filter, string | undefined> = { waiting: 'ordered,confirmed', draft: 'draft', received: 'received', all: undefined };

export function OrderRow({ o, onOpen, onReceive }: { o: OrderSummary; onOpen: () => void; onReceive?: () => void }) {
  return (
    <div className="flex items-center gap-2 rounded-xl border p-3">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2">
          <span className="text-base font-semibold">{o.number}</span>
          <StatusPill status={o.status} />
          {o.kind !== 'order' && <span className="text-xs text-muted-foreground">{o.kind === 'market' ? 'Market' : 'Other'}</span>}
        </span>
        <span className="block truncate text-sm text-muted-foreground">
          {o.vendor_name ?? 'No vendor'} · {o.line_count} item{o.line_count === 1 ? '' : 's'} · {shortDate(o.sent_at ?? o.received_at ?? o.created_at)}
          {o.status === 'received' ? ` · ${totalsText(o.total_usd_cents, o.total_khr_riel)}` : ''}
        </span>
      </button>
      {onReceive && <button type="button" onClick={onReceive} className="min-h-12 shrink-0 rounded-lg bg-emerald-600 px-4 text-base font-semibold text-white">Receive ›</button>}
    </div>
  );
}

export function OrdersList({ me, initial = 'waiting', onOpen, onReceive, onBack }: { me: Me; initial?: Filter; onOpen: (id: number) => void; onReceive: (id: number) => void; onBack: () => void }) {
  const [filter, setFilter] = useState<Filter>(initial);
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);

  useEffect(() => {
    api.get('/purchasing/orders', { params: { status: FILTER_STATUS[filter] } })
      .then(({ data }) => setOrders(data.orders || []))
      .catch((error) => { toast.error(errorText(error, 'Could not load orders')); setOrders([]); });
  }, [filter]);

  return (
    <Screen title="All orders and drafts" onBack={onBack}>
      <Choice value={filter} onChange={(f) => { setOrders(null); setFilter(f); }} options={[
        { value: 'waiting', label: 'Waiting' }, { value: 'draft', label: 'Drafts' }, { value: 'received', label: 'Done' }, { value: 'all', label: 'All' },
      ]} />
      {orders === null && <p className="text-muted-foreground">Loading…</p>}
      {orders?.length === 0 && <p className="text-muted-foreground">Nothing here.</p>}
      <div className="space-y-2">
        {orders?.map((o) => (
          <OrderRow key={o.id} o={o} onOpen={() => onOpen(o.id)}
            onReceive={me.can_receive && o.kind === 'order' && ['ordered', 'confirmed'].includes(o.status) ? () => onReceive(o.id) : undefined} />
        ))}
      </div>
    </Screen>
  );
}
