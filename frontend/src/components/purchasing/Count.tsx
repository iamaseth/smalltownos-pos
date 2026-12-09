'use client';

/**
 * Bar (and kitchen) stock on the phone.
 * - To order: suppliers where something is at or below its minimum; their order is topped up to full.
 * - On hand: every item with what the till thinks is there, with its minimum / full (the manager sets them).
 * - Count: today's spot check of 5 items, or a full count. Bottles = full ones + the open one (¼ ½ ¾);
 *   cases = full cases + loose; a photo per item is kept with the count.
 */
import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Camera, Check, Minus, Plus } from 'lucide-react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, errorText, type Lang } from './common';

type Area = 'kitchen' | 'bar';
type Kind = 'bottle' | 'case' | 'plain';
interface CountItem {
  supply_id: string; name: string; name_km: string | null; unit: string; unit_label: string; kind: Kind; size: number;
  base_unit: string; on_hand?: number; low?: boolean; min?: number | null; full?: number | null;
  vendor_id?: string | null; vendor_name: string | null; last_count_at: string | null; done?: boolean;
}
interface Result { supply_id: string; name: string; unit_label: string; expected: number; counted: number; difference: number; base_unit: string; difference_base: number }
interface Group {
  vendor_id: string | null; vendor_name: string; low_names: string[];
  items: Array<{ supply_id: string; name: string; name_km: string | null; on_hand: number; min: number | null; full: number | null; quantity: number; unit_label: string; low: boolean }>;
}

const num = (n: number) => String(Math.round(n * 100) / 100);
const UNIT_KM: Record<string, string> = { pcs: 'ដុំ', bottles: 'ដប', cases: 'កេស', kg: 'គីឡូ', l: 'លីត្រ' };
const unitText = (lang: Lang | undefined, label: string) => (lang === 'en' ? label : UNIT_KM[label] ?? label);
const nameOf = (lang: Lang | undefined, i: { name: string; name_km: string | null }) => (lang === 'en' ? i.name : (i.name_km || i.name));
/** Khmer only in Khmer mode. */
const one = (lang: Lang | undefined, km: string, en: string) => (lang === 'en' ? en : km);

/* ── To order ── */

export function BarToOrder({ lang, onCount }: { lang?: Lang; onCount: () => void }) {
  const [plan, setPlan] = useState<{ needs_count: boolean; groups: Group[]; missing_levels: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    api.get('/purchasing/count/to-order', { params: { area: 'bar' } })
      .then(({ data }) => { if (live) setPlan(data); })
      .catch((error) => { if (live) { toast.error(errorText(error, 'Could not load')); setPlan({ needs_count: false, groups: [], missing_levels: 0 }); } });
    return () => { live = false; };
  }, [round]);
  if (!plan) return <p className="text-neutral-500">…</p>;
  if (plan.needs_count) {
    return (
      <Card className="space-y-3">
        <p className="text-lg font-bold">{one(lang, 'រាប់បារជាមុនសិន', 'Count the bar first')}</p>
        <p className="text-sm text-neutral-600">{one(lang, 'បន្ទាប់ពីរាប់ យើងដឹងថាត្រូវទិញអ្វី', 'After the first count the app knows what is low.')}</p>
        <Btn tone="black" className="w-full" onClick={onCount}>{one(lang, 'រាប់', 'Count')}</Btn>
      </Card>
    );
  }
  const make = (g: Group) => {
    setBusy(g.vendor_id ?? 'market');
    api.post('/purchasing/count/make-order', { area: 'bar', vendor_id: g.vendor_id ?? 'market' })
      .then(() => { toast.success(one(lang, 'បានផ្ញើទៅ Ly', 'Sent to the manager (Ordering)')); setRound((r) => r + 1); })
      .catch((error) => toast.error(errorText(error, 'Could not make the order')))
      .finally(() => setBusy(null));
  };
  return (
    <>
      {plan.groups.length === 0 && <Card><p className="text-neutral-600">{one(lang, 'គ្មានអ្វីទាបទេ', 'Nothing is low. Nothing to order.')}</p></Card>}
      {plan.groups.map((g) => (
        <Card key={g.vendor_id ?? 'market'} className="space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-lg font-bold">{g.vendor_name}</p>
            <p className="text-xs font-semibold text-rose-700">{g.low_names.slice(0, 2).join(', ')}{g.low_names.length > 2 ? ` +${g.low_names.length - 2}` : ''} {one(lang, 'ទាប', 'low')}</p>
          </div>
          <div className="divide-y">
            {g.items.map((i) => (
              <div key={i.supply_id} className="flex items-center justify-between gap-2 py-2">
                <span className="min-w-0">
                  <span className={`block text-base font-semibold ${i.low ? 'text-rose-700' : ''}`}>{nameOf(lang, i)}</span>
                  <span className="block text-xs text-neutral-500">{one(lang, 'មាន', 'have')} {num(i.on_hand)} · {one(lang, 'ពេញ', 'full')} {num(i.full ?? 0)} {unitText(lang, i.unit_label)}</span>
                </span>
                <span className="shrink-0 text-lg font-bold">{num(i.quantity)} <span className="text-sm font-normal">{unitText(lang, i.unit_label)}</span></span>
              </div>
            ))}
          </div>
          <Btn tone="black" className="w-full" disabled={busy !== null} onClick={() => make(g)}>{one(lang, 'ធ្វើការបញ្ជាទិញ', 'Make order')}</Btn>
        </Card>
      ))}
      {plan.missing_levels > 0 && <p className="px-1 text-xs text-neutral-500">{one(lang, `${plan.missing_levels} មុខមិនទាន់មានកម្រិត`, `${plan.missing_levels} items have no minimum / full yet (set them in On hand).`)}</p>}
    </>
  );
}

