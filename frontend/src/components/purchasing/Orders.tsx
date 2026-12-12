'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, ChevronDown, ShoppingBasket, TrendingUp, Truck } from 'lucide-react';
import api from '@/lib/api';
import {
  Btn, Card, ItemSearch, Label, MoneyInput, Pills, Segment, Phone, PhotoBoxes, ReviewScreen, Stepper, VendorPicker, NewVendorScreen,
  emptyMoney, errorText, inputClass, moneyMinor, nowText, timeText, totalsText, unitsFor, whoText,
  type Item, type Me, type MoneyValue, type Order, type Photo, type Vendor,
  photosForSave, tr, T,
} from './common';
import { AskSheet, MicCard, heardName, nextQuestion, useHeard, type Heard } from './Voice';
import { InvoiceList, type InvoiceRow } from './Door';
import { PayBill } from './Pay';

const STATUS: Record<Order['status'], { label: string; cls: string }> = {
  draft: { label: 'Draft', cls: 'bg-neutral-100 text-neutral-700' },
  ordered: { label: 'Ordered', cls: 'bg-sky-100 text-sky-800' },
  confirmed: { label: 'Confirmed', cls: 'bg-violet-100 text-violet-800' },
  received: { label: 'Received', cls: 'bg-emerald-100 text-emerald-800' },
  cancelled: { label: 'Cancelled', cls: 'bg-rose-100 text-rose-800' },
};
export const StatusPill = ({ status }: { status: Order['status'] }) => <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS[status].cls}`}>{STATUS[status].label}</span>;
const qtyText = (q: number | string | null, unit: string | null) => `${q ?? ''}${unit && unit !== 'each' ? ` ${unit}` : ''}`;

/* ── new order (voice or tap) ─────────────────────────────────────────── */

/* ── suggested order from sales ───────────────────────────────────────── */

interface Suggestion {
  supply_id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null;
  usual_vendor_id: string | null; usual_vendor_name: string | null; needs_review: number;
  area: 'kitchen' | 'bar' | 'both'; order_unit: string; per_day: number; suggested: number; estimate: boolean;
}
interface SuggestResult { days: number; cover: number; from: string; to: string; coverage_percent: number | null; items: Suggestion[] }

const COVER = [{ value: '1', label: 'Today' }, { value: '2', label: '2 days' }, { value: '3', label: '3 days' }, { value: '7', label: 'Week' }];

/** One tap fills the order with what the last 7 days of sales used, by recipe. Staff untick or change amounts. */
export function SalesFill({ me, onAdd, onClose }: { me: Me; onAdd: (rows: Array<{ item: Item; quantity: number; unit: string }>) => void; onClose: () => void }) {
  const [area, setArea] = useState<'kitchen' | 'bar'>(me.role === 'bartender' || me.role === 'bar' ? 'bar' : 'kitchen');
  const [cover, setCover] = useState('1');
  const [data, setData] = useState<SuggestResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [off, setOff] = useState<Record<string, boolean>>({});
  const [amount, setAmount] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    api.get('/purchasing/suggestions', { params: { days: 7, cover, area } })
      .then((res) => { if (live) { setData(res.data); setFailed(false); setAmount({}); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [area, cover]);

  const rows = (data?.items ?? []).filter((s) => s.area === area || s.area === 'both');
  const ticked = rows.filter((s) => !off[s.supply_id]);
  const qty = (s: Suggestion) => amount[s.supply_id] ?? String(s.suggested);

  const add = () => {
    onAdd(ticked.filter((s) => Number(qty(s)) > 0).map((s) => ({
      item: {
        id: s.supply_id, name: s.name, name_km: s.name_km, base_unit: s.base_unit, pack_size: s.pack_size, pack_label: null,
        category: null, stock_quantity: 0, unit_cost: null, needs_review: s.needs_review, usual_vendor_id: s.usual_vendor_id, usual_vendor_name: s.usual_vendor_name,
      },
      quantity: Number(qty(s)), unit: s.order_unit,
    })));
  };

  return (
    <Card tone="yellow" className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="flex items-center gap-2 font-semibold text-amber-900"><TrendingUp size={18} /> Fill from sales</p>
        <button type="button" className="text-sm underline" onClick={onClose}>Close</button>
      </div>
      <Segment value={area} onChange={(v) => { setArea(v); setOff({}); }} options={[{ value: 'kitchen', label: 'Kitchen' }, { value: 'bar', label: 'Bar' }]} />
      <div className="space-y-1">
        <span className="text-sm font-semibold">Enough for</span>
        <Pills value={cover} onChange={setCover} options={COVER} />
      </div>
      <p className="text-xs text-amber-900">
        Estimate: average use in the last 7 days{data ? ` (${data.from.slice(5)} to ${data.to.slice(5)})` : ''}, from the menu recipes.
        Recipes are not checked by the kitchen yet. Look in the fridge and change amounts before ordering.
        {data?.coverage_percent !== null && data?.coverage_percent !== undefined ? ` ${data.coverage_percent}% of items sold have a recipe.` : ''}
      </p>
      {failed && <p className="text-sm text-rose-700">Could not load the sales. Try again.</p>}
      {!data && !failed && <p className="text-sm text-neutral-500">Adding up sales…</p>}
      {data && rows.length === 0 && <p className="text-sm text-neutral-500">No sales with recipes in the last 7 days.</p>}
      {rows.length > 0 && (
        <div className="max-h-96 divide-y overflow-y-auto rounded-xl border bg-white">
          {rows.map((s) => {
            const on = !off[s.supply_id];
            return (
              <div key={s.supply_id} className={`flex items-center gap-2 px-3 py-2 ${on ? '' : 'opacity-40'}`}>
                <button type="button" aria-label={on ? 'Leave out' : 'Include'} onClick={() => setOff({ ...off, [s.supply_id]: on })}
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border-2 ${on ? 'border-neutral-900 bg-[#1B4332] text-white' : 'border-neutral-300'}`}>
                  {on && <Check size={16} />}
                </button>
                <div className="min-w-0 flex-1">
                  {s.name_km && <p className="truncate text-base font-semibold leading-tight">{s.name_km}</p>}
                  <p className={`truncate leading-tight ${s.name_km ? 'text-xs text-neutral-500' : 'font-semibold'}`}>{s.name}</p>
                  <p className="text-[11px] text-neutral-400">about {s.per_day} {s.order_unit === 'each' ? '' : s.order_unit} a day</p>
                </div>
                <input inputMode="decimal" className="h-10 w-16 rounded-lg border text-center text-base font-semibold" value={qty(s)}
                  onChange={(e) => setAmount({ ...amount, [s.supply_id]: e.target.value })} />
                <span className="w-7 text-sm text-neutral-500">{s.order_unit === 'each' ? '' : s.order_unit}</span>
              </div>
            );
          })}
        </div>
      )}
      <Btn tone="black" className="w-full" disabled={ticked.length === 0} onClick={add}>Add {ticked.length} item{ticked.length === 1 ? '' : 's'} to the order</Btn>
    </Card>
  );
}

