'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import axios from 'axios';
import { Camera, Check, ChevronLeft, Minus, Plus, Search, Upload } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { guessCurrency, namesLookAlike, parseAmountMinor, type PurchaseCurrency } from '@shared/purchasing';

/* ── types ────────────────────────────────────────────────────────────── */

export interface Item {
  id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null; pack_label: string | null;
  category: string | null; stock_quantity: number; unit_cost: number | null; needs_review: number;
  usual_vendor_id: string | null; usual_vendor_name: string | null;
}
export interface Vendor { id: string; name: string; phone: string | null; telegram: string | null; contact_name: string | null; address: string | null; send_via: string | null; item_count?: number }
export interface OrderLine {
  id: number; supply_id: string | null; description: string; quantity: number | null; unit: string | null;
  price_minor: number | null; price_currency: PurchaseCurrency | null; received_quantity: number | null; expense_type: string | null;
  vendor_answer: string | null; vendor_quantity: number | null; base_unit: string | null; needs_review: number;
  usual_vendor_id: string | null; usual_vendor_name: string | null; door_quantity?: number | null;
}
export interface Order {
  id: number; number: string; kind: 'order' | 'market' | 'other'; status: 'draft' | 'ordered' | 'confirmed' | 'received' | 'cancelled';
  vendor_id: string | null; vendor_name: string | null; note: string | null; sent_via: string | null; sent_at: string | null; received_at: string | null;
  total_usd_cents: number; total_khr_riel: number; paid_with: 'till' | 'other' | null; created_at: string;
  created_by_name: string | null; created_by_role: string | null; lines: OrderLine[]; vendor_invoice_number?: string | null;
}
export interface TillState { allowed: boolean; reason: string | null }
export interface Me { name: string | null; role: string | null; can_order: boolean; can_receive: boolean; can_manage_vendors: boolean; ai?: boolean; till: TillState; phone?: boolean; can_manage_phones?: boolean; lang?: Lang }

/* ── screen language: Khmer (with English beside it) or English only ─── */
export type Lang = 'km' | 'en';
/** Khmer mode: "ខ្មែរ · English". English mode: English only. */
export const tr = (lang: Lang | undefined, km: string, en: string) => (lang === 'en' ? en : `${km} · ${en}`);
/**
 * The language of the person using the app, for the shared pieces (buttons, pickers, review) that are not
 * given it directly. Set by the Purchasing page when it knows who is signed in.
 */
let uiLang: Lang | undefined;
export const setUiLang = (lang: Lang | undefined) => { uiLang = lang; };
export const T = (km: string, en: string) => tr(uiLang, km, en);

/** A sentence in Khmer with the English under it (or English only when the person chose EN). */
export function Two({ lang, km, en, className = '' }: { lang?: Lang; km: string; en: string; className?: string }) {
  if (lang === 'en') return <span className={className}>{en}</span>;
  return <span className={className}>{km}<span className="block text-[0.8em] font-normal text-neutral-500">{en}</span></span>;
}
/** The big name and the small one under it. */
export const bigName = (lang: Lang | undefined, name: string, nameKm: string | null) => (lang === 'en' ? name : nameKm || name);
export const smallName = (lang: Lang | undefined, name: string, nameKm: string | null) => (lang === 'en' ? nameKm : nameKm ? name : null);

export function LangButton({ lang, onChange }: { lang: Lang | undefined; onChange: (l: Lang) => void }) {
  return (
    <button type="button" onClick={() => onChange(lang === 'en' ? 'km' : 'en')} aria-label={lang === 'en' ? 'ភាសាខ្មែរ' : 'English'}
      className="min-h-11 shrink-0 rounded-full border border-[#C1C8C2] bg-white px-4 text-sm font-semibold">{lang === 'en' ? 'ភាសាខ្មែរ' : 'English'}</button>
  );
}