/* ── On hand ── */

function LevelSheet({ item, lang, onSaved, onClose }: { item: CountItem; lang?: Lang; onSaved: () => void; onClose: () => void }) {
  const step = item.kind === 'plain' && item.size !== 1 ? 0.5 : 1;
  const [min, setMin] = useState(item.min ?? 0);
  const [full, setFull] = useState(item.full ?? 0);
  const [size, setSize] = useState(item.kind === 'plain' ? '' : String(item.size));
  const [busy, setBusy] = useState(false);
  const suggest = () => {
    api.get('/purchasing/count/suggest', { params: { area: 'bar', supply_id: item.supply_id } })
      .then(({ data }) => { setMin(data.min); setFull(data.full); toast(`${one(lang, 'លក់ប្រហែល', 'Sells about')} ${num(data.per_day)} ${unitText(lang, data.unit_label)} / ${one(lang, 'ថ្ងៃ', 'day')}`); })
      .catch((error) => toast.error(errorText(error, 'Could not suggest')));
  };
  const save = () => {
    setBusy(true);
    api.put('/purchasing/count/levels', { area: 'bar', supply_id: item.supply_id, min: min || null, full: full || null, ...(size ? { size: Number(size) } : {}) })
      .then(() => { toast.success(one(lang, 'បានរក្សាទុក', 'Saved')); onSaved(); })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setBusy(false));
  };
  const stepper = (label: string, value: number, set: (n: number) => void) => (
    <div className="flex items-center justify-between gap-2">
      <span className="font-semibold">{label}</span>
      <span className="flex items-center gap-2">
        <button type="button" aria-label="Less" onClick={() => set(Math.max(0, Math.round((value - step) * 100) / 100))} className="flex size-11 items-center justify-center rounded-full border bg-white"><Minus className="size-5" /></button>
        <span className="min-w-[4.5rem] text-center text-lg font-bold">{num(value)} <span className="text-sm font-normal">{unitText(lang, item.unit_label)}</span></span>
        <button type="button" aria-label="More" onClick={() => set(Math.round((value + step) * 100) / 100)} className="flex size-11 items-center justify-center rounded-full border bg-white"><Plus className="size-5" /></button>
      </span>
    </div>
  );
  return (
    <Card className="space-y-3 border-2 border-neutral-900">
      <p className="text-lg font-bold">{nameOf(lang, item)}</p>
      {stepper(one(lang, 'អប្បបរមា', 'Minimum'), min, setMin)}
      {stepper(one(lang, 'ពេញ', 'Full'), full, setFull)}
      {(item.base_unit === 'each' || item.base_unit === 'ml' || item.base_unit === 'g') && (
        <label className="flex items-center justify-between gap-2 text-sm">
          <span>{item.base_unit === 'each' ? one(lang, 'មួយកេសមាន (ដុំ)', 'One case has (pieces)') : one(lang, 'ទំហំដប (ml)', 'Bottle size (ml)')}</span>
          <input inputMode="numeric" value={size} placeholder="—" onChange={(e) => setSize(e.target.value.replace(/[^\d.]/g, ''))} className="w-24 rounded-xl border px-2 py-2 text-center text-base font-bold text-neutral-900" />
        </label>
      )}
      <div className="grid grid-cols-3 gap-2">
        <Btn onClick={onClose}>{one(lang, 'បិទ', 'Close')}</Btn>
        <Btn onClick={suggest}>{one(lang, 'ណែនាំ', 'Suggest')}</Btn>
        <Btn tone="black" disabled={busy} onClick={save}>{one(lang, 'រក្សាទុក', 'Save')}</Btn>
      </div>
    </Card>
  );
}