export function OrderForm({ me, initial, onSaved, onBack }: { me: Me; initial?: Order | null; onSaved: (o: Order) => void; onBack: () => void }) {
  const voice = useHeard(true, (initial?.lines ?? []).filter((l) => l.supply_id).map((l, i): Heard => ({
    key: 10_000 + i, said: l.description, state: 'matched',
    parsed: { name: l.description, quantity: l.quantity, unit: l.unit, unitWord: null, priceMinor: null, currency: null },
    item: { id: l.supply_id as string, name: l.description, name_km: null, base_unit: l.base_unit ?? 'each', pack_size: l.unit === 'pack' ? 1 : null, pack_label: null, category: null, stock_quantity: 0, unit_cost: null, needs_review: l.needs_review, usual_vendor_id: l.usual_vendor_id, usual_vendor_name: l.usual_vendor_name },
    choices: [], quantity: String(l.quantity ?? ''), unit: l.unit ?? l.base_unit ?? 'each', price: emptyMoney(),
  })), { ai: Boolean(me.ai) });
  const [note, setNote] = useState(initial?.note ?? '');
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);

  const [asking, setAsking] = useState(false);
  const [fromSales, setFromSales] = useState(false);
  const question = asking ? nextQuestion(voice.heard, false) : null;
  const lines = voice.heard.filter((h) => h.state === 'matched' || h.state === 'new');
  const waiting = voice.heard.filter((h) => h.state === 'which' || h.state === 'looking');

  const check = (): string | null => {
    if (waiting.some((h) => h.state === 'which')) return `Which ${waiting.find((h) => h.state === 'which')?.parsed.name}? Tap one`;
    if (lines.length === 0) return T('និយាយ ឬចុចអ្វីដែលត្រូវការ', 'Say or tap what we need');
    const missing = lines.find((h) => !(Number(h.quantity) > 0));
    return missing ? `How much ${heardName(missing)}?` : null;
  };

  const save = async (andOrder: boolean) => {
    if (nextQuestion(voice.heard, false)) { setAsking(true); return; }
    const problem = check();
    if (problem) { toast.error(problem); return; }
    setSaving(true);
    try {
      const body = {
        note: note.trim() || null,
        lines: lines.map((h) => ({
          ...(h.item ? { supply_id: h.item.id } : { new_item: { name: heardName(h), unit: h.unit === 'pack' ? 'each' : h.unit } }),
          quantity: Number(h.quantity), unit: h.unit,
        })),
      };
      let res = initial ? await api.put(`/purchasing/orders/${initial.id}`, body) : await api.post('/purchasing/orders', body);
      if (andOrder) res = await api.post(`/purchasing/orders/${res.data.order.id}/ordered`, {});
      toast.success(T('បានរក្សាទុក', 'Saved'));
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
      <ReviewScreen sub={T('ការបញ្ជាទិញ', 'Order')} from={whoText(me.name, me.role)} fromSub={nowText()} sectionTitle={`Order · ${lines.length} items`}
        rows={lines.map((h) => ({ label: `${h.state === 'new' ? 'New: ' : ''}${heardName(h)}`, value: qtyText(h.quantity, h.unit) }))}
        extraRows={note.trim() ? [{ label: 'Note', value: note.trim() }] : []}
        usd={0} khr={0} paid={null} photos={[]} confirmLabel={T('រក្សាទុក', 'Save order')}
        onEdit={() => setReview(false)} onConfirm={() => void save(true)} saving={saving} />
    );
  }

  return (
    <Phone title={initial ? `${T('កែ', 'Edit')} ${initial.number}` : T('ការបញ្ជាទិញថ្មី', 'New order')} sub={whoText(me.name, me.role)} onBack={onBack}
      footer={(
        <div className="grid grid-cols-2 gap-2">
          <Btn disabled={saving} onClick={() => void save(false)}>{T('រក្សាទុក', 'Save draft')}</Btn>
          <Btn tone="black" onClick={() => {
            if (nextQuestion(voice.heard, false)) { setAsking(true); return; }
            const p = check(); if (p) toast.error(p); else setReview(true);
          }}>{T('ពិនិត្យ', 'Review')}</Btn>
        </div>
      )}>
      {fromSales
        ? <SalesFill me={me} onClose={() => setFromSales(false)} onAdd={(rows) => { rows.forEach((r) => voice.addItem(r.item, r.quantity, r.unit)); setFromSales(false); toast.success(`Added ${rows.length} items. Check the amounts.`); }} />
        : <Btn className="w-full" onClick={() => setFromSales(true)}><span className="flex items-center justify-center gap-2"><TrendingUp size={18} /> Fill from sales</span></Btn>}
      <MicCard prompt={T('និយាយមុខទំនិញ និងចំនួន', 'Say item and amount')} example="“chicken five kilo … fish three … lemongrass two kilo”" onText={voice.addText} onAdded={() => setAsking(true)} />
      {question && (
        <AskSheet key={`${question.h.key}-${question.ask}`} question={question}
          units={question.h.item ? unitsFor(question.h.item.base_unit, Boolean(question.h.item.pack_size)) : ['each', 'kg', 'g', 'l', 'ml']}
          onAnswer={(change, choose) => (choose ? voice.choose(question.h, choose) : voice.patch(question.h.key, change))} />
      )}
      {voice.heard.length > 0 && (
        <>
          <Label>{T('បានឮ', 'Heard')}</Label>
          <div className="flex flex-wrap gap-2">
            {voice.heard.map((h) => {
              const cls = h.state === 'matched' ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                : h.state === 'which' ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : h.state === 'new' ? 'border-violet-300 bg-violet-50 text-violet-900' : 'border-neutral-200 bg-neutral-100 text-neutral-500';
              const text = h.state === 'matched' ? `${heardName(h)} · ${qtyText(h.quantity, h.unit)}`
                : h.state === 'which' ? `“${h.parsed.name}” · ${qtyText(h.quantity, h.unit)} — which?`
                  : h.state === 'new' ? `New: ${heardName(h)} · ${qtyText(h.quantity, h.unit)}`
                    : h.state === 'looking' ? `“${h.said}”…` : `“${h.said}”`;
              return <button key={h.key} type="button" onClick={() => h.state === 'ignored' && voice.remove(h.key)} className={`rounded-full border px-3 py-1.5 text-sm font-semibold ${cls}`}>{text}</button>;
            })}
          </div>
        </>
      )}
      {waiting.filter((h) => h.state === 'which').slice(0, 1).map((h) => (
        <Card key={h.key} tone="yellow" className="space-y-2">
          <p className="font-semibold text-amber-900">Which {h.parsed.name}?</p>
          <div className="grid max-h-72 grid-cols-3 gap-2 overflow-y-auto">
            {h.choices.map((c) => <Btn key={c.id} className="text-sm leading-tight" onClick={() => voice.choose(h, c)}>{c.name}</Btn>)}
          </div>
          <button type="button" className="text-xs underline" onClick={() => voice.patch(h.key, { state: 'new', choices: [] })}>None of these: add “{heardName(h)}” as new</button>
        </Card>
      ))}

      <Label>Order · {lines.length} item{lines.length === 1 ? '' : 's'}</Label>
      <Card className="divide-y p-0">
        {lines.length === 0 && <p className="p-3 text-sm text-neutral-500">Nothing yet. Say it, or add by name below.</p>}
        {lines.map((h) => <OrderLineRow key={h.key} h={h} onChange={(c) => voice.patch(h.key, c)} onRemove={() => voice.remove(h.key)} onOtherKinds={() => voice.patch(h.key, { state: 'which', choices: h.item ? [h.item, ...h.choices] : h.choices })} />)}
      </Card>
      <ItemSearch placeholder={T('ឬបន្ថែមតាមឈ្មោះ', 'Or add an item by name…')} onPick={(item) => { voice.addItem(item); setAsking(true); }} />
      <p className="px-1 text-xs text-neutral-500">No vendor needed now. Buy the usual way; add the vendor when it arrives.</p>
      <label className="block space-y-1"><span className="text-sm font-semibold">Note</span><input className={inputClass} placeholder="Need before 10 am" value={note} onChange={(e) => setNote(e.target.value)} /></label>
    </Phone>
  );
}

