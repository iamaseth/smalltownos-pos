'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Trash2 } from 'lucide-react';
import api from '@/lib/api';
import { EXPENSE_TYPES, guessExpenseType, type ExpenseType } from '@shared/purchasing';
import {
  BigButton, Choice, Field, ItemSearch, MoneyInput, PaidWith, PhotoButtons, Review, Screen, VendorPicker,
  emptyMoney, errorText, inputClass, lineName, lineUnits, money, moneyMinor, tillNote, totalsText,
  type Me, type MoneyValue, type Photo, type Picked, type Vendor,
} from './common';

interface Line { key: number; picked: Picked; quantity: string; unit: string; price: MoneyValue }

const TYPE_LABEL: Record<ExpenseType, string> = {
  equipment: 'Equipment', music: 'Artist / music', repair: 'Repair', cleaning: 'Cleaning', transport: 'Transport', other: 'Other',
};


export function MarketOther({ me, onDone, onBack }: { me: Me; onDone: () => void; onBack: () => void }) {
  const [mode, setMode] = useState<'market' | 'other'>('market');
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [paid, setPaid] = useState<'till' | 'other'>(me.till.allowed ? 'till' : 'other');
  const [photos, setPhotos] = useState<Photo[]>([]);

  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [pickingVendor, setPickingVendor] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [nextKey, setNextKey] = useState(1);

  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState<MoneyValue>(emptyMoney());
  const [type, setType] = useState<ExpenseType>('other');
  const [typeManual, setTypeManual] = useState(false);
  const [paidTo, setPaidTo] = useState('');

  const addLine = (picked: Picked) => {
    setLines([...lines, { key: nextKey, picked, quantity: '', unit: lineUnits(picked)[0], price: emptyMoney() }]);
    setNextKey(nextKey + 1);
  };
  const update = (key: number, patch: Partial<Line>) => setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const totals = lines.reduce((t, l) => {
    const m = moneyMinor(l.price);
    if (m === null) return t;
    return l.price.currency === 'USD' ? { ...t, usd: t.usd + m } : { ...t, khr: t.khr + m };
  }, { usd: 0, khr: 0 });
  const otherMinor = moneyMinor(amount);

  const check = (): string | null => {
    if (mode === 'market') {
      if (lines.length === 0) return 'Add at least one item';
      for (const l of lines) {
        if (!(Number(l.quantity) > 0)) return `How much ${lineName(l.picked)}?`;
        if (l.price.text.trim() && moneyMinor(l.price) === null) return `Check the price of ${lineName(l.picked)}`;
      }
      if (paid === 'till' && totals.usd === 0 && totals.khr === 0) return 'Cash from till needs the prices';
      return null;
    }
    if (!description.trim()) return 'What was it?';
    if (!otherMinor) return 'How much was paid?';
    return null;
  };

  const save = async () => {
    setSaving(true);
    try {
      const photoBody = photos.map((p) => ({ media_id: p.media_id, kind: p.kind }));
      if (mode === 'market') {
        await api.post('/purchasing/market', {
          vendor_id: vendor?.id ?? null,
          paid_with: paid,
          photos: photoBody,
          lines: lines.map((l) => ({
            ...(l.picked.kind === 'item' ? { supply_id: l.picked.item.id } : { new_item: { name: l.picked.name, unit: l.picked.unit } }),
            quantity: Number(l.quantity),
            unit: l.unit,
            ...(moneyMinor(l.price) === null ? {} : { price_minor: moneyMinor(l.price), currency: l.price.currency }),
          })),
        });
        toast.success('Saved. Stock updated.');
      } else {
        await api.post('/purchasing/other', {
          description: description.trim(), amount_minor: otherMinor, currency: amount.currency, expense_type: type,
          paid_to: paidTo.trim() || null, paid_with: paid, photos: photoBody,
        });
        toast.success('Saved');
      }
      onDone();
    } catch (error) {
      toast.error(errorText(error, 'Could not save. Try again.'));
      setReview(false);
    } finally {
      setSaving(false);
    }
  };

  if (review) {
    const rows = mode === 'market'
      ? [
          { label: 'From', value: vendor?.name ?? 'Market' },
          ...lines.map((l) => ({
            label: `${lineName(l.picked)} ${l.quantity} ${l.unit === 'each' ? '' : l.unit}`.trim(),
            value: moneyMinor(l.price) === null ? '—' : money(moneyMinor(l.price) as number, l.price.currency),
          })),
          { label: 'Paid with', value: paid === 'till' ? 'Cash from till' : 'Other (bank / owner card)' },
          { label: 'Photos', value: String(photos.length) },
        ]
      : [
          { label: 'What', value: description.trim() },
          { label: 'Type', value: TYPE_LABEL[type] },
          ...(paidTo.trim() ? [{ label: 'Paid to', value: paidTo.trim() }] : []),
          { label: 'Paid with', value: paid === 'till' ? 'Cash from till' : 'Other (bank / owner card)' },
          { label: 'Photos', value: String(photos.length) },
        ];
    const usd = mode === 'market' ? totals.usd : amount.currency === 'USD' ? otherMinor ?? 0 : 0;
    const khr = mode === 'market' ? totals.khr : amount.currency === 'KHR' ? otherMinor ?? 0 : 0;
    return (
      <Review
        title={mode === 'market' ? 'Market — adds to stock' : 'Other — not stock'}
        rows={rows}
        totals={totalsText(usd, khr)}
        tillNote={tillNote(paid, usd, khr)}
        onEdit={() => setReview(false)}
        onConfirm={() => void save()}
        confirmLabel="Confirm"
        saving={saving}
      />
    );
  }

  return (
    <Screen title="Market / Other" onBack={onBack}>
      <Choice value={mode} onChange={setMode} options={[{ value: 'market', label: 'Market' }, { value: 'other', label: 'Other' }]} />
      <p className="text-sm text-muted-foreground">
        {mode === 'market' ? 'Food and drinks bought with no order. Adds to stock.' : 'Not stock: equipment, artist, repair, cleaning, transport…'}
      </p>

      {mode === 'market' ? (
        <>
          {pickingVendor ? (
            <VendorPicker canAdd={me.can_manage_vendors} onPick={(v) => { setVendor(v); setPickingVendor(false); }} onCancel={() => setPickingVendor(false)} />
          ) : (
            <div className="flex items-center justify-between rounded-xl border p-3">
              <span className="text-base">From: <b>{vendor?.name ?? 'Market'}</b></span>
              {vendor
                ? <button type="button" className="text-sm underline" onClick={() => setVendor(null)}>Back to Market</button>
                : <button type="button" className="text-sm underline" onClick={() => setPickingVendor(true)}>Not the market?</button>}
            </div>
          )}

          {lines.map((l) => (
            <div key={l.key} className="space-y-2 rounded-xl border p-3">
              <div className="flex items-center justify-between">
                <span className="text-lg font-semibold">{lineName(l.picked)}{l.picked.kind === 'new' && <span className="ml-2 text-xs font-normal text-amber-700">new</span>}</span>
                <button type="button" aria-label="Remove" onClick={() => setLines(lines.filter((x) => x.key !== l.key))} className="p-2"><Trash2 className="size-5" /></button>
              </div>
              <div className="flex gap-2">
                <input inputMode="decimal" className={inputClass} placeholder="Amount" value={l.quantity} onChange={(e) => update(l.key, { quantity: e.target.value })} />
                <select className="h-12 rounded-lg border px-2 text-base" value={l.unit} onChange={(e) => update(l.key, { unit: e.target.value })}>
                  {lineUnits(l.picked).map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
              </div>
              <MoneyInput value={l.price} onChange={(price) => update(l.key, { price })} />
            </div>
          ))}
          <ItemSearch onPick={addLine} autoFocus={lines.length === 0} />
          {(totals.usd > 0 || totals.khr > 0) && <p className="text-right text-lg font-semibold">Total {totalsText(totals.usd, totals.khr)}</p>}
        </>
      ) : (
        <>
          <Field label="What was it?">
            <input className={inputClass} placeholder="e.g. wifi USB adapter" value={description}
              onChange={(e) => { setDescription(e.target.value); if (!typeManual) setType(guessExpenseType(e.target.value)); }} />
          </Field>
          <Field label="How much?"><MoneyInput value={amount} onChange={setAmount} placeholder="Amount" /></Field>
          <Field label="Type">
            <div className="grid grid-cols-3 gap-2">
              {EXPENSE_TYPES.map((t) => (
                <button key={t} type="button" onClick={() => { setType(t); setTypeManual(true); }}
                  className={`min-h-12 rounded-lg border px-2 text-sm font-medium ${type === t ? 'border-primary bg-primary text-primary-foreground' : ''}`}>
                  {TYPE_LABEL[t]}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Paid to (optional)"><input className={inputClass} value={paidTo} onChange={(e) => setPaidTo(e.target.value)} /></Field>
        </>
      )}

      <PhotoButtons photos={photos} onChange={setPhotos} />
      <PaidWith value={paid} onChange={setPaid} till={me.till} />
      {paid === 'till' && <p className="text-sm text-muted-foreground">If you took cash before going, enter only what you spent.</p>}

      <div className="fixed inset-x-0 bottom-0 border-t bg-background p-3">
        <div className="mx-auto max-w-xl">
          <BigButton tone="primary" onClick={() => { const problem = check(); if (problem) toast.error(problem); else setReview(true); }}>Next: Review</BigButton>
        </div>
      </div>
    </Screen>
  );
}