/** Every item with how many the till thinks are there. Low ones first, in red. The manager taps one to set its levels. */
export function OnHand({ area, lang, canSetLevels }: { area: Area; lang?: Lang; canSetLevels?: boolean }) {
  const [items, setItems] = useState<CountItem[] | null>(null);
  const [counted, setCounted] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    api.get('/purchasing/count/on-hand', { params: { area } })
      .then(({ data }) => { setItems(data.items); setCounted(data.counted_ever); })
      .catch((error) => { toast.error(errorText(error, 'Could not load the stock')); setItems([]); });
  }, [area, round]);
  if (!items) return <p className="text-neutral-500">…</p>;
  return (
    <>
      {!counted && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{one(lang, 'មិនទាន់រាប់ លេខចាប់ផ្តើមពី ០', 'Not counted yet: these numbers start at 0. Do a full count first (Count tab).')}</p>}
      <div className="divide-y rounded-2xl border border-[#C1C8C2] bg-white px-4">
        {items.length === 0 && <p className="py-4 text-neutral-500">{one(lang, 'គ្មាន', 'No items yet.')}</p>}
        {items.map((i) => (
          editing === i.supply_id
            ? <div key={i.supply_id} className="py-2"><LevelSheet item={i} lang={lang} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setRound((r) => r + 1); }} /></div>
            : (
              <button key={i.supply_id} type="button" disabled={!canSetLevels} onClick={() => setEditing(i.supply_id)} className="flex w-full items-center justify-between gap-2 py-3 text-left">
                <span className="min-w-0">
                  <span className={`block text-base font-semibold ${i.low ? 'text-rose-700' : ''}`}>{nameOf(lang, i)}</span>
                  <span className="block text-xs text-neutral-500">
                    {i.min !== null && i.min !== undefined ? `${one(lang, 'អប្ប', 'min')} ${num(i.min)}${i.full ? ` · ${one(lang, 'ពេញ', 'full')} ${num(i.full)}` : ''}` : canSetLevels ? one(lang, 'ចុចដើម្បីកំណត់កម្រិត', 'tap to set minimum / full') : ''}
                  </span>
                </span>
                <span className={`shrink-0 text-lg font-bold ${i.low ? 'text-rose-700' : ''}`}>{num(i.on_hand ?? 0)} <span className="text-sm font-normal text-neutral-500">{unitText(lang, i.unit_label)}</span></span>
              </button>
            )
        ))}
      </div>
    </>
  );
}

/* ── Count ── */

interface Entry { full: string; part: number; loose: string; quantity: string; photo: number | null }
const emptyEntry = (): Entry => ({ full: '', part: 0, loose: '', quantity: '', photo: null });
const PARTS = [0, 0.25, 0.5, 0.75];
const partText = (p: number) => (p === 0 ? '0' : p === 0.25 ? '¼' : p === 0.5 ? '½' : '¾');