function OrderLineRow({ h, onChange, onRemove, onOtherKinds }: { h: Heard; onChange: (c: Partial<Heard>) => void; onRemove: () => void; onOtherKinds: () => void }) {
  const units = h.item ? unitsFor(h.item.base_unit, Boolean(h.item.pack_size)) : ['each', 'kg', 'g', 'l', 'ml'];
  return (
    <div className="flex items-center gap-2 p-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold">{heardName(h)}</p>
        {h.state === 'new'
          ? <p className="text-xs font-semibold text-violet-700">NEW item · manager tidies later</p>
          : h.item?.usual_vendor_name ? <p className="text-xs text-emerald-700">Usually: {h.item.usual_vendor_name}</p> : <p className="text-xs text-neutral-500">No vendor yet</p>}
        {h.state === 'matched' && h.choices.length > 0 && (
          <button type="button" onClick={onOtherKinds} className="text-xs font-semibold text-blue-700 underline">Other kinds of {h.parsed.name} ({h.choices.length}) ›</button>
        )}
        {units.length > 1 && (
          <div className="mt-1 flex gap-1">
            {units.map((u) => <button key={u} type="button" onClick={() => onChange({ unit: u })} className={`rounded-full px-2 py-0.5 text-xs ${h.unit === u ? 'bg-[#1B4332] text-white' : 'border'}`}>{u}</button>)}
          </div>
        )}
      </div>
      <Stepper value={h.quantity} unit={h.unit} onChange={(quantity) => (Number(quantity) === 0 && quantity !== '' ? onRemove() : onChange({ quantity }))} />
    </div>
  );
}

/* ── the list ─────────────────────────────────────────────────────────── */

export interface OrderSummary {
  id: number; number: string; kind: Order['kind']; status: Order['status']; vendor_name: string | null; usual_vendor_name: string | null;
  created_at: string; sent_at: string | null; received_at: string | null; total_usd_cents: number; total_khr_riel: number;
  line_count: number; items_summary: string | null; created_by_name: string | null; created_by_role: string | null;
  vendor_id?: string | null; payment_status?: string | null; paid_with?: string | null; vendor_invoice_number?: string | null;
  lines?: Array<{ name: string; quantity: number | null; unit: string | null; received?: number | null; price?: number | null; currency?: string | null }>;
}

/**
 * Copies while the tap is still "fresh": iPhones refuse to copy after waiting for the server,
 * so the text is handed over as a promise. Falls back to copying when it arrives.
 */
async function copyWhenReady(text: Promise<string>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      return true;
    }
  } catch { /* try the plain way */ }
  try { await navigator.clipboard.writeText(await text); return true; } catch { return false; }
}

/** What the supplier gets in their Telegram group: the items, then their link (tick, change, add invoice). */

type MsgLine = { name: string; name_km?: string | null; quantity: number | null; unit: string | null; total_minor: number | null; currency: string | null; code?: string | null; packing?: string | null; our_number?: string | null; our_name?: string | null; packs?: number | null };
const msgMoney = (minor: number, currency: string | null) => (currency === 'KHR' ? `${Math.round(minor).toLocaleString()}៛` : `$${(minor / 100).toFixed(2)}`);

/**
 * One item for the supplier. With their product (catalogue code, their name, their pack) it reads like their
 * own invoice, with our number and Khmer name below so both sides can check it:
 *   1. NGP SMOKED BACON, 500G [8936045451076] 1x500G
 *      10 pack · $64.50 · S0031 បេកុន
 * Without it, as before: our Khmer (or English) name, amount and price.
 */
function messageLine(n: number, l: MsgLine): string[] {
  const ourAmount = qtyText(l.quantity, l.unit);
  // In their packs when we know them: "10 × 1x500G (5 kg)".
  const amount = l.code && l.packs ? `${l.packs} × ${l.packing || 'pack'} (${ourAmount})` : ourAmount;
  const price = l.total_minor !== null ? msgMoney(l.total_minor, l.currency) : '';
  if (!l.code) return [`${l.name_km || l.name} ${ourAmount}`.trimEnd() + (price ? ` · ${price}` : '')];
  const ours = [l.our_number, l.name_km || (l.our_name !== l.name ? l.our_name : null)].filter(Boolean).join(' ');
  return [
    `${n}. ${l.name} [${l.code}]${l.packing && !l.packs ? ` ${l.packing}` : ''}`,
    `   ${[amount, price, ours].filter(Boolean).join(' · ')}`,
  ];
}

/**
 * The Telegram message, kept to what the supplier needs: each item with amount and price, the total,
 * and the link last, short and without "https://".
 */
function supplierMessage(number: string, lines: MsgLine[], link: string): string {
  const usd = lines.reduce((t, l) => t + (l.total_minor !== null && l.currency !== 'KHR' ? l.total_minor : 0), 0);
  const khr = lines.reduce((t, l) => t + (l.total_minor !== null && l.currency === 'KHR' ? l.total_minor : 0), 0);
  const total = [usd ? msgMoney(usd, 'USD') : null, khr ? msgMoney(khr, 'KHR') : null].filter(Boolean).join(' + ');
  // In Khmer for the supplier: Khmer item names where we have them.
  return [
    `BackStreet · ការបញ្ជាទិញ ${number}`,
    ...lines.flatMap((l, i) => messageLine(i + 1, l)),
    ...(total ? [`សរុប ${total}`] : []),
    '',
    `សូមធីក ហើយផ្ញើមកវិញ: ${link.replace(/^https?:\/\//, '')}`,
  ].join('\n');
}
function telegramUrl(message: string): string {
  return `https://t.me/share/url?url=${encodeURIComponent(message)}`;
}
/** The supplier's link: inside Telegram (Mini App) when the server has one, else our web page. */
function supplierLink(data: { path: string; telegram_url?: string | null }): string {
  return data.telegram_url || `${window.location.origin}${data.path}`;
}
type LinkReply = { path: string; telegram_url?: string | null; message_lines?: MsgLine[]; order: Order };
function messageFor(data: LinkReply): string {
  const lines = data.message_lines ?? data.order.lines.map((l) => ({ name: l.description, quantity: l.quantity, unit: l.unit, total_minor: null, currency: null }));
  return supplierMessage(data.order.number, lines, supplierLink(data));
}

/**
 * After Send on Ordering: Telegram opens straight away with the order typed in. The window is opened on the
 * tap (phones block it later) and pointed at Telegram once the order and its supplier link are ready.
 */
export async function openTelegram(orderId: number, win: Window | null): Promise<void> {
  const { data } = await api.post(`/purchasing/orders/${orderId}/vendor-link`);
  const url = telegramUrl(messageFor(data as LinkReply));
  if (win) win.location.href = url; else window.location.href = url;
}

type Tab = 'draft' | 'sent' | 'received' | 'history';
const vendorTitle = (o: OrderSummary) =>
  o.kind === 'market' ? T('ផ្សារ', 'Market') : o.kind === 'other' ? (o.items_summary ?? T('ផ្សេង', 'Other')) : o.vendor_name ?? o.usual_vendor_name ?? T('មិនទាន់មានអ្នកផ្គត់ផ្គង់', 'No vendor yet');

