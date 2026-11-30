'use client';

import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import axios from 'axios';
import { Camera, Check, ChevronLeft, Plus, Search, X } from 'lucide-react';
import api from '@/lib/api';
import { guessCurrency, parseAmountMinor, type PurchaseCurrency } from '@shared/purchasing';

/* ── types shared by the purchasing screens ───────────────────────────── */

export interface Item {
  id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null; pack_label: string | null;
  category: string | null; stock_quantity: number; unit_cost: number | null; needs_review: number;
  usual_vendor_id: string | null; usual_vendor_name: string | null;
}
export interface Vendor { id: string; name: string; phone: string | null; telegram: string | null; contact_name: string | null; address: string | null; send_via: string | null; item_count?: number }
export interface OrderLine {
  id: number; supply_id: string | null; description: string; quantity: number | null; unit: string | null;
  price_minor: number | null; price_currency: PurchaseCurrency | null; received_quantity: number | null; expense_type: string | null;
  vendor_answer: string | null; vendor_quantity: number | null; base_unit: string | null; needs_review: number; usual_vendor_name: string | null;
}
export interface Order {
  id: number; number: string; kind: 'order' | 'market' | 'other'; status: 'draft' | 'ordered' | 'confirmed' | 'received' | 'cancelled';
  vendor_id: string | null; vendor_name: string | null; note: string | null; sent_via: string | null; sent_at: string | null; received_at: string | null;
  total_usd_cents: number; total_khr_riel: number; paid_with: 'till' | 'other' | null; created_at: string; created_by_name: string | null;
  lines: OrderLine[];
}
export interface TillState { allowed: boolean; reason: string | null }
export interface Me { can_order: boolean; can_receive: boolean; can_manage_vendors: boolean; till: TillState }

export const UNITS = ['each', 'kg', 'g', 'l', 'ml'] as const;

export function errorText(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error) && typeof error.response?.data?.error === 'string') return error.response.data.error;
  return fallback;
}

/* ── money ────────────────────────────────────────────────────────────── */

export function money(minor: number, currency: PurchaseCurrency): string {
  return currency === 'USD' ? `$${(minor / 100).toFixed(2)}` : `${Math.round(minor).toLocaleString('en-US')}៛`;
}

export function totalsText(usd: number, khr: number): string {
  const parts = [];
  if (usd) parts.push(money(usd, 'USD'));
  if (khr) parts.push(money(khr, 'KHR'));
  return parts.length ? parts.join(' + ') : '—';
}

/** Text box for an amount. Riel or dollars is picked from what is typed (≥ 1,000 or "riel" → ៛) and can be switched. */
export function MoneyInput({ value, onChange, placeholder = 'Price (optional)' }: {
  value: { text: string; currency: PurchaseCurrency; manual: boolean };
  onChange: (next: { text: string; currency: PurchaseCurrency; manual: boolean }) => void;
  placeholder?: string;
}) {
  return (
    <div className="flex items-stretch gap-1">
      <input
        inputMode="decimal"
        className="h-12 w-full min-w-0 rounded-lg border px-3 text-base"
        placeholder={placeholder}
        value={value.text}
        onChange={(e) => {
          const text = e.target.value;
          onChange({ text, manual: value.manual, currency: value.manual ? value.currency : (text.trim() ? guessCurrency(text) : value.currency) });
        }}
      />
      <button
        type="button"
        className="h-12 w-14 shrink-0 rounded-lg border text-lg font-semibold"
        onClick={() => onChange({ ...value, manual: true, currency: value.currency === 'USD' ? 'KHR' : 'USD' })}
        aria-label="Switch riel or dollars"
      >
        {value.currency === 'USD' ? '$' : '៛'}
      </button>
    </div>
  );
}

export type MoneyValue = { text: string; currency: PurchaseCurrency; manual: boolean };
export const emptyMoney = (): MoneyValue => ({ text: '', currency: 'USD', manual: false });
export const moneyMinor = (v: MoneyValue): number | null => (v.text.trim() ? parseAmountMinor(v.text, v.currency) : null);

/* ── layout bits ──────────────────────────────────────────────────────── */

export function Screen({ title, onBack, children }: { title: string; onBack?: () => void; children: React.ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-xl space-y-4 p-3 pb-28 sm:p-4">
      <div className="flex items-center gap-2">
        {onBack && (
          <button type="button" onClick={onBack} className="flex h-11 w-11 items-center justify-center rounded-lg border" aria-label="Back">
            <ChevronLeft className="size-6" />
          </button>
        )}
        <h1 className="text-2xl font-bold">{title}</h1>
      </div>
      {children}
    </div>
  );
}