function ItemCamera({ value, onPhoto }: { value: number | null; onPhoto: (id: number) => void }) {
  const input = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const take = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const data = await shrinkPhoto(file);
      const res = await api.post('/purchasing/photos', { data });
      onPhoto(Number(res.data.media.id));
    } catch (error) {
      toast.error(errorText(error, 'The photo did not save. Try again.'));
    } finally { setBusy(false); }
  };
  return (
    <>
      <input ref={input} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { void take(e.target.files?.[0]); e.target.value = ''; }} />
      <button type="button" aria-label="Photo" disabled={busy} onClick={() => input.current?.click()}
        className={`flex size-11 shrink-0 items-center justify-center rounded-xl border-2 ${value ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-neutral-300 bg-white text-neutral-600'} ${busy ? 'opacity-50' : ''}`}>
        {value ? <Check className="size-5" /> : <Camera className="size-5" />}
      </button>
    </>
  );
}

const box = 'w-16 rounded-xl border-2 border-sky-300 bg-white px-1 py-2 text-center text-lg font-bold text-neutral-900';

function CountRow({ item, entry, onEntry, lang }: { item: CountItem; entry: Entry; onEntry: (e: Entry) => void; lang?: Lang }) {
  const set = (patch: Partial<Entry>) => onEntry({ ...entry, ...patch });
  const digits = (v: string) => v.replace(/[^\d.]/g, '');
  return (
    <div className="space-y-2 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 text-base font-semibold">{nameOf(lang, item)}{item.done && <span className="ms-2 text-xs font-normal text-emerald-700">✓</span>}</span>
        <ItemCamera value={entry.photo} onPhoto={(photo) => set({ photo })} />
      </div>
      {item.kind === 'bottle' && (
        <div className="flex flex-wrap items-center gap-2">
          <input inputMode="numeric" aria-label="Full bottles" value={entry.full} placeholder="?" onChange={(e) => set({ full: digits(e.target.value) })} className={box} />
          <span className="text-sm text-neutral-500">{one(lang, 'ដបពេញ', 'full bottles')} +</span>
          {PARTS.map((p) => (
            <button key={p} type="button" onClick={() => set({ part: p })} className={`min-h-11 min-w-11 rounded-xl border text-lg font-bold ${entry.part === p ? 'border-neutral-900 bg-[#1B4332] text-white' : 'bg-white'}`}>{partText(p)}</button>
          ))}
        </div>
      )}
      {item.kind === 'case' && (
        <div className="flex items-center gap-2">
          <input inputMode="numeric" aria-label="Cases" value={entry.full} placeholder="?" onChange={(e) => set({ full: digits(e.target.value) })} className={box} />
          <span className="text-sm text-neutral-500">{one(lang, 'កេស', 'cases')} +</span>
          <input inputMode="numeric" aria-label="Loose" value={entry.loose} placeholder="0" onChange={(e) => set({ loose: digits(e.target.value) })} className={box} />
          <span className="text-sm text-neutral-500">{one(lang, 'រាយ', 'loose')}</span>
        </div>
      )}
      {item.kind === 'plain' && (
        <div className="flex items-center gap-2">
          <input inputMode="decimal" aria-label={`${item.name} count`} value={entry.quantity} placeholder="?" onChange={(e) => set({ quantity: digits(e.target.value) })} className={box} />
          <span className="text-sm text-neutral-500">{unitText(lang, item.unit_label)}</span>
        </div>
      )}
    </div>
  );
}

const filledIn = (item: CountItem, e: Entry) => (item.kind === 'plain' ? e.quantity !== '' : e.full !== '' || (item.kind === 'case' ? e.loose !== '' : e.part > 0));