export function errorText(error: unknown, fallback: string): string {
  if (axios.isAxiosError(error) && typeof error.response?.data?.error === 'string') return error.response.data.error;
  // No answer at all: the phone has no internet. Nothing typed is lost.
  if (axios.isAxiosError(error) && !error.response) return NO_INTERNET;
  if (error instanceof Error && error.message === NO_INTERNET) return NO_INTERNET;
  return fallback;
}

const ROLE_LABEL: Record<string, string> = { chef: 'Kitchen', bartender: 'Bar', manager: 'Manager', owner: 'Owner', cashier: 'Cashier', server: 'Waiter' };
export const roleLabel = (role: string | null | undefined) => (role ? ROLE_LABEL[role] ?? role : '');
export const whoText = (name: string | null | undefined, role: string | null | undefined) => [roleLabel(role), name].filter(Boolean).join(' · ');

const asDate = (s: string) => new Date(`${s.replace(' ', 'T')}Z`);
export const timeText = (s: string | null) => (s ? asDate(s).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
export const nowText = () => new Date().toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/* ── money ────────────────────────────────────────────────────────────── */

export function money(minor: number, currency: PurchaseCurrency): string {
  return currency === 'USD' ? `$${(minor / 100).toFixed(2)}` : `${Math.round(minor).toLocaleString('en-US')}៛`;
}
export function totalsText(usd: number, khr: number): string {
  const parts = [];
  if (khr) parts.push(money(khr, 'KHR'));
  if (usd) parts.push(money(usd, 'USD'));
  return parts.length ? parts.join(' + ') : '—';
}
export type MoneyValue = { text: string; currency: PurchaseCurrency; manual: boolean };
export const emptyMoney = (): MoneyValue => ({ text: '', currency: 'USD', manual: false });
export const moneyFrom = (minor: number | null, currency: PurchaseCurrency | null): MoneyValue => (minor === null || !currency
  ? emptyMoney()
  : { text: currency === 'USD' ? (minor / 100).toFixed(2) : String(minor), currency, manual: true });
export const moneyMinor = (v: MoneyValue): number | null => (v.text.trim() ? parseAmountMinor(v.text, v.currency) : null);

export function MoneyInput({ value, onChange, placeholder, big }: { value: MoneyValue; onChange: (v: MoneyValue) => void; placeholder?: string; big?: boolean }) {
  return (
    <div className="flex items-stretch gap-2">
      <input inputMode="decimal" placeholder={placeholder ?? T('តម្លៃ (បើមាន)', 'Price (optional)')} value={value.text}
        className={`w-full min-w-0 rounded-xl border bg-white px-3 ${big ? 'h-14 text-2xl font-bold' : 'h-12 text-base'}`}
        onChange={(e) => {
          const text = e.target.value;
          onChange({ text, manual: value.manual, currency: value.manual ? value.currency : (text.trim() ? guessCurrency(text) : value.currency) });
        }} />
      <button type="button" aria-label="Switch riel or dollars"
        className={`shrink-0 rounded-xl bg-[#1B4332] font-bold text-white ${big ? 'h-14 w-16 text-2xl' : 'h-12 w-14 text-xl'}`}
        onClick={() => onChange({ ...value, manual: true, currency: value.currency === 'USD' ? 'KHR' : 'USD' })}>
        {value.currency === 'USD' ? '$' : '៛'}
      </button>
    </div>
  );
}

/* ── phone layout ─────────────────────────────────────────────────────── */

export function Phone({ title, sub, onBack, right, footer, children }: {
  title: string; sub?: string; onBack?: () => void; right?: React.ReactNode; footer?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col bg-[#F9FAF6] text-[#1A1C1A]">
      <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-[#C1C8C2] bg-white px-4 py-3">
        {onBack && (
          <button type="button" onClick={onBack} aria-label="Back" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[#C1C8C2] bg-white active:bg-[#F3F4F1]">
            <ChevronLeft className="size-6" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-2xl font-bold leading-tight tracking-tight">{title}</h1>
          {sub && <p className="truncate text-sm text-[#414844]">{sub}</p>}
        </div>
        {right}
      </header>
      <main className={`flex-1 space-y-4 p-4 ${footer ? 'pb-28' : 'pb-8'}`}>{children}</main>
      {footer && (
        <div className="fixed inset-x-0 bottom-0 z-10">
          <div className="mx-auto w-full max-w-md border-t border-[#C1C8C2] bg-white p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>
        </div>
      )}
    </div>
  );
}

export const Label = ({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) => (
  <div className="flex items-center justify-between px-1 pt-1">
    <p className="text-sm font-semibold text-[#414844]">{children}</p>
    {right && <span className="text-xs text-[#414844]">{right}</span>}
  </div>
);
export const Card = ({ children, tone = 'plain', className = '' }: { children: React.ReactNode; tone?: 'plain' | 'green' | 'yellow' | 'purple' | 'red' | 'orange'; className?: string }) => {
  const tones = {
    plain: 'border border-[#C1C8C2] bg-white', green: 'border border-emerald-300 bg-white', yellow: 'border border-amber-300 bg-amber-50',
    purple: 'border border-violet-300 bg-violet-50', red: 'border border-rose-300 bg-rose-50', orange: 'border border-orange-300 bg-orange-50',
  };
  return <div className={`rounded-2xl p-4 ${tones[tone]} ${className}`}>{children}</div>;
};

export function Btn({ children, onClick, tone = 'white', disabled, className = '' }: {
  children: React.ReactNode; onClick?: () => void; tone?: 'white' | 'black' | 'green' | 'blue' | 'ghost'; disabled?: boolean; className?: string;
}) {
  const tones = {
    white: 'border border-[#C1C8C2] bg-white text-[#1A1C1A]', black: 'bg-[#1B4332] text-white', green: 'bg-[#1B4332] text-white',
    blue: 'bg-sky-500 text-white', ghost: 'text-[#414844] underline',
  };
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className={`flex min-h-12 items-center justify-center gap-2 rounded-full px-4 text-base font-semibold active:scale-[0.99] disabled:opacity-40 ${tones[tone]} ${className}`}>
      {children}
    </button>
  );
}

export function Segment<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }> }) {
  return (
    <div className="flex rounded-full border border-[#C1C8C2] bg-[#EEEEEB] p-1">
      {options.map((o) => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)}
          className={`min-h-11 flex-1 rounded-full text-base font-semibold ${value === o.value ? 'bg-[#1B4332] text-white' : 'text-[#414844]'}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Pills<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: Array<{ value: T; label: string }> }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((o) => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)}
          className={`min-h-10 rounded-full px-4 text-sm font-semibold ${value === o.value ? 'bg-[#1B4332] text-white' : 'border border-[#C1C8C2] bg-white'}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const inputClass = 'h-12 w-full rounded-xl border bg-white px-3 text-base';

export function stepFor(unit: string): number { return unit === 'g' || unit === 'ml' ? 100 : unit === 'kg' || unit === 'l' ? 0.5 : 1; }

export function Stepper({ value, unit, onChange }: { value: string; unit: string; onChange: (v: string) => void }) {
  const step = stepFor(unit);
  const n = Number(value) || 0;
  const set = (v: number) => onChange(String(Math.max(0, Math.round(v * 1000) / 1000)));
  return (
    <div className="flex items-center gap-1">
      <button type="button" aria-label="Less" onClick={() => set(n - step)} className="flex h-11 w-11 items-center justify-center rounded-xl border bg-white"><Minus className="size-4" /></button>
      <label className="flex h-11 min-w-[4.5rem] items-center justify-center gap-1 text-base font-bold">
        <input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} className="w-10 bg-transparent text-right outline-none" aria-label="Amount" />
        <span className="text-sm font-semibold">{unit === 'each' ? '' : unit}</span>
      </label>
      <button type="button" aria-label="More" onClick={() => set(n + step)} className="flex h-11 w-11 items-center justify-center rounded-xl border bg-white"><Plus className="size-4" /></button>
    </div>
  );
}

/** Units staff can count an item in: its own family (kg/g, l/ml or each), plus packs when it has a pack size. */
export function unitsFor(baseUnit: string, hasPack: boolean): string[] {
  const family = baseUnit === 'kg' || baseUnit === 'g' ? ['kg', 'g'] : baseUnit === 'l' || baseUnit === 'ml' ? ['l', 'ml'] : ['each'];
  return hasPack ? [...family, 'pack'] : family;
}
export function fitUnit(said: string | null, baseUnit: string, hasPack: boolean): string {
  const allowed = unitsFor(baseUnit, hasPack);
  return said && allowed.includes(said) ? said : allowed[0];
}

/* ── paid with ────────────────────────────────────────────────────────── */

export function PaidWith({ value, onChange, till }: { value: 'till' | 'other'; onChange: (v: 'till' | 'other') => void; till: TillState }) {
  return (
    <div className="space-y-1">
      <div className="grid grid-cols-2 gap-2">
        <Btn tone={value === 'till' ? 'black' : 'white'} disabled={!till.allowed} onClick={() => onChange('till')}>{T('សាច់ប្រាក់ពីថត', 'Cash from till')}</Btn>
        <Btn tone={value === 'other' ? 'black' : 'white'} onClick={() => onChange('other')} className="text-sm">{T('ផ្សេង (ធនាគារ / កាតម្ចាស់)', 'Other (bank / owner card)')}</Btn>
      </div>
      {!till.allowed && <p className="px-1 text-xs text-neutral-500">{T('មិនអាចយកពីថតបាន', 'Cash from till is off')}: {till.reason}</p>}
    </div>
  );
}

/* ── photos ───────────────────────────────────────────────────────────── */

export interface Photo { key: string; media_id: number | null; kind: 'items' | 'receipt'; preview: string }
export interface PhotoSlot { kind: 'items' | 'receipt'; label: string; icon?: 'camera' | 'upload'; camera?: boolean }
type SetPhotos = React.Dispatch<React.SetStateAction<Photo[]>>;

// One upload per photo, even if the background retry and Save ask at the same time.
const sending = new Map<string, Promise<number>>();
function upload(photo: Photo): Promise<number> {
  const running = sending.get(photo.key);
  if (running) return running;
  const job = api.post('/purchasing/photos', { data: photo.preview })
    .then((res) => Number(res.data.media.id))
    .finally(() => sending.delete(photo.key));
  sending.set(photo.key, job);
  return job;
}

let photoSeq = 0;
const newPhotoKey = () => `photo-${(photoSeq += 1)}-${Date.now()}`;

export const NO_INTERNET = 'គ្មានអ៊ីនធឺណិត · No internet. Everything is kept here: tap Save again when you are back online.';

/** Before saving: send any photo still waiting. Throws NO_INTERNET if one cannot go yet. */
export async function photosForSave(photos: Photo[], setPhotos: SetPhotos): Promise<Array<{ media_id: number; kind: Photo['kind'] }>> {
  const out: Array<{ media_id: number; kind: Photo['kind'] }> = [];
  for (const p of photos) {
    let id = p.media_id;
    if (id === null) {
      try { id = await upload(p); } catch { throw new Error(NO_INTERNET); }
      const done = id;
      setPhotos((all) => all.map((x) => (x.key === p.key ? { ...x, media_id: done } : x)));
    }
    out.push({ media_id: id, kind: p.kind });
  }
  return out;
}

/**
 * Dashed photo boxes. The photo is kept on the phone at once and sent in the background;
 * with no internet it waits and is sent when the connection comes back.
 * A slot with camera=false picks from the gallery (e.g. a bill sent in the Telegram group).
 */
export function PhotoBoxes({ photos, onChange, slots }: { photos: Photo[]; onChange: SetPhotos; slots: PhotoSlot[] }) {
  const inputs = useRef<Array<HTMLInputElement | null>>([]);
  const [busy, setBusy] = useState(false);
  const send = (p: Photo) => {
    upload(p)
      .then((id) => onChange((all) => all.map((x) => (x.key === p.key ? { ...x, media_id: id } : x))))
      .catch(() => undefined); // stays waiting; tried again below
  };
  const waiting = photos.filter((p) => p.media_id === null);
  const waitingKey = waiting.map((p) => p.key).join(',');
  useEffect(() => {
    if (!waitingKey) return undefined;
    const again = () => { photos.filter((p) => p.media_id === null).forEach(send); };
    window.addEventListener('online', again);
    const timer = window.setInterval(again, 15000);
    return () => { window.removeEventListener('online', again); window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingKey]);
  const take = async (index: number, file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const preview = await shrinkPhoto(file);
      const photo: Photo = { key: newPhotoKey(), media_id: null, kind: slots[index].kind, preview };
      onChange((all) => [...all, photo]);
      send(photo);
    } catch {
      toast.error(T('មិនអាចអានរូបថតបាន ថតម្តងទៀត', 'The photo could not be read. Take it again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <div className={`grid gap-2 ${slots.length > 1 ? 'grid-cols-2' : 'grid-cols-1'}`}>
        {slots.map((slot, i) => (
          <div key={slot.label}>
            <input ref={(el) => { inputs.current[i] = el; }} type="file" accept="image/*" {...(slot.camera === false ? {} : { capture: 'environment' as const })} className="hidden"
              onChange={(e) => { void take(i, e.target.files?.[0]); e.target.value = ''; }} />
            <button type="button" disabled={busy} onClick={() => inputs.current[i]?.click()}
              className="flex min-h-20 w-full flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-neutral-300 bg-white px-2 text-sm font-semibold disabled:opacity-50">
              {slot.icon === 'upload' ? <Upload className="size-5" /> : <Camera className="size-5" />}
              {slot.label}
            </button>
          </div>
        ))}
      </div>
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {photos.map((p) => (
            <button key={p.key} type="button" onClick={() => onChange((all) => all.filter((x) => x.key !== p.key))} className="relative" aria-label="Remove photo">
              <img src={p.preview} alt={p.kind === 'receipt' ? 'Receipt' : 'Items'} className={`h-16 w-16 rounded-xl border object-cover ${p.media_id === null ? 'opacity-60' : ''}`} />
              <span className="absolute -right-1 -top-1 rounded-full bg-black/70 px-1.5 text-xs text-white">×</span>
              {p.media_id === null && <span className="absolute inset-x-0 bottom-0 rounded-b-xl bg-amber-500 text-[10px] font-bold text-white">…</span>}
            </button>
          ))}
        </div>
      )}
      {waiting.length > 0 && <p className="px-1 text-xs text-amber-800">{T('រូបថតរក្សាទុកលើទូរស័ព្ទ វានឹងផ្ញើពេលមានអ៊ីនធឺណិត', 'Photo kept on this phone. It sends by itself when there is internet.')}</p>}
    </div>
  );
}

/* ── item search (for fixing a line or adding by hand) ────────────────── */

/** On a phone or tablet, don't open the keyboard by itself: it covers most of the screen. Tap the box to type. */
export const focusOnOpen = () => typeof window !== 'undefined' && !(window.matchMedia?.('(pointer: coarse)').matches ?? false);

export function ItemSearch({ onPick, placeholder, autoFocus }: { onPick: (item: Item) => void; placeholder?: string; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<Item[]>([]);
  useEffect(() => {
    const word = q.trim();
    if (!word) return;
    const timer = window.setTimeout(() => {
      api.get('/purchasing/items', { params: { q: word } }).then(({ data }) => setResults(data.items || [])).catch(() => setResults([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [q]);
  const shown = q.trim() ? results : [];
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 rounded-xl border bg-white px-3">
        <Search className="size-4 text-neutral-400" />
        <input autoFocus={autoFocus && focusOnOpen()} value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder ?? T('ស្វែងរកគ្រឿងផ្សំ', 'Search ingredients…')} className="h-12 w-full bg-transparent text-base outline-none" />
      </div>
      {shown.map((item) => (
        <button key={item.id} type="button" onClick={() => { if (shown.length > 1) void api.post('/purchasing/words', { word: q.trim(), supply_id: item.id }).catch(() => {}); onPick(item); setQ(''); }}
          className="flex min-h-12 w-full items-center justify-between rounded-xl bg-white px-3 py-2 text-left">
          <span><span className="block font-semibold">{item.name}</span><span className="block text-xs text-neutral-500">{item.base_unit}{item.usual_vendor_name ? ` · usually ${item.usual_vendor_name}` : ''}</span></span>
          <Plus className="size-5" />
        </button>
      ))}
    </div>
  );
}

/* ── vendors ──────────────────────────────────────────────────────────── */

export function VendorPicker({ onPick, onNew, onCancel, canAdd }: { onPick: (v: Vendor) => void; onNew: (name: string) => void; onCancel: () => void; canAdd: boolean }) {
  const [q, setQ] = useState('');
  const [vendors, setVendors] = useState<Vendor[]>([]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      api.get('/purchasing/vendors', { params: { q: q.trim() || undefined } }).then(({ data }) => setVendors(data.vendors || [])).catch(() => setVendors([]));
    }, 150);
    return () => window.clearTimeout(timer);
  }, [q]);
  return (
    <Card className="space-y-2">
      <div className="flex gap-2">
        <input autoFocus={focusOnOpen()} className={inputClass} placeholder={T('ស្វែងរកអ្នកផ្គត់ផ្គង់', 'Search vendor')} value={q} onChange={(e) => setQ(e.target.value)} />
        <Btn onClick={onCancel}>Cancel</Btn>
      </div>
      <div className="max-h-72 space-y-1 overflow-y-auto">
        {vendors.map((v) => (
          <button key={v.id} type="button" onClick={() => onPick(v)} className="block min-h-12 w-full rounded-xl bg-neutral-100 px-3 py-2 text-left">
            <span className="block font-semibold">{v.name}</span>
            <span className="block text-xs text-neutral-500">{[v.phone, v.contact_name].filter(Boolean).join(' · ')}</span>
          </button>
        ))}
        {vendors.length === 0 && <p className="px-1 py-2 text-sm text-neutral-500">{T('រកមិនឃើញ', 'No vendor found.')}</p>}
      </div>
      {canAdd && <Btn tone="black" className="w-full" onClick={() => onNew(q.trim())}><Plus className="size-5" /> New vendor</Btn>}
    </Card>
  );
}

/** New vendor, as in the mockup: warns about a similar name, lists what it sells (from this delivery, by search, or a whole group). */
export function NewVendorScreen({ initialName = '', fromDelivery = [], onSaved, onBack }: {
  initialName?: string; fromDelivery?: Array<{ id: string; name: string }>; onSaved: (v: Vendor) => void; onBack: () => void;
}) {
  const [form, setForm] = useState({ name: initialName, phone: '', telegram: '', contact_name: '', send_via: 'telegram' });
  const [all, setAll] = useState<Vendor[]>([]);
  const [groups, setGroups] = useState<Array<{ name: string; item_count: number }>>([]);
  const [extra, setExtra] = useState<Item[]>([]);
  const [chosenGroups, setChosenGroups] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/purchasing/vendors').then(({ data }) => setAll(data.vendors || [])).catch(() => setAll([]));
    api.get('/purchasing/categories').then(({ data }) => setGroups(data.categories || [])).catch(() => setGroups([]));
  }, []);
  const similar = useMemo(() => (form.name.trim().length >= 3 ? all.filter((v) => namesLookAlike(v.name, form.name)).slice(0, 2) : []), [all, form.name]);
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });

  const save = async () => {
    if (!form.name.trim()) { toast.error('Type the vendor name'); return; }
    setSaving(true);
    try {
      const res = await api.post('/purchasing/vendors', { ...form, confirm_new: true });
      const vendor: Vendor = res.data.vendor;
      const ids = [...fromDelivery.map((i) => i.id), ...extra.map((i) => i.id)];
      if (ids.length) await api.post(`/purchasing/vendors/${vendor.id}/items`, { supply_ids: ids });
      for (const g of chosenGroups) await api.post(`/purchasing/vendors/${vendor.id}/items`, { category: g });
      toast.success('Vendor saved');
      onSaved(vendor);
    } catch (error) {
      toast.error(errorText(error, 'Could not save the vendor'));
    } finally {
      setSaving(false);
    }
  };

  const sells = [...fromDelivery, ...extra];
  return (
    <Phone title="New vendor" sub="Added once. Next time it fills in by itself." onBack={onBack}
      footer={<Btn tone="black" className="w-full" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save vendor'}</Btn>}>
      <label className="block space-y-1"><span className="text-sm font-semibold">Name</span><input className={inputClass} value={form.name} onChange={set('name')} /></label>
      {similar.map((v) => (
        <Card key={v.id} tone="yellow" className="text-sm">
          Already have “{v.name}”{v.contact_name ? ` (${v.contact_name})` : ''}? <button type="button" className="font-semibold text-blue-700 underline" onClick={() => onSaved(v)}>Use that one</button>
        </Card>
      ))}
      <label className="block space-y-1"><span className="text-sm font-semibold">Phone</span><input className={inputClass} inputMode="tel" placeholder="012 345 678" value={form.phone} onChange={set('phone')} /></label>
      <label className="block space-y-1"><span className="text-sm font-semibold">Telegram (optional)</span><input className={inputClass} placeholder="@username or same as phone" value={form.telegram} onChange={set('telegram')} /></label>
      <label className="block space-y-1"><span className="text-sm font-semibold">Contact person · where</span><input className={inputClass} placeholder="Ms. Sokha, Psar Leu market" value={form.contact_name} onChange={set('contact_name')} /></label>
      <div className="space-y-1">
        <span className="text-sm font-semibold">Send orders by</span>
        <Pills value={form.send_via} onChange={(v) => setForm({ ...form, send_via: v })} options={[{ value: 'telegram', label: 'Telegram' }, { value: 'sms', label: 'SMS' }]} />
      </div>
      <Label right={`${sells.length} item${sells.length === 1 ? '' : 's'} so far`}>Sells</Label>
      {fromDelivery.length > 0 && (
        <Card><p className="text-xs font-semibold text-emerald-700">From this delivery (added automatically)</p><p className="text-sm">{fromDelivery.map((i) => i.name).join(' · ')}</p></Card>
      )}
      {extra.length > 0 && <Card><p className="text-sm">{extra.map((i) => i.name).join(' · ')}</p></Card>}
      <p className="px-1 text-sm font-semibold">Add more items</p>
      <ItemSearch onPick={(item) => setExtra(extra.some((x) => x.id === item.id) ? extra : [...extra, item])} />
      {groups.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-neutral-500">Or a whole group:</span>
          {groups.map((g) => {
            const on = chosenGroups.includes(g.name);
            return (
              <button key={g.name} type="button" onClick={() => setChosenGroups(on ? chosenGroups.filter((x) => x !== g.name) : [...chosenGroups, g.name])}
                className={`min-h-10 rounded-full px-3 text-sm font-semibold ${on ? 'bg-[#1B4332] text-white' : 'border bg-white'}`}>
                {on ? '✓' : '+'} {g.name} ({g.item_count})
              </button>
            );
          })}
        </div>
      )}
      <p className="px-1 text-xs text-neutral-500">No need to list everything now. Each delivery adds its items to this vendor, so the list grows by itself. A big vendor’s price list can be imported later.</p>
    </Phone>
  );
}

/* ── review ───────────────────────────────────────────────────────────── */

export function ReviewScreen({ sub, from, fromSub, sectionTitle, rows, usd, khr, paid, photos, extraRows, onEdit, onConfirm, saving, confirmLabel }: {
  sub: string; from: string; fromSub: string; sectionTitle: string; rows: Array<{ label: string; value: string; tone?: 'red' }>;
  usd: number; khr: number; paid: 'till' | 'other' | null; photos: Photo[]; extraRows?: Array<{ label: string; value: string }>;
  onEdit: () => void; onConfirm: () => void; saving: boolean; confirmLabel?: string;
}) {
  return (
    <Phone title={T('ពិនិត្យ', 'Review')} sub={sub} onBack={onEdit}
      footer={(
        <div className="grid grid-cols-[1fr_2fr] gap-2">
          <Btn onClick={onEdit}>{T('កែ', 'Edit')}</Btn>
          <Btn tone="green" disabled={saving} onClick={onConfirm}><Check className="size-5" /> {saving ? '…' : (confirmLabel ?? T('បញ្ជាក់ · រក្សាទុក', 'Confirm · save'))}</Btn>
        </div>
      )}>
      <Card>
        <p className="text-xs font-bold uppercase tracking-wide text-neutral-500">{T('ពី', 'From')}</p>
        <p className="text-lg font-bold">{from}</p>
        <p className="text-xs text-neutral-500">{fromSub}</p>
      </Card>
      <Card className="divide-y">
        <p className="pb-2 text-xs font-bold uppercase tracking-wide text-neutral-500">{sectionTitle}</p>
        {rows.map((r, i) => (
          <div key={i} className="flex justify-between gap-3 py-2 text-base">
            <span className="font-medium">{r.label}</span><span className={`text-right font-semibold ${r.tone === 'red' ? 'text-rose-700' : ''}`}>{r.value}</span>
          </div>
        ))}
        {extraRows?.map((r, i) => (
          <div key={`x${i}`} className="flex justify-between gap-3 py-2 text-sm text-neutral-600"><span>{r.label}</span><span className="text-right">{r.value}</span></div>
        ))}
      </Card>
      {(usd > 0 || khr > 0) && (
        <Card tone="orange">
          <div className="flex items-baseline justify-between"><span className="font-semibold">{T('សរុបបានបង់', 'Total paid')}</span><span className="text-2xl font-bold">{totalsText(usd, khr)}</span></div>
          {paid === 'till' ? (
            <>
              <p className="mt-1 text-sm font-semibold text-orange-900">{T('សាច់ប្រាក់ពីថត៖ កត់ត្រាក្នុងវេនថ្ងៃនេះ', 'Cash from till: recorded as spent on today’s shift.')}</p>
              <p className="text-xs text-orange-900">The cashier’s closing count will expect {totalsText(usd, khr).replace(' + ', ' and ')} less.</p>
            </>
          ) : paid === 'other' ? <p className="mt-1 text-sm text-orange-900">{T('បង់តាមវិធីផ្សេង ថតប្រាក់មិនប្រែប្រួល', 'Paid another way (bank / owner card). The till is not changed.')}</p> : null}
        </Card>
      )}
      <Card className="flex items-center gap-3">
        {photos[0] ? <img src={photos[0].preview} alt="" className="h-14 w-14 rounded-xl object-cover" /> : <span className="flex h-14 w-14 items-center justify-center rounded-xl bg-neutral-200 text-xs text-neutral-500">photo</span>}
        <span className="text-sm font-semibold">{photos.length === 0 ? 'No photo' : photos.length === 1 ? `Photo of the ${photos[0].kind === 'receipt' ? 'receipt' : 'items'} attached` : `${photos.length} photos attached`}</span>
      </Card>
    </Phone>
  );
}