export function BigButton({ children, onClick, tone = 'default', disabled }: {
  children: React.ReactNode; onClick: () => void; tone?: 'default' | 'primary' | 'green'; disabled?: boolean;
}) {
  const tones = {
    default: 'border bg-background',
    primary: 'bg-primary text-primary-foreground',
    green: 'bg-emerald-600 text-white',
  };
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className={`flex min-h-14 w-full items-center justify-center gap-2 rounded-xl px-4 text-lg font-semibold disabled:opacity-50 ${tones[tone]}`}>
      {children}
    </button>
  );
}

export function Choice<T extends string>({ options, value, onChange }: { options: Array<{ value: T; label: string; disabled?: boolean; hint?: string | null }>; value: T; onChange: (v: T) => void }) {
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map((o) => (
        <button key={o.value} type="button" disabled={o.disabled} onClick={() => onChange(o.value)}
          className={`min-h-12 rounded-lg border px-2 py-2 text-base font-medium disabled:opacity-50 ${value === o.value ? 'border-primary bg-primary text-primary-foreground' : 'bg-background'}`}>
          {o.label}
          {o.hint && <span className="block text-xs font-normal opacity-80">{o.hint}</span>}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-sm font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

export const inputClass = 'h-12 w-full rounded-lg border px-3 text-base';

/* ── paid with ────────────────────────────────────────────────────────── */

export function PaidWith({ value, onChange, till }: { value: 'till' | 'other'; onChange: (v: 'till' | 'other') => void; till: TillState | null }) {
  return (
    <Field label="Paid with">
      <Choice
        value={value}
        onChange={onChange}
        options={[
          { value: 'till', label: 'Cash from till', disabled: !till?.allowed, hint: till?.allowed ? null : till?.reason ?? null },
          { value: 'other', label: 'Other (bank / owner card)' },
        ]}
      />
    </Field>
  );
}

/* ── photo ────────────────────────────────────────────────────────────── */

function shrink(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) { URL.revokeObjectURL(url); reject(new Error('no canvas')); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}

export interface Photo { media_id: number; kind: 'items' | 'receipt'; preview: string }

export function PhotoButtons({ photos, onChange, labels = { items: 'Photo of items', receipt: 'Photo of receipt' } }: {
  photos: Photo[]; onChange: (next: Photo[]) => void; labels?: { items: string; receipt: string };
}) {
  const [busy, setBusy] = useState<'items' | 'receipt' | null>(null);
  const inputs = { items: useRef<HTMLInputElement>(null), receipt: useRef<HTMLInputElement>(null) };
  const take = async (kind: 'items' | 'receipt', file: File | undefined) => {
    if (!file) return;
    setBusy(kind);
    try {
      const data = await shrink(file);
      const res = await api.post('/purchasing/photos', { data });
      onChange([...photos, { media_id: res.data.media.id, kind, preview: data }]);
    } catch (error) {
      toast.error(errorText(error, 'Photo did not upload. Try again.'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        {(['items', 'receipt'] as const).map((kind) => (
          <div key={kind}>
            <input ref={inputs[kind]} type="file" accept="image/*" capture="environment" className="hidden"
              onChange={(e) => { void take(kind, e.target.files?.[0]); e.target.value = ''; }} />
            <button type="button" disabled={busy !== null} onClick={() => inputs[kind].current?.click()}
              className="flex min-h-12 w-full items-center justify-center gap-2 rounded-lg border px-2 text-base disabled:opacity-50">
              <Camera className="size-5" /> {busy === kind ? 'Uploading…' : labels[kind]}
            </button>
          </div>
        ))}
      </div>
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {photos.map((p, i) => (
            <div key={p.media_id} className="relative">
              <img src={p.preview} alt={p.kind === 'receipt' ? 'Receipt' : 'Items'} className="h-20 w-20 rounded-lg border object-cover" />
              <button type="button" aria-label="Remove photo" onClick={() => onChange(photos.filter((_, k) => k !== i))}
                className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/70 text-white">
                <X className="size-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── item search ──────────────────────────────────────────────────────── */

export type Picked = { kind: 'item'; item: Item } | { kind: 'new'; name: string; unit: string };

export function lineName(p: Picked): string { return p.kind === 'item' ? p.item.name : p.name; }

/** Units staff can count an item in: its own family (kg/g, l/ml or each), plus packs when it has a pack size. */
export function unitsFor(baseUnit: string, hasPack: boolean): string[] {
  const family = baseUnit === 'kg' || baseUnit === 'g' ? ['kg', 'g'] : baseUnit === 'l' || baseUnit === 'ml' ? ['l', 'ml'] : ['each'];
  return hasPack ? [...family, 'pack'] : family;
}

export function lineUnits(p: Picked): string[] {
  return p.kind === 'new' ? [p.unit] : unitsFor(p.item.base_unit, Boolean(p.item.pack_size));
}

/** Search the ingredients. When several match, the one picked is remembered for that word. */
export function ItemSearch({ onPick, autoFocus }: { onPick: (picked: Picked) => void; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Item[]>([]);
  const [newUnit, setNewUnit] = useState<string>('each');
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const word = q.trim();
    if (!word) return;
    const timer = window.setTimeout(() => {
      api.get('/purchasing/items', { params: { q: word } })
        .then(({ data }) => setResults(data.items || []))
        .catch(() => setResults([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [q]);

  const pick = (item: Item) => {
    if (q.trim() && results.length > 1) void api.post('/purchasing/words', { word: q.trim(), supply_id: item.id }).catch(() => {});
    onPick({ kind: 'item', item });
    setQ('');
    setResults([]);
  };

  return (
    <div className="space-y-2 rounded-xl border p-2">
      <div className="flex items-center gap-2">
        <Search className="ml-1 size-5 text-muted-foreground" />
        <input autoFocus={autoFocus} className="h-12 w-full rounded-lg px-2 text-base outline-none" placeholder="Type an item (beef, eggs…)"
          value={q} onChange={(e) => { setQ(e.target.value); setAdding(false); }} />
      </div>
      {(q.trim() ? results : []).map((item) => (
        <button key={item.id} type="button" onClick={() => pick(item)} className="flex min-h-12 w-full items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-left">
          <span>
            <span className="block text-base font-medium">{item.name}</span>
            <span className="block text-xs text-muted-foreground">
              {item.base_unit}{item.usual_vendor_name ? ` · Usually: ${item.usual_vendor_name}` : ''}{item.needs_review ? ' · new, needs review' : ''}
            </span>
          </span>
          <Plus className="size-5" />
        </button>
      ))}
      {q.trim() && !adding && (
        <button type="button" onClick={() => setAdding(true)} className="w-full rounded-lg border border-dashed px-3 py-3 text-left text-base">
          Not in the list? Add “{q.trim()}” as a new item
        </button>
      )}
      {q.trim() && adding && (
        <div className="space-y-2 rounded-lg border border-dashed p-2">
          <p className="text-sm">New item “{q.trim()}”. A manager checks it later. Counted in:</p>
          <Choice value={newUnit} onChange={setNewUnit} options={UNITS.map((u) => ({ value: u, label: u }))} />
          <BigButton tone="primary" onClick={() => { onPick({ kind: 'new', name: q.trim(), unit: newUnit }); setQ(''); setAdding(false); }}>
            <Check className="size-5" /> Add new item
          </BigButton>
        </div>
      )}
    </div>
  );
}

/* ── vendor picker ────────────────────────────────────────────────────── */

export function VendorPicker({ canAdd, onPick, onCancel }: { canAdd: boolean; onPick: (v: Vendor) => void; onCancel: () => void }) {
  const [q, setQ] = useState('');
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      api.get('/purchasing/vendors', { params: { q: q.trim() || undefined } })
        .then(({ data }) => setVendors(data.vendors || []))
        .catch(() => setVendors([]));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [q]);

  if (adding) return <NewVendorForm initialName={q.trim()} onSaved={onPick} onCancel={() => setAdding(false)} />;

  return (
    <div className="space-y-2 rounded-xl border p-2">
      <div className="flex items-center gap-2">
        <input className={inputClass} placeholder="Search vendor" value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="button" onClick={onCancel} className="h-12 shrink-0 rounded-lg border px-3">Cancel</button>
      </div>
      <div className="max-h-72 space-y-1 overflow-y-auto">
        {vendors.map((v) => (
          <button key={v.id} type="button" onClick={() => onPick(v)} className="flex min-h-12 w-full items-center justify-between rounded-lg bg-muted/50 px-3 py-2 text-left">
            <span>
              <span className="block text-base font-medium">{v.name}</span>
              <span className="block text-xs text-muted-foreground">{[v.phone, v.telegram, v.address].filter(Boolean).join(' · ')}</span>
            </span>
          </button>
        ))}
        {vendors.length === 0 && <p className="px-2 py-3 text-sm text-muted-foreground">No vendor found.</p>}
      </div>
      {canAdd && <BigButton onClick={() => setAdding(true)}><Plus className="size-5" /> New vendor</BigButton>}
    </div>
  );
}

export function NewVendorForm({ initialName = '', onSaved, onCancel }: { initialName?: string; onSaved: (v: Vendor) => void; onCancel: () => void }) {
  const [form, setForm] = useState({ name: initialName, phone: '', telegram: '', contact_name: '', address: '', send_via: 'telegram' });
  const [similar, setSimilar] = useState<Vendor[] | null>(null);
  const [saving, setSaving] = useState(false);
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });

  const save = async (confirmNew: boolean) => {
    if (!form.name.trim()) { toast.error('Type the vendor name'); return; }
    setSaving(true);
    try {
      const res = await api.post('/purchasing/vendors', { ...form, confirm_new: confirmNew });
      toast.success('Vendor saved');
      onSaved(res.data.vendor);
    } catch (error) {
      const data = axios.isAxiosError(error) ? error.response?.data : null;
      if (data?.code === 'vendor_exists' || data?.code === 'vendor_similar') setSimilar(data.matches || []);
      else toast.error(errorText(error, 'Could not save the vendor'));
    } finally {
      setSaving(false);
    }
  };

  if (similar) {
    return (
      <div className="space-y-3 rounded-xl border p-3">
        <p className="text-base font-medium">Is it one of these?</p>
        {similar.map((v) => (
          <BigButton key={v.id} onClick={async () => {
            const res = await api.get('/purchasing/vendors', { params: { q: v.name } });
            onSaved((res.data.vendors as Vendor[]).find((x) => x.id === v.id) ?? { ...v, phone: null, telegram: null, contact_name: null, address: null, send_via: null });
          }}>Use “{v.name}”</BigButton>
        ))}
        <button type="button" disabled={saving} className="w-full py-2 text-sm underline" onClick={() => { setSimilar(null); void save(true); }}>
          No, “{form.name}” is a different vendor
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border p-3">
      <p className="text-lg font-semibold">New vendor</p>
      <Field label="Name"><input className={inputClass} value={form.name} onChange={set('name')} /></Field>
      <Field label="Phone"><input className={inputClass} inputMode="tel" value={form.phone} onChange={set('phone')} /></Field>
      <Field label="Telegram (optional)"><input className={inputClass} placeholder="@name or phone" value={form.telegram} onChange={set('telegram')} /></Field>
      <Field label="Contact person or place (optional)"><input className={inputClass} value={form.contact_name} onChange={set('contact_name')} /></Field>
      <Field label="Send orders by">
        <Choice value={form.send_via} onChange={(v) => setForm({ ...form, send_via: v })} options={[{ value: 'telegram', label: 'Telegram' }, { value: 'sms', label: 'SMS' }]} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <BigButton onClick={onCancel}>Cancel</BigButton>
        <BigButton tone="primary" disabled={saving} onClick={() => void save(false)}>Save</BigButton>
      </div>
    </div>
  );
}

/* ── review ───────────────────────────────────────────────────────────── */

export function Review({ title, rows, totals, tillNote, onEdit, onConfirm, confirmLabel, saving }: {
  title: string; rows: Array<{ label: string; value: string }>; totals?: string; tillNote?: string | null;
  onEdit: () => void; onConfirm: () => void; confirmLabel: string; saving: boolean;
}) {
  return (
    <Screen title="Review" onBack={onEdit}>
      <div className="space-y-2 rounded-xl border p-3">
        <p className="text-lg font-semibold">{title}</p>
        {rows.map((r, i) => (
          <div key={i} className="flex justify-between gap-3 border-b py-2 text-base last:border-b-0">
            <span>{r.label}</span><span className="text-right font-medium">{r.value}</span>
          </div>
        ))}
        {totals && <div className="flex justify-between pt-2 text-lg font-bold"><span>Total</span><span>{totals}</span></div>}
      </div>
      {tillNote && <div className="rounded-xl border border-amber-400 bg-amber-50 p-3 text-base text-amber-950">{tillNote}</div>}
      <div className="grid grid-cols-2 gap-2">
        <BigButton onClick={onEdit}>Edit</BigButton>
        <BigButton tone="green" disabled={saving} onClick={onConfirm}><Check className="size-5" /> {saving ? 'Saving…' : confirmLabel}</BigButton>
      </div>
    </Screen>
  );
}

export function tillNote(paid: 'till' | 'other', usd: number, khr: number): string | null {
  if (paid !== 'till') return null;
  return `Cash from till: the closing count will expect ${totalsText(usd, khr)} less.`;
}