/** Spot check (5 a day) or the whole list. Expected numbers appear only after saving. */
export function Count({ area, lang }: { area: Area; lang?: Lang }) {
  const [mode, setMode] = useState<'spot' | 'full'>('spot');
  const [items, setItems] = useState<CountItem[] | null>(null);
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [results, setResults] = useState<Result[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    api.get(mode === 'spot' ? '/purchasing/count/spot' : '/purchasing/count/on-hand', { params: { area } })
      .then(({ data }) => { if (live) setItems(data.items); })
      .catch((error) => { if (live) { toast.error(errorText(error, 'Could not load the items')); setItems([]); } });
    return () => { live = false; };
  }, [area, mode, round]);
  /** Start again (other mode, or after saving): clears the numbers and reloads. */
  const restart = (next: 'spot' | 'full') => { setItems(null); setResults(null); setEntries({}); setMode(next); setRound((r) => r + 1); };

  const filled = (items ?? []).filter((i) => entries[i.supply_id] && filledIn(i, entries[i.supply_id]));
  const save = () => {
    if (filled.length === 0) { toast.error(one(lang, 'វាយលេខ', 'Type at least one number')); return; }
    setSaving(true);
    const counts = filled.map((i) => {
      const e = entries[i.supply_id];
      const photo = e.photo ? { photo: e.photo } : {};
      if (i.kind === 'bottle') return { supply_id: i.supply_id, full: Number(e.full || 0), part: e.part, ...photo };
      if (i.kind === 'case') return { supply_id: i.supply_id, full: Number(e.full || 0), loose: Number(e.loose || 0), ...photo };
      return { supply_id: i.supply_id, quantity: Number(e.quantity), ...photo };
    });
    api.post('/purchasing/count', { area, kind: mode, counts })
      .then(({ data }) => { setResults(data.results); toast.success(one(lang, 'បានរក្សាទុក', 'Saved')); })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };

  if (results) {
    const off = results.filter((r) => r.difference !== 0);
    // Bottles: the difference in shots too (30 ml), which is how the bar thinks.
    const shots = (r: Result) => (r.base_unit === 'ml' && r.difference_base < 0 ? ` · ${Math.round(-r.difference_base / 30)} ${one(lang, 'កែវ', 'shots')}` : '');
    return (
      <>
        <div className="divide-y rounded-2xl border border-[#C1C8C2] bg-white px-4">
          {results.map((r) => (
            <div key={r.supply_id} className="flex items-center justify-between gap-2 py-3">
              <span className="min-w-0 text-base font-semibold">{r.name}</span>
              <span className="shrink-0 text-right text-sm">
                <span className="block">{one(lang, 'រំពឹង', 'expected')} {num(r.expected)} · {one(lang, 'រាប់', 'counted')} <b>{num(r.counted)}</b> {unitText(lang, r.unit_label)}</span>
                {r.difference !== 0 && <span className={`block font-semibold ${r.difference < 0 ? 'text-rose-700' : 'text-amber-700'}`}>{r.difference < 0 ? `${num(-r.difference)} ${one(lang, 'បាត់', 'missing')}${shots(r)}` : `${num(r.difference)} ${one(lang, 'លើស', 'extra')}`}</span>}
              </span>
            </div>
          ))}
        </div>
        <p className="px-1 text-sm text-neutral-600">{off.length === 0 ? one(lang, 'ត្រឹមត្រូវ', 'All match.') : one(lang, `${off.length} ខុសគ្នា ស្តុកត្រូវបានកែ`, `${off.length} different. Stock is now set to what you counted.`)}</p>
        <Btn className="w-full" onClick={() => restart(mode)}>{one(lang, 'រួចរាល់', 'Done')}</Btn>
      </>
    );
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        {(['spot', 'full'] as const).map((m) => (
          <button key={m} type="button" onClick={() => restart(m)}
            className={`min-h-11 rounded-xl text-sm font-semibold ${mode === m ? 'bg-[#1B4332] text-white' : 'border bg-white'}`}>
            {m === 'spot' ? one(lang, 'ពិនិត្យ ៥', 'Spot check · 5') : one(lang, 'រាប់ទាំងអស់', 'Full count')}
          </button>
        ))}
      </div>
      {!items && <p className="text-neutral-500">…</p>}
      {items && items.length === 0 && <p className="text-neutral-500">{one(lang, 'គ្មាន', 'No items yet.')}</p>}
      {items && items.length > 0 && (
        <>
          <div className="divide-y rounded-2xl border border-[#C1C8C2] bg-white px-4">
            {items.map((i) => <CountRow key={i.supply_id} item={i} lang={lang} entry={entries[i.supply_id] ?? emptyEntry()} onEntry={(e) => setEntries((all) => ({ ...all, [i.supply_id]: e }))} />)}
          </div>
          <Btn tone="black" className="w-full text-lg" disabled={saving} onClick={save}>{saving ? '…' : `${one(lang, 'រក្សាទុក', 'Save')} ${filled.length || ''}`.trim()}</Btn>
        </>
      )}
    </>
  );
}
