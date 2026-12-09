'use client';

/**
 * Bar (and kitchen) stock on the phone: On hand to look over, and Count — today's spot check of 5 items
 * (counted without seeing the expected number) or a full count of everything.
 */
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { Btn, bigName, errorText, tr, type Lang } from './common';

type Area = 'kitchen' | 'bar';
interface CountItem {
  supply_id: string; name: string; name_km: string | null; unit: string; unit_label: string;
  on_hand?: number; low?: boolean; vendor_name: string | null; last_count_at: string | null; done?: boolean;
}
interface Result { supply_id: string; name: string; unit_label: string; expected: number; counted: number; difference: number }

const num = (n: number) => String(Math.round(n * 100) / 100);

/** Every item with how many the till thinks are there. Low ones first, in red. */
export function OnHand({ area, lang }: { area: Area; lang?: Lang }) {
  const [items, setItems] = useState<CountItem[] | null>(null);
  const [counted, setCounted] = useState(true);
  useEffect(() => {
    api.get('/purchasing/count/on-hand', { params: { area } })
      .then(({ data }) => { setItems(data.items); setCounted(data.counted_ever); })
      .catch((error) => { toast.error(errorText(error, 'Could not load the stock')); setItems([]); });
  }, [area]);
  if (!items) return <p className="text-neutral-500">…</p>;
  return (
    <>
      {!counted && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{tr(lang, 'មិនទាន់រាប់', 'Not counted yet: these numbers start at 0. Do a full count first (Count tab).')}</p>}
      <div className="divide-y rounded-2xl bg-white px-4">
        {items.length === 0 && <p className="py-4 text-neutral-500">{tr(lang, 'គ្មាន', 'No items yet. Items show here once a drink’s recipe uses them.')}</p>}
        {items.map((i) => (
          <div key={i.supply_id} className="flex items-center justify-between gap-2 py-3">
            <span className="min-w-0">
              <span className={`block text-base font-semibold ${i.low ? 'text-rose-700' : ''}`}>{bigName(lang, i.name, i.name_km)}</span>
              {i.vendor_name && <span className="block text-xs text-neutral-500">{i.vendor_name}</span>}
            </span>
            <span className={`shrink-0 text-lg font-bold ${i.low ? 'text-rose-700' : ''}`}>{num(i.on_hand ?? 0)} <span className="text-sm font-normal text-neutral-500">{i.unit_label}</span></span>
          </div>
        ))}
      </div>
    </>
  );
}

function CountRows({ items, values, onValue, lang }: { items: CountItem[]; values: Record<string, string>; onValue: (id: string, v: string) => void; lang?: Lang }) {
  return (
    <div className="divide-y rounded-2xl bg-white px-4">
      {items.map((i) => (
        <label key={i.supply_id} className="flex items-center justify-between gap-2 py-3">
          <span className="min-w-0 text-base font-semibold">{bigName(lang, i.name, i.name_km)}{i.done && <span className="ms-2 text-xs font-normal text-emerald-700">✓</span>}</span>
          <span className="flex shrink-0 items-center gap-2">
            <input inputMode="decimal" value={values[i.supply_id] ?? ''} placeholder="?" aria-label={`${i.name} count`}
              onChange={(e) => onValue(i.supply_id, e.target.value.replace(/[^\d.]/g, ''))}
              className="w-20 rounded-xl border-2 border-sky-300 bg-white px-2 py-2 text-center text-lg font-bold text-neutral-900" />
            <span className="w-12 text-sm text-neutral-500">{i.unit_label}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

/** Spot check (5 a day) or the whole list. Expected numbers appear only after saving. */
export function Count({ area, lang }: { area: Area; lang?: Lang }) {
  const [mode, setMode] = useState<'spot' | 'full'>('spot');
  const [items, setItems] = useState<CountItem[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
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
  const restart = (next: 'spot' | 'full') => { setItems(null); setResults(null); setValues({}); setMode(next); setRound((r) => r + 1); };

  const filled = Object.entries(values).filter(([, v]) => v.trim() !== '' && Number.isFinite(Number(v)));
  const save = () => {
    if (filled.length === 0) { toast.error(tr(lang, 'វាយលេខ', 'Type at least one number')); return; }
    setSaving(true);
    api.post('/purchasing/count', { area, kind: mode, counts: filled.map(([supply_id, v]) => ({ supply_id, quantity: Number(v) })) })
      .then(({ data }) => { setResults(data.results); toast.success(tr(lang, 'បានរក្សាទុក', 'Saved')); })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };

  if (results) {
    const off = results.filter((r) => r.difference !== 0);
    return (
      <>
        <div className="divide-y rounded-2xl bg-white px-4">
          {results.map((r) => (
            <div key={r.supply_id} className="flex items-center justify-between gap-2 py-3">
              <span className="min-w-0 text-base font-semibold">{r.name}</span>
              <span className="shrink-0 text-right text-sm">
                <span className="block">{tr(lang, 'រំពឹង', 'expected')} {num(r.expected)} · {tr(lang, 'រាប់', 'counted')} <b>{num(r.counted)}</b> {r.unit_label}</span>
                {r.difference !== 0 && <span className={`block font-semibold ${r.difference < 0 ? 'text-rose-700' : 'text-amber-700'}`}>{r.difference < 0 ? `${num(-r.difference)} ${tr(lang, 'បាត់', 'missing')}` : `${num(r.difference)} ${tr(lang, 'លើស', 'extra')}`}</span>}
              </span>
            </div>
          ))}
        </div>
        <p className="px-1 text-sm text-neutral-600">{off.length === 0 ? tr(lang, 'ត្រឹមត្រូវ', 'All match.') : tr(lang, 'ស្តុកត្រូវបានកែ', `${off.length} different. Stock is now set to what you counted.`)}</p>
        <Btn className="w-full" onClick={() => restart(mode)}>{tr(lang, 'រួចរាល់', 'Done')}</Btn>
      </>
    );
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        {(['spot', 'full'] as const).map((m) => (
          <button key={m} type="button" onClick={() => restart(m)}
            className={`min-h-11 rounded-xl text-sm font-semibold ${mode === m ? 'bg-neutral-900 text-white' : 'border bg-white'}`}>
            {m === 'spot' ? tr(lang, 'ពិនិត្យ ៥', 'Spot check · 5') : tr(lang, 'រាប់ទាំងអស់', 'Full count')}
          </button>
        ))}
      </div>
      {!items && <p className="text-neutral-500">…</p>}
      {items && items.length === 0 && <p className="text-neutral-500">{tr(lang, 'គ្មាន', 'No items yet.')}</p>}
      {items && items.length > 0 && (
        <>
          <CountRows items={items} values={values} onValue={(id, v) => setValues((all) => ({ ...all, [id]: v }))} lang={lang} />
          <Btn tone="black" className="w-full text-lg" disabled={saving} onClick={save}>{saving ? '…' : tr(lang, 'រក្សាទុក', `Save ${filled.length || ''}`.trim())}</Btn>
        </>
      )}
    </>
  );
}