/** One order: the vendor big, then its items, then one or two buttons. */
export function OrderCard({ o, me, onReceive, onEdit, onChanged, receiveOnly, noReceive, fold }: { o: OrderSummary; me: Me; onReceive: (id: number) => void; onEdit: (id: number) => void; onChanged: () => void; receiveOnly?: boolean; noReceive?: boolean; fold?: boolean }) {
  const [unfolded, setUnfolded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const sent = o.status === 'ordered' || o.status === 'confirmed';
  const canLink = Boolean(o.vendor_id) && o.kind === 'order' && me.can_order;
  const lang = me.lang;

  /** Draft: mark it sent. Both: copy the items + the supplier's link, to paste in their Telegram group. */
  const copy = (markSent: boolean) => {
    setBusy(true);
    const text = (async () => {
      if (markSent) await api.post(`/purchasing/orders/${o.id}/ordered`, {});
      const { data } = await api.post(`/purchasing/orders/${o.id}/vendor-link`);
      return messageFor(data as LinkReply);
    })();
    void copyWhenReady(text).then(async (ok) => {
      if (ok) { setCopied(true); toast.success(tr(lang, 'បានចម្លង · បិទភ្ជាប់ក្នុង Telegram', 'Copied. Paste it in their Telegram group.')); }
      else { try { setShown(await text); } catch { /* error shown below */ } }
    });
    text.catch((error) => toast.error(errorText(error, 'Did not work. Try again.')))
      .finally(() => { setBusy(false); if (markSent) onChanged(); });
  };
  /** Telegram: open it with the order typed in (the window opens on the tap, so the phone allows it). */
  const telegram = () => {
    const w = window.open('', '_blank');
    setBusy(true);
    (async () => {
      if (o.status === 'draft') await api.post(`/purchasing/orders/${o.id}/ordered`, {});
      const { data } = await api.post(`/purchasing/orders/${o.id}/vendor-link`);
      const url = telegramUrl(messageFor(data as LinkReply));
      if (w) w.location.href = url; else window.location.href = url;
    })().catch((error) => { if (w) w.close(); toast.error(errorText(error, 'Did not work. Try again.')); })
      .finally(() => { setBusy(false); if (o.status === 'draft') onChanged(); });
  };
  /** The supplier cannot deliver: cancel it; its items go back on the next list. */
  const cancel = () => {
    if (!window.confirm(T('បោះបង់ការបញ្ជាទិញនេះ? មុខទំនិញនឹងត្រឡប់ទៅបញ្ជីវិញ', 'Cancel this order? Its items go back on the next list.'))) return;
    setBusy(true);
    api.post(`/purchasing/orders/${o.id}/cancel`)
      .then(({ data }) => { toast.success(data.back_on_list > 0 ? T('បានបោះបង់ មុខទំនិញត្រឡប់ទៅបញ្ជី', 'Cancelled. Items back on the next list.') : T('បានបោះបង់', 'Cancelled')); onChanged(); })
      .catch((error) => toast.error(errorText(error, 'Did not work. Try again.'))).finally(() => setBusy(false));
  };
  const markSent = () => {
    setBusy(true);
    api.post(`/purchasing/orders/${o.id}/ordered`, {}).then(onChanged)
      .catch((error) => toast.error(errorText(error, 'Did not work. Try again.'))).finally(() => setBusy(false));
  };

  const when = o.status === 'received' ? o.received_at : sent ? o.sent_at ?? o.created_at : o.created_at;
  const lines = o.lines ?? [];
  // Ordering → Sent today: green heading (tap to see the items), Telegram on the right.
  if (fold) {
    return (
      <section className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
        <div className={`flex items-center gap-2 bg-[#E8F1EA] py-2.5 pe-3 ps-4 ${unfolded ? 'border-b border-[#C1C8C2]' : ''}`}>
          <button type="button" onClick={() => setUnfolded(!unfolded)} aria-expanded={unfolded} className="min-w-0 flex-1 text-left">
            <span className="flex items-center gap-2 text-base font-bold text-[#1A1C1A]">
              <span className="truncate">{vendorTitle(o)}</span>
              <span className="shrink-0 rounded-full bg-[#D5E7DB] px-2.5 py-0.5 text-sm font-semibold text-[#1B4332]">{o.line_count ?? lines.length}</span>
              <ChevronDown className={`size-5 shrink-0 text-[#1B4332] transition-transform ${unfolded ? 'rotate-180' : ''}`} />
            </span>
            <span className="block text-xs text-[#414844]">#{o.number}{when ? ` · ${timeText(when)}` : ''}{copied ? ` · ${tr(lang, 'បានចម្លង', 'copied')}` : ''}</span>
          </button>
          {canLink
            ? <button type="button" disabled={busy} onClick={telegram} className="min-h-10 shrink-0 rounded-full bg-[#229ED9] px-4 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-50">Telegram</button>
            : <span className="shrink-0 text-xs text-[#414844]">{tr(lang, 'នៅក្នុង ទទួល', 'in Receive')}</span>}
        </div>
        {unfolded && (
          <div>
            <ul className="divide-y divide-[#E2E3E0]">
              {lines.map((l, i) => (
                <li key={i} className="flex items-center justify-between gap-3 px-4 py-2.5 text-base"><span className="min-w-0">{l.name}</span><span className="shrink-0 font-bold">{qtyText(l.quantity, l.unit)}</span></li>
              ))}
            </ul>
            <div className="flex items-center justify-between gap-2 border-t border-[#E2E3E0] px-4 py-2.5">
              {canLink ? <button type="button" disabled={busy} onClick={() => copy(o.status === 'draft')} className="text-sm font-semibold text-[#1B4332] underline">{copied ? tr(lang, 'បានចម្លង ✓', 'Copied ✓') : tr(lang, 'ចម្លង', 'Copy')}</button> : <span />}
              {o.kind === 'order' && me.can_order && !o.paid_with && (
                <button type="button" disabled={busy} onClick={cancel} className="text-sm text-rose-700 underline">{T('អ្នកផ្គត់ផ្គង់មិនអាចដឹកបាន · បោះបង់', 'Supplier can’t deliver · Cancel')}</button>
              )}
            </div>
          </div>
        )}
        {shown && <textarea readOnly value={shown} rows={6} onFocus={(e) => e.currentTarget.select()} className="block w-full border-t border-[#E2E3E0] p-3 text-sm" />}
      </section>
    );
  }
  return (
    <Card className="space-y-3">
      <div>
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 text-xl font-bold leading-tight">{vendorTitle(o)}</p>
          {o.status === 'confirmed' && <span className="shrink-0 rounded-full bg-violet-100 px-2 py-0.5 text-xs font-semibold text-violet-800">{tr(lang, 'បានបញ្ជាក់', 'Supplier OK')}</span>}
          {o.status === 'cancelled' && <span className="shrink-0 rounded-full bg-rose-100 px-2 py-0.5 text-xs font-semibold text-rose-800">{tr(lang, 'បោះបង់', 'Cancelled')}</span>}
        </div>
        <p className="text-xs text-neutral-500">#{o.number}{when ? ` · ${timeText(when)}` : ''}{o.created_by_name ? ` · ${o.created_by_name}` : ''}</p>
      </div>

      {lines.length > 0 && (
        <ul className="divide-y rounded-xl border">
          {lines.map((l, i) => (
            <li key={i} className="flex items-center justify-between gap-3 px-3 py-2 text-base">
              <span className="min-w-0">{l.name}</span>
              <span className="shrink-0 font-bold">{qtyText(l.quantity, l.unit)}</span>
            </li>
          ))}
        </ul>
      )}

      {o.status === 'received' && (
        <p className="flex justify-between text-base font-semibold">
          <span>{totalsText(o.total_usd_cents, o.total_khr_riel)}</span>
          <span className={o.payment_status === 'unpaid' ? 'text-amber-700' : 'text-emerald-700'}>{o.payment_status === 'unpaid' ? tr(lang, 'មិនទាន់បង់', 'Not paid') : tr(lang, 'បានបង់', 'Paid')}</span>
        </p>
      )}

      {o.status === 'draft' && me.can_order && (
        <div className={`grid gap-2 ${canLink ? 'grid-cols-3' : 'grid-cols-2'}`}>
          <Btn disabled={busy} onClick={() => onEdit(o.id)}>{tr(lang, 'កែ', 'Edit')}</Btn>
          {canLink
            ? <Btn tone="black" disabled={busy} onClick={() => copy(true)}>{tr(lang, 'ផ្ញើ · ចម្លង', 'Send · Copy')}</Btn>
            : <Btn tone="black" disabled={busy} onClick={markSent}>{tr(lang, 'ផ្ញើ', 'Send')}</Btn>}
          {canLink && <Btn tone="blue" disabled={busy} onClick={telegram}>Telegram</Btn>}
        </div>
      )}
      {sent && (canLink && !receiveOnly || (me.can_receive && !noReceive)) && (
        <div className={`grid gap-2 ${(canLink && !receiveOnly ? 2 : 0) + (me.can_receive && !noReceive ? 1 : 0) > 1 ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {canLink && !receiveOnly && <Btn disabled={busy} onClick={() => copy(false)}>{copied ? tr(lang, 'បានចម្លង ✓', 'Copied ✓') : tr(lang, 'ចម្លង', 'Copy')}</Btn>}
          {canLink && !receiveOnly && <Btn tone="blue" disabled={busy} onClick={telegram}>Telegram</Btn>}
          {me.can_receive && !noReceive && <Btn tone="green" disabled={busy} onClick={() => onReceive(o.id)}>{tr(lang, 'ទទួល', 'Receive')}</Btn>}
        </div>
      )}
      {sent && o.kind === 'market' && noReceive && <p className="text-sm text-[#414844]">{tr(lang, 'នៅក្នុង ទទួល ជាបញ្ជីទិញ', 'In Receive, as the shopping list')}</p>}
      {(sent || o.status === 'draft') && o.kind === 'order' && me.can_order && !o.paid_with && (
        <button type="button" disabled={busy} onClick={cancel} className="block w-full text-center text-sm text-rose-700 underline">{T('អ្នកផ្គត់ផ្គង់មិនអាចដឹកបាន · បោះបង់', 'Supplier can’t deliver · Cancel')}</button>
      )}
      {shown && (
        <textarea readOnly value={shown} rows={6} onFocus={(e) => e.currentTarget.select()} className="w-full rounded-xl border p-2 text-sm" />
      )}
    </Card>
  );
}

const DAY_MS = 86_400_000;
const ageDays = (at: string | null) => (at ? (Date.now() - new Date(`${at.replace(' ', 'T')}${at.endsWith('Z') ? '' : 'Z'}`).getTime()) / DAY_MS : Infinity);

export function OrdersScreen({ me, onNew, onReceive, onEdit, onBack }: { me: Me; onNew: () => void; onReceive: (id: number) => void; onEdit: (id: number) => void; onBack: () => void }) {
  const [tab, setTab] = useState<Tab>('sent');
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const load = useCallback(() => {
    api.get('/purchasing/orders', { params: { limit: 200 } })
      .then(({ data }) => setOrders(data.orders || []))
      .catch((error) => { toast.error(errorText(error, 'Could not load orders')); setOrders([]); });
  }, []);
  useEffect(() => { load(); }, [load]);

  const lang = me.lang;
  const list = orders ?? [];
  // Received this week; anything older (or cancelled) is History.
  const groups: Record<Tab, OrderSummary[]> = {
    draft: list.filter((o) => o.status === 'draft'),
    sent: list.filter((o) => o.status === 'ordered' || o.status === 'confirmed'),
    received: list.filter((o) => o.status === 'received' && ageDays(o.received_at) <= 7),
    history: list.filter((o) => o.status === 'cancelled' || (o.status === 'received' && ageDays(o.received_at) > 7)),
  };
  const tabs: Array<{ value: Tab; label: string; count?: number }> = [
    { value: 'draft', label: tr(lang, 'មិនទាន់ផ្ញើ', 'Not sent'), count: groups.draft.length },
    { value: 'sent', label: tr(lang, 'បានផ្ញើ', 'Sent'), count: groups.sent.length },
    { value: 'received', label: tr(lang, 'បានទទួល', 'Received') },
    { value: 'history', label: tr(lang, 'ប្រវត្តិ', 'History') },
  ];
  return (
    <Phone title={tr(lang, 'ការបញ្ជាទិញ', 'Orders')} onBack={onBack} right={me.can_order ? <Btn tone="black" className="min-h-10 text-sm" onClick={onNew}>+ {tr(lang, 'ថ្មី', 'New')}</Btn> : undefined}>
      <div className="grid grid-cols-4 gap-1 rounded-full border border-[#C1C8C2] bg-[#EEEEEB] p-1">
        {tabs.map((t) => (
          <button key={t.value} type="button" onClick={() => setTab(t.value)}
            className={`min-h-11 rounded-full px-1 text-sm font-semibold ${tab === t.value ? 'bg-[#1B4332] text-white' : 'text-[#414844]'}`}>
            {t.label}{t.count ? <span className={`ms-1 rounded-full px-1.5 text-xs ${tab === t.value ? 'bg-white text-[#1B4332]' : 'bg-[#1B4332] text-white'}`}>{t.count}</span> : null}
          </button>
        ))}
      </div>
      {orders === null && <p className="text-neutral-500">…</p>}
      {orders !== null && groups[tab].length === 0 && <p className="p-2 text-center text-neutral-500">{tr(lang, 'គ្មាន', 'Nothing here')}</p>}
      {groups[tab].map((o) => <OrderCard key={o.id} o={o} me={me} onReceive={onReceive} onEdit={onEdit} onChanged={load} />)}
    </Phone>
  );
}

/** One list of orders, loaded by status (Receive: waiting deliveries; History: finished). */
function useOrders(status: string) {
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const load = useCallback(() => {
    api.get('/purchasing/orders', { params: { status, limit: 200 } })
      .then(({ data }) => setOrders(data.orders || []))
      .catch((error) => { toast.error(errorText(error, 'Could not load orders')); setOrders([]); });
  }, [status]);
  useEffect(() => { load(); }, [load]);
  return { orders, load };
}

/** Receive: every delivery that is on its way. Tap Receive when it arrives. */
export function WaitingScreen({ me, onReceive, onBack }: { me: Me; onReceive: (id: number) => void; onBack: () => void }) {
  const { orders } = useOrders('ordered,confirmed');
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const lang = me.lang;
  const toggle = (id: number) => setOpen((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <Phone title={tr(lang, 'ទទួល', 'Receive')} onBack={onBack}>
      {orders === null && <p className="text-neutral-500">…</p>}
      {orders !== null && orders.length === 0 && <p className="p-2 text-center text-[#414844]">{tr(lang, 'គ្មាន', 'Nothing on its way')}</p>}
      {orders?.some((o) => o.status === 'confirmed') && (
        <p className="flex items-center gap-1.5 px-1 text-xs text-sky-800"><Truck className="size-4" /> {tr(lang, 'ពណ៌ខៀវ = អ្នកផ្គត់ផ្គង់រួចរាល់ដឹក', 'Blue = the supplier ticked it and is ready to deliver')}</p>
      )}
      {orders?.map((o) => {
        const shown = open.has(o.id);
        const lines = o.lines ?? [];
        const market = !o.vendor_id;
        // The supplier opened their link, ticked what they will bring and sent it: ready to ship (blue).
        const ready = o.status === 'confirmed';
        return (
          <section key={o.id} className={`overflow-hidden rounded-2xl border bg-white ${ready ? 'border-sky-400' : 'border-[#C1C8C2]'}`}>
            <div className={`flex items-center gap-2 py-2.5 pe-3 ps-4 ${ready ? 'bg-sky-100' : 'bg-[#E8F1EA]'} ${shown ? `border-b ${ready ? 'border-sky-300' : 'border-[#C1C8C2]'}` : ''}`}>
              <button type="button" onClick={() => toggle(o.id)} aria-expanded={shown} className="min-w-0 flex-1 text-left">
                <span className="flex items-center gap-2 text-base font-bold text-[#1A1C1A]">
                  {market && <ShoppingBasket className="size-5 shrink-0" />}
                  {ready && <Truck className="size-5 shrink-0 text-sky-700" />}
                  <span className="truncate">{vendorTitle(o)}</span>
                  <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-sm font-semibold ${ready ? 'bg-sky-200 text-sky-900' : 'bg-[#D5E7DB] text-[#1B4332]'}`}>{o.line_count ?? lines.length}</span>
                  <ChevronDown className={`size-5 shrink-0 text-[#1B4332] transition-transform ${shown ? 'rotate-180' : ''}`} />
                </span>
                <span className="block text-xs text-[#414844]">{tr(lang, 'ផ្ញើ', 'sent')} {timeText(o.sent_at ?? o.created_at)} · #{o.number}{o.vendor_invoice_number ? ` · inv ${o.vendor_invoice_number}` : ''}</span>
              </button>
              {me.can_receive && (
                <button type="button" onClick={() => onReceive(o.id)}
                  className="min-h-10 shrink-0 rounded-full bg-[#1B4332] px-4 text-sm font-semibold text-white active:scale-[0.98]">{tr(lang, 'ទទួល', 'Receive')}</button>
              )}
            </div>
            {shown && (
              <ul className="divide-y divide-[#E2E3E0]">
                {lines.map((l, i) => (
                  <li key={i} className="flex items-center justify-between gap-3 px-4 py-2.5 text-base">
                    <span className="min-w-0">{l.name}</span><span className="shrink-0 font-bold">{qtyText(l.quantity, l.unit)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </Phone>
  );
}

/** History: everything finished (received deliveries, market tickets) and cancelled orders. */
/** History: one card per order, by date. Green heading with paid / not paid on the right; tap for the items. */
export function HistoryScreen({ me, onBack }: { me: Me; onBack: () => void }) {
  const { orders, load } = useOrders('received,cancelled');
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const [paying, setPaying] = useState<OrderSummary | null>(null);
  const lang = me.lang;
  const toggle = (id: number) => setOpen((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const dayOf = (o: OrderSummary) => {
    const at = o.received_at ?? o.created_at;
    return new Date(at.replace(' ', 'T') + (at.includes('Z') ? '' : 'Z'));
  };
  const dayLabel = (d: Date) => {
    const today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return tr(lang, 'ថ្ងៃនេះ', 'Today');
    if (d.toDateString() === y.toDateString()) return tr(lang, 'ម្សិលមិញ', 'Yesterday');
    return d.toLocaleDateString(lang === 'en' ? 'en-GB' : 'km-KH', { weekday: 'short', day: 'numeric', month: 'short' });
  };
  const days: Array<{ label: string; list: OrderSummary[] }> = [];
  for (const o of orders ?? []) {
    const label = dayLabel(dayOf(o));
    const last = days[days.length - 1];
    if (last && last.label === label) last.list.push(o); else days.push({ label, list: [o] });
  }
  const money = (minor: number, cur?: string | null) => (cur === 'KHR' ? `${Math.round(minor).toLocaleString()}៛` : `$${(minor / 100).toFixed(2)}`);
  if (paying) {
    return <PayBill me={me} orderId={paying.id} vendorId={paying.vendor_id ?? null} vendorName={vendorTitle(paying)} usd={paying.total_usd_cents} khr={paying.total_khr_riel}
      onPaid={() => { setPaying(null); load(); }} onBack={() => setPaying(null)} />;
  }
  return (
    <Phone title={tr(lang, 'ប្រវត្តិ', 'History')} onBack={onBack}>
      {orders === null && <p className="text-neutral-500">…</p>}
      {orders !== null && orders.length === 0 && <p className="p-2 text-center text-[#414844]">{tr(lang, 'គ្មាន', 'Nothing yet')}</p>}
      {days.map((d) => (
        <div key={d.label} className="space-y-2">
          <p className="px-1 pt-1 text-sm font-semibold text-[#414844]">{d.label}</p>
          {d.list.map((o) => {
            const shown = open.has(o.id);
            const lines = o.lines ?? [];
            const cancelled = o.status === 'cancelled';
            const unpaid = o.payment_status === 'unpaid';
            const total = totalsText(o.total_usd_cents, o.total_khr_riel);
            return (
              <section key={o.id} className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
                <button type="button" onClick={() => toggle(o.id)} aria-expanded={shown}
                  className={`flex w-full items-center gap-2 bg-[#E8F1EA] px-4 py-2.5 text-left ${shown ? 'border-b border-[#C1C8C2]' : ''}`}>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-base font-bold text-[#1A1C1A]">
                      <span className="truncate">{vendorTitle(o)}</span>
                      <ChevronDown className={`size-5 shrink-0 text-[#1B4332] transition-transform ${shown ? 'rotate-180' : ''}`} />
                    </span>
                    <span className="block text-xs text-[#414844]">#{o.number} · {timeText(o.received_at ?? o.created_at)}{total !== '—' ? ` · ${total}` : ''}</span>
                  </span>
                  {!(unpaid && !cancelled && me.can_receive) && (
                    <span className={`shrink-0 rounded-full px-3 py-1 text-sm font-semibold ${cancelled ? 'bg-neutral-200 text-neutral-700' : unpaid ? 'bg-amber-100 text-amber-800' : 'bg-[#1B4332] text-white'}`}>
                      {cancelled ? tr(lang, 'បោះបង់', 'Cancelled') : unpaid ? tr(lang, 'មិនទាន់បង់', 'Not paid') : tr(lang, 'បានបង់', 'Paid')}
                    </span>
                  )}
                </button>
                {unpaid && !cancelled && me.can_receive && (
                  <div className="flex items-center justify-between gap-2 border-b border-[#E2E3E0] bg-amber-50 px-4 py-2">
                    <span className="text-sm font-semibold text-amber-800">{tr(lang, 'មិនទាន់បង់', 'Not paid')}</span>
                    <button type="button" onClick={() => setPaying(o)} className="min-h-10 rounded-full bg-[#1B4332] px-5 text-sm font-semibold text-white">{tr(lang, 'បង់', 'Pay')}</button>
                  </div>
                )}
                {shown && (
                  <ul className="divide-y divide-[#E2E3E0]">
                    {lines.map((l, i) => {
                      const q = l.received ?? l.quantity;
                      return (
                        <li key={i} className="flex items-center justify-between gap-3 px-4 py-2.5 text-base">
                          <span className="min-w-0">{l.name}{q !== null && q !== undefined ? <span className="ms-2 text-[#414844]">{qtyText(q, l.unit)}</span> : null}</span>
                          <span className="shrink-0 font-semibold">{l.price !== null && l.price !== undefined ? money(l.price, l.currency) : ''}</span>
                        </li>
                      );
                    })}
                    {total !== '—' && <li className="flex justify-between px-4 py-2.5 text-base font-bold"><span>{tr(lang, 'សរុប', 'Total')}</span><span>{total}</span></li>}
                    {o.paid_with && <li className="px-4 py-2 text-sm text-[#414844]">{o.paid_with === 'till' ? tr(lang, 'បង់ពីថតប្រាក់', 'Paid from the till') : tr(lang, 'ម្ចាស់ / ធនាគារ', 'Owner / bank')}</li>}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      ))}
    </Phone>
  );
}

/* ── receive ──────────────────────────────────────────────────────────── */

interface RLine { lineId: number; name: string; ordered: number; unit: string; got: string; delivered: boolean; changed: boolean; price: MoneyValue }
type Pay = 'till' | 'qr' | 'later';

/**
 * Receive one delivery: the supplier on top (tap to change if someone else brought it), tick what came,
 * the amount, and the price for each line (required). Pay: from the till (cashier PIN), owner / bank,
 * or later (it becomes a bill). One Save, no review page.
 */
export function ReceiveForm({ id, me, onDone, onBack }: { id: number; me: Me; onDone: () => void; onBack: () => void }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [picking, setPicking] = useState(false);
  const [newVendor, setNewVendor] = useState<string | null>(null);
  const [lines, setLines] = useState<RLine[]>([]);
  const [extras, setExtras] = useState<Array<{ key: number; id: string; name: string; unit: string; got: string; price: MoneyValue }>>([]);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [pay, setPay] = useState<Pay>('later');
  const [pinStage, setPinStage] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState<string | null>(null);
  const [payNow, setPayNow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [door, setDoor] = useState<{ checked_at: string; by_name: string | null } | null>(null);
  const [doorPaid, setDoorPaid] = useState<{ usd_cents: number; khr_riel: number; paid_at: string; by_name: string | null } | null>(null);

  useEffect(() => {
    api.get(`/purchasing/orders/${id}`).then(({ data }) => {
      const o: Order = data.order;
      setOrder(o);
      setInvoices(data.invoices ?? []);
      setDoor(data.door ?? null);
      setDoorPaid(data.door_payment ?? null);
      if (o.vendor_id) setVendor({ id: o.vendor_id, name: o.vendor_name ?? '', phone: null, telegram: null, contact_name: null, address: null, send_via: null });
      // Nothing is ticked until the person receiving checks it (the door count ticks what it counted).
      setLines(o.lines.filter((l) => l.supply_id).map((l) => {
        const counted = data.door && l.door_quantity !== null && l.door_quantity !== undefined ? Number(l.door_quantity) : null;
        return {
          lineId: l.id, name: l.description, ordered: Number(l.quantity ?? 0), unit: l.unit ?? l.base_unit ?? 'each',
          got: String(counted ?? l.quantity ?? ''), delivered: counted !== null && counted > 0, changed: counted !== null && counted !== Number(l.quantity ?? 0), price: emptyMoney(),
        };
      }));
    }).catch((error) => toast.error(errorText(error, 'Could not load the order')));
  }, [id]);

  if (newVendor !== null && order) {
    return <NewVendorScreen initialName={newVendor} fromDelivery={order.lines.filter((l) => l.supply_id).map((l) => ({ id: l.supply_id as string, name: l.description }))}
      onBack={() => setNewVendor(null)} onSaved={(v) => { setVendor(v); setNewVendor(null); setPicking(false); }} />;
  }
  if (!order) return <Phone title={T('ទទួល', 'Receive')} onBack={onBack}><p className="text-neutral-500">…</p></Phone>;

  const upd = (lineId: number, c: Partial<RLine>) => setLines(lines.map((l) => (l.lineId === lineId ? { ...l, ...c } : l)));
  const arrived = lines.filter((l) => l.delivered && Number(l.got) > 0);
  const extrasIn = extras.filter((e) => Number(e.got) > 0);
  const priced = [...arrived.map((l) => l.price), ...extrasIn.map((e) => e.price)];
  const total = priced.reduce((t, p) => { const m = moneyMinor(p); if (m === null) return t; return p.currency === 'USD' ? { ...t, usd: t.usd + m } : { ...t, khr: t.khr + m }; }, { usd: 0, khr: 0 });
  const market = !order.vendor_id && !vendor;

  const check = (): string | null => {
    if (arrived.length === 0 && extrasIn.length === 0) return T('ធីកយ៉ាងហោចណាស់មួយ', 'Tick at least one item that arrived');
    if (priced.some((p) => moneyMinor(p) === null)) return T('វាយតម្លៃសម្រាប់មុខនីមួយៗ', 'Type the price for each item that came');
    if (pay === 'till' && !doorPaid && photos.length === 0) return T('ថតរូបវិក្កយបត្រជាមុន', 'Take a photo of the bill first (cash from the till)');
    return null;
  };

  const receive = async () => {
    const photoBody = await photosForSave(photos, setPhotos);
    const res = await api.post(`/purchasing/orders/${order.id}/receive`, {
      vendor_id: vendor?.id ?? null, remember_vendor: false, photos: photoBody,
      // Paid from the till: already taken with the cashier's PIN, so the order keeps that payment.
      // QR and Pay later: received as a bill owed; QR is paid on the next screen, with the screenshot.
      lines: [
        ...lines.map((l) => {
          const got = l.delivered ? Number(l.got) || 0 : 0;
          const m = got > 0 ? moneyMinor(l.price) : null;
          return { line_id: l.lineId, received_quantity: got, unit: l.unit, ...(m === null ? {} : { price_minor: m, currency: l.price.currency }) };
        }),
        ...extrasIn.map((e) => ({ supply_id: e.id, received_quantity: Number(e.got), unit: e.unit, price_minor: moneyMinor(e.price), currency: e.price.currency })),
      ],
    });
    toast.success(T('បានទទួល ស្តុកបានធ្វើបច្ចុប្បន្នភាព', 'Received. Stock updated.'));
    if (res.data.back_on_list > 0) toast(T(`ខ្វះ ${res.data.back_on_list} មុខ ត្រឡប់ទៅបញ្ជីវិញ`, `${res.data.back_on_list} short item${res.data.back_on_list === 1 ? '' : 's'} back on the next list`));
    if (pay === 'qr' && !doorPaid) setPayNow(true); else onDone();
  };

  const save = () => {
    const p = check(); if (p) { toast.error(p); return; }
    if (pay === 'till' && !doorPaid) { setPin(''); setPinMsg(null); setPinStage(true); return; }
    setSaving(true);
    receive().catch((error) => toast.error(errorText(error, 'Could not save. Try again.'))).finally(() => setSaving(false));
  };

  /** Cash from the till: the cashier types their PIN; the money goes out under their name, then stock comes in. */
  const payWith = (value: string) => {
    setSaving(true);
    const photo = photos.find((x) => x.kind === 'receipt')?.preview ?? photos[0]?.preview;
    api.post(`/purchasing/door/${order.id}/pay`, { usd_cents: total.usd, khr_riel: total.khr, photo, pin: value })
      .then(({ data }) => { setDoorPaid(data.payment ?? data); setPinStage(false); return receive(); })
      .catch((error) => { setPin(''); setPinMsg(errorText(error, 'Could not pay')); })
      .finally(() => setSaving(false));
  };

  if (payNow) {
    return <PayBill me={me} orderId={order.id} vendorId={vendor?.id ?? order.vendor_id} vendorName={vendor?.name ?? order.vendor_name ?? T('ផ្សារ', 'Market')}
      usd={total.usd} khr={total.khr} onPaid={onDone} onBack={() => { toast(T('មិនទាន់បង់ · នៅក្នុង ប្រវត្តិ', 'Not paid yet · it waits in History')); onDone(); }} />;
  }

  if (pinStage) {
    const press = (d: string) => {
      if (saving) return;
      const next = (pin + d).slice(0, 4);
      setPin(next);
      if (next.length === 4) payWith(next);
    };
    return (
      <Phone title={T('អ្នកគិតលុយ', 'Cashier')} sub={`${T('វាយលេខសម្ងាត់', 'type your PIN')} · ${totalsText(total.usd, total.khr)} → ${vendor?.name ?? order.vendor_name ?? ''}`} onBack={() => setPinStage(false)}>
        <Card tone="yellow"><p className="font-semibold">{T('ប្រាក់ចេញពីថតប្រាក់', 'Cash out of the till')}: {totalsText(total.usd, total.khr)}</p><p className="text-sm">{T('វានឹងចូលក្នុងវេនរបស់អ្នក', 'It goes into the open shift, under the cashier’s name.')}</p></Card>
        {pinMsg && <Card tone="red"><p className="font-semibold">{pinMsg}</p></Card>}
        <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
        <div className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">{d}</button>)}
          <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">Clear</button>
          <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">0</button>
          <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">⌫</button>
        </div>
      </Phone>
    );
  }

  const payOptions: Array<{ value: Pay; label: string; off?: boolean }> = [
    { value: 'till', label: T('ពីថតប្រាក់', 'From the till'), off: !me.till.allowed },
    { value: 'qr', label: T('QR / ធនាគារ', 'QR / bank') },
    { value: 'later', label: T('បង់ពេលក្រោយ', 'Pay later') },
  ];
  const n = arrived.length + extrasIn.length;
  return (
    <Phone title={T('ទទួល', 'Receive')} sub={`#${order.number} · ${T('ផ្ញើ', 'sent')} ${timeText(order.sent_at ?? order.created_at)}`} onBack={onBack}
      footer={<Btn tone="green" className="w-full text-lg" disabled={saving} onClick={save}><Check className="size-5" /> {saving ? '…' : `${T('រក្សាទុក', 'Save')} · ${n} ${T('មុខចូលស្តុក', n === 1 ? 'item into stock' : 'items into stock')}`}</Btn>}>
      {picking ? (
        <VendorPicker canAdd={me.can_manage_vendors} onPick={(v) => { setVendor(v); setPicking(false); }} onNew={(name) => setNewVendor(name)} onCancel={() => setPicking(false)} />
      ) : (
        <section className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
          <button type="button" onClick={() => setPicking(true)} className="flex w-full items-center justify-between gap-2 border-b border-[#C1C8C2] bg-[#E8F1EA] px-4 py-3 text-left">
            <span className="min-w-0">
              <span className="block truncate text-lg font-bold text-[#1A1C1A]">{vendor?.name ?? (market ? T('ផ្សារ', 'Market') : T('មិនទាន់ជ្រើស', 'Choose who delivered'))}</span>
              <span className="block text-xs text-[#414844]">{vendor && order.vendor_id && vendor.id !== order.vendor_id ? `${T('ប្តូរពី', 'changed from')} ${order.vendor_name}` : T('ចុចឈ្មោះ បើអ្នកផ្សេងដឹកមក', 'tap the name if someone else delivered')}</span>
            </span>
            <span className="shrink-0 rounded-full bg-[#D5E7DB] px-2.5 py-0.5 text-sm font-semibold text-[#1B4332]">#{order.number}</span>
          </button>
          {door && <p className="border-b border-[#E2E3E0] px-4 py-2 text-sm font-semibold text-[#1B4332]">{T('រាប់នៅមាត់ទ្វារ', 'Counted at the door')}: {door.by_name ?? ''} {timeText(door.checked_at)}</p>}
          <div className="divide-y divide-[#E2E3E0]">
            {lines.map((l) => {
              const got = Number(l.got) || 0;
              const short = l.delivered && got < l.ordered ? Math.round((l.ordered - got) * 1000) / 1000 : 0;
              const tick = () => upd(l.lineId, l.delivered ? { delivered: false, changed: false } : { delivered: true, got: l.got || String(l.ordered) });
              return (
                <div key={l.lineId} className="space-y-2 px-4 py-3">
                  <div className="flex items-center gap-3">
                    <button type="button" aria-label={l.delivered ? 'Untick' : 'Tick: it arrived'} aria-pressed={l.delivered} onClick={tick}
                      className={`flex size-9 shrink-0 items-center justify-center rounded-lg border-2 ${l.delivered ? 'border-[#1B4332] bg-[#1B4332] text-white' : 'border-[#C1C8C2] bg-white'}`}>
                      {l.delivered && <Check className="size-5" />}
                    </button>
                    <button type="button" onClick={tick} className="min-w-0 flex-1 text-left">
                      <span className={`block text-[17px] font-semibold leading-snug ${l.delivered ? 'text-[#1A1C1A]' : 'text-[#414844]'}`}>{l.name}</span>
                      <span className={`block text-xs ${short > 0 ? 'font-semibold text-orange-700' : 'text-[#414844]'}`}>
                        {T('បានបញ្ជា', 'ordered')} {qtyText(l.ordered, l.unit)}{short > 0 ? ` · ${T('ខ្វះ', 'short')} ${qtyText(short, l.unit)}` : ''}
                      </span>
                    </button>
                    {l.delivered && (l.changed
                      ? <Stepper value={l.got} unit={l.unit} onChange={(v) => upd(l.lineId, { got: v })} />
                      : <button type="button" onClick={() => upd(l.lineId, { changed: true })} className="shrink-0 rounded-full border border-[#C1C8C2] bg-[#F3F4F1] px-3 py-1.5 text-base font-bold">{qtyText(l.got, l.unit)}</button>)}
                  </div>
                  {l.delivered && got > 0 && (
                    <div className="ps-12"><MoneyInput value={l.price} onChange={(v) => upd(l.lineId, { price: v })} placeholder={`${T('តម្លៃសរុប', 'Price for')} ${qtyText(got, l.unit)}`} /></div>
                  )}
                </div>
              );
            })}
            {extras.map((e) => (
              <div key={e.key} className="space-y-2 px-4 py-3">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1"><p className="text-[17px] font-semibold">{e.name}</p><p className="text-xs text-[#414844]">{T('បន្ថែម មិនមានក្នុងការបញ្ជា', 'extra, not on the order')}</p></div>
                  <Stepper value={e.got} unit={e.unit} onChange={(v) => setExtras(extras.map((x) => (x.key === e.key ? { ...x, got: v } : x)))} />
                </div>
                {Number(e.got) > 0 && <MoneyInput value={e.price} onChange={(v) => setExtras(extras.map((x) => (x.key === e.key ? { ...x, price: v } : x)))} placeholder={`${T('តម្លៃសរុប', 'Price for')} ${qtyText(e.got, e.unit)}`} />}
              </div>
            ))}
            <div className="px-4 py-3">
              <ItemSearch placeholder={T('មានអ្វីផ្សេងទៀត? បន្ថែម', 'Something else came? Add it…')} onPick={(item) => setExtras([...extras, { key: Date.now(), id: item.id, name: item.name, unit: unitsFor(item.base_unit, false)[0], got: '1', price: emptyMoney() }])} />
            </div>
            <p className="flex justify-between px-4 py-3 text-base font-bold"><span>{T('សរុប', 'Total')}</span><span>{totalsText(total.usd, total.khr)}</span></p>
          </div>
        </section>
      )}

      <InvoiceList orderId={order.id} invoices={invoices} number={order.vendor_invoice_number} />
      <Label>{T('វិក្កយបត្រ', 'The bill')}</Label>
      <PhotoBoxes photos={photos} onChange={setPhotos} slots={[{ kind: 'receipt', label: T('ថតរូប', 'Take photo') }, { kind: 'receipt', label: T('ផ្ទុកឡើង', 'Upload'), icon: 'upload', camera: false }]} />
      <Label>{T('បង់', 'Pay')}</Label>
      {doorPaid ? (
        <Card tone="green"><p className="font-semibold">{T('បានបង់ពីថតប្រាក់', 'Paid from the till')}: {totalsText(doorPaid.usd_cents, doorPaid.khr_riel)}</p><p className="text-sm">{doorPaid.by_name ? `${T('អ្នកគិតលុយ', 'Cashier')} ${doorPaid.by_name}` : ''} · {timeText(doorPaid.paid_at)}</p></Card>
      ) : (
        <div className="space-y-1">
          <div className="grid grid-cols-3 gap-1 rounded-full border border-[#C1C8C2] bg-[#EEEEEB] p-1">
            {payOptions.map((o) => (
              <button key={o.value} type="button" disabled={o.off} onClick={() => setPay(o.value)}
                className={`min-h-11 rounded-full px-1 text-sm font-semibold disabled:opacity-40 ${pay === o.value ? 'bg-[#1B4332] text-white' : 'text-[#414844]'}`}>{o.label}</button>
            ))}
          </div>
          {pay === 'till' && <p className="px-1 text-xs text-[#414844]">{T('ចុច រក្សាទុក ហើយអ្នកគិតលុយវាយលេខសម្ងាត់', 'Tap Save, then the cashier types their PIN.')}</p>}
          {pay === 'qr' && <p className="px-1 text-xs text-[#414844]">{T('ចុច រក្សាទុក បន្ទាប់មកបង់ ហើយបន្ថែមរូបថតអេក្រង់', 'Tap Save, then pay in the bank app and add the screenshot.')}</p>}
          {!me.till.allowed && <p className="px-1 text-xs text-[#414844]">{T('មិនអាចយកពីថតបាន', 'Cash from till is off')}: {me.till.reason}</p>}
        </div>
      )}
    </Phone>
  );
}
