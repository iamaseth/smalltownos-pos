'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Trash2 } from 'lucide-react';
import api from '@/lib/api';
import { EXPENSE_TYPES, guessExpenseType, parseSpokenLine, type ExpenseType } from '@shared/purchasing';
import {
  Btn, Card, ItemSearch, Label, MoneyInput, PaidWith, Phone, PhotoBoxes, Pills, ReviewScreen, Segment, Stepper, VendorPicker,
  emptyMoney, errorText, inputClass, money, moneyMinor, nowText, totalsText, unitsFor, whoText,
  type Me, type MoneyValue, type Photo, type Vendor,
  photosForSave, T,
} from './common';
import { AskSheet, MicCard, heardName, nextQuestion, useHeard, type Heard } from './Voice';

const TYPE_LABEL: Record<ExpenseType, string> = {
  equipment: 'Equipment', music: 'Artist / music', repair: 'Repair', cleaning: 'Cleaning', transport: 'Transport', other: 'Other',
};
const unitText = (q: string, unit: string) => `${q || '?'}${unit === 'each' ? '' : ` ${unit}`}`;

/** One heard line in the Market list: green when matched, yellow "which one?", purple when new. Tap to fix. */
export function HeardCard({ h, open, onOpen, onChoose, onPatch, onRemove, showPrice }: {
  h: Heard; open: boolean; onOpen: () => void; onChoose: (item: NonNullable<Heard['item']>) => void;
  onPatch: (change: Partial<Heard>) => void; onRemove: () => void; showPrice: boolean;
}) {
  const priceMinor = moneyMinor(h.price);
  const priceText = priceMinor === null ? '' : money(priceMinor, h.price.currency);
  if (h.state === 'looking') return <Card className="text-sm text-neutral-500">“{h.said}” · looking…</Card>;
  if (h.state === 'which') {
    return (
      <Card tone="yellow" className="space-y-2">
        <div className="flex justify-between font-semibold"><span>“{h.parsed.name}” · {unitText(h.quantity, h.unit)}</span>{showPrice && <span>{priceText}</span>}</div>
        <p className="text-sm font-semibold text-amber-800">You have {h.choices.length} kinds of {h.parsed.name}. Which one?</p>
        <div className="grid max-h-72 grid-cols-3 gap-2 overflow-y-auto">
          {h.choices.map((c) => <Btn key={c.id} className="min-h-12 text-sm leading-tight" onClick={() => onChoose(c)}>{c.name}</Btn>)}
        </div>
        <button type="button" className="text-xs underline" onClick={() => onPatch({ state: 'new', choices: [] })}>None of these: add “{heardName(h)}” as new</button>
      </Card>
    );
  }
  const isNew = h.state === 'new';
  return (
    <Card tone={isNew ? 'purple' : 'green'} className="space-y-2">
      <button type="button" onClick={onOpen} className="flex w-full items-start justify-between gap-2 text-left">
        <span>
          <span className="block font-semibold">{isNew ? `New: ${heardName(h)}` : heardName(h)} · {unitText(h.quantity, h.unit)}</span>
          {isNew && <span className="block text-xs text-violet-800">New item · a manager tidies it later</span>}
        </span>
        {showPrice && <span className="font-semibold">{priceText || <span className="text-sm font-normal text-neutral-400">add price</span>}</span>}
      </button>
      {!isNew && h.choices.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <span className="text-neutral-500">Remembered. Other kinds:</span>
          {h.choices.slice(0, 8).map((c) => (
            <button key={c.id} type="button" onClick={() => onChoose(c)} className="rounded-full border bg-white px-2 py-1 font-semibold">{c.name}</button>
          ))}
        </div>
      )}
      {open && (
        <div className="space-y-2 border-t pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Stepper value={h.quantity} unit={h.unit} onChange={(quantity) => onPatch({ quantity })} />
            <Pills value={h.unit} onChange={(unit) => onPatch({ unit })}
              options={(isNew ? ['each', 'kg', 'g', 'l', 'ml'] : unitsFor(h.item?.base_unit ?? 'each', Boolean(h.item?.pack_size))).map((u) => ({ value: u, label: u }))} />
          </div>
          {showPrice && <MoneyInput value={h.price} onChange={(price) => onPatch({ price })} />}
          {isNew && <ItemSearch placeholder="Or pick one we already have…" onPick={onChoose} />}
          <button type="button" onClick={onRemove} className="flex items-center gap-1 text-sm text-rose-700"><Trash2 className="size-4" /> Remove</button>
        </div>
      )}
    </Card>
  );
}

export function MarketOther({ me, onDone, onBack }: { me: Me; onDone: () => void; onBack: () => void }) {
  const [mode, setMode] = useState<'market' | 'other'>('market');
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [paid, setPaid] = useState<'till' | 'other'>(me.till.allowed ? 'till' : 'other');
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [vendor, setVendor] = useState<Vendor | null>(null);
  const [pickingVendor, setPickingVendor] = useState(false);
  const [openKey, setOpenKey] = useState<number | null>(null);
  const market = useHeard(true, [], { ai: Boolean(me.ai), withPrice: true });
  const [asking, setAsking] = useState(false);

  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState<MoneyValue>(emptyMoney());
  const [type, setType] = useState<ExpenseType>('other');
  const [typeManual, setTypeManual] = useState(false);
  const [changingType, setChangingType] = useState(false);

  const lines = market.heard.filter((h) => h.state !== 'ignored');
  const ignored = market.heard.filter((h) => h.state === 'ignored');
  const totals = lines.reduce((t, h) => {
    const m = moneyMinor(h.price);
    if (m === null) return t;
    return h.price.currency === 'USD' ? { ...t, usd: t.usd + m } : { ...t, khr: t.khr + m };
  }, { usd: 0, khr: 0 });
  const otherMinor = moneyMinor(amount);

  const hearOther = (text: string) => {
    const p = parseSpokenLine(text);
    const desc = p.name || text.trim();
    setDescription(desc);
    if (!typeManual) setType(guessExpenseType(desc));
    if (p.priceMinor !== null && p.currency) setAmount({ text: p.currency === 'USD' ? (p.priceMinor / 100).toFixed(2) : String(p.priceMinor), currency: p.currency, manual: true });
  };

  const question = mode === 'market' && asking ? nextQuestion(lines, true) : null;

  const check = (): string | null => {
    if (mode === 'market') {
      if (lines.length === 0) return T('និយាយ ឬវាយអ្វីដែលបានទិញ', 'Say or type what you bought');
      if (nextQuestion(lines, true)) { setAsking(true); return null; }
      for (const h of lines) {
        if (h.state === 'looking') return 'Wait a moment, still looking up items';
        if (h.state === 'which') return `Which ${h.parsed.name}? Tap one`;
        if (!(Number(h.quantity) > 0)) return `How much ${heardName(h)}?`;
        if (h.price.text.trim() && moneyMinor(h.price) === null) return `Check the price of ${heardName(h)}`;
      }
      if (paid === 'till' && totals.usd === 0 && totals.khr === 0) return 'Cash from till needs the prices';
      return null;
    }
    if (!description.trim()) return T('ជាអ្វី?', 'What was it?');
    if (!otherMinor) return T('បង់ប៉ុន្មាន?', 'How much was paid?');
    return null;
  };

  const save = async () => {
    setSaving(true);
    try {
      const photoBody = await photosForSave(photos, setPhotos);
      if (mode === 'market') {
        await api.post('/purchasing/market', {
          vendor_id: vendor?.id ?? null, paid_with: paid, photos: photoBody,
          lines: lines.map((h) => ({
            ...(h.item ? { supply_id: h.item.id } : { new_item: { name: heardName(h), unit: h.unit === 'pack' ? 'each' : h.unit } }),
            quantity: Number(h.quantity), unit: h.unit,
            ...(moneyMinor(h.price) === null ? {} : { price_minor: moneyMinor(h.price), currency: h.price.currency }),
          })),
        });
        toast.success(T('បានរក្សាទុក', 'Saved. Stock updated.'));
      } else {
        await api.post('/purchasing/other', {
          description: description.trim(), amount_minor: otherMinor, currency: amount.currency, expense_type: type, paid_with: paid, photos: photoBody,
        });
        toast.success(T('បានរក្សាទុក', 'Saved'));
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
    const usd = mode === 'market' ? totals.usd : amount.currency === 'USD' ? otherMinor ?? 0 : 0;
    const khr = mode === 'market' ? totals.khr : amount.currency === 'KHR' ? otherMinor ?? 0 : 0;
    return (
      <ReviewScreen
        sub={mode === 'market' ? 'Market · check before saving' : 'Other · check before saving'}
        from={mode === 'market' ? (vendor?.name ?? 'Market') : description.trim()}
        fromSub={`${me.name ?? ''} · ${nowText()}`}
        sectionTitle={mode === 'market' ? 'Adds to stock' : 'Not stock'}
        rows={mode === 'market'
          ? lines.map((h) => {
              const m = moneyMinor(h.price);
              return { label: `${h.state === 'new' ? 'New: ' : ''}${heardName(h)}`, value: `${unitText(h.quantity, h.unit)}${m === null ? '' : ` · ${money(m, h.price.currency)}`}` };
            })
          : [{ label: description.trim(), value: `${TYPE_LABEL[type]} · ${otherMinor ? money(otherMinor, amount.currency) : ''}` }]}
        usd={usd} khr={khr} paid={paid} photos={photos}
        onEdit={() => setReview(false)} onConfirm={() => void save()} saving={saving}
      />
    );
  }

  return (
    <Phone title={T('បានទិញ', 'Bought')} sub={`${me.name ?? ''} · ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`} onBack={onBack}
      footer={<Btn tone={mode === 'market' ? 'green' : 'black'} className="w-full" onClick={() => {
        const p = check();
        if (p) toast.error(p);
        else if (!(mode === 'market' && nextQuestion(lines, true))) setReview(true);
      }}>{T('ពិនិត្យ', 'Review')}</Btn>}>
      <Segment value={mode} onChange={setMode} options={[{ value: 'market', label: T('ផ្សារ', 'Market') }, { value: 'other', label: T('ផ្សេង', 'Other') }]} />

      {mode === 'market' ? (
        <>
          <MicCard prompt={T('និយាយមុខទំនិញ ចំនួន តម្លៃ', 'Say item, amount, price')} example="“beef 2 kg 40,000 … lime 50 pieces 5,000 … ice 2 dollars”" onText={market.addText} onAdded={() => setAsking(true)} />
          {question && (
            <AskSheet key={`${question.h.key}-${question.ask}`} question={question}
              units={question.h.item ? unitsFor(question.h.item.base_unit, Boolean(question.h.item.pack_size)) : ['each', 'kg', 'g', 'l', 'ml']}
              onAnswer={(change, choose) => (choose ? market.choose(question.h, choose) : market.patch(question.h.key, change))} />
          )}
          {pickingVendor ? (
            <VendorPicker canAdd={false} onNew={() => {}} onPick={(v) => { setVendor(v); setPickingVendor(false); }} onCancel={() => setPickingVendor(false)} />
          ) : (
            <div className="flex items-center justify-between px-1 text-sm">
              <span>{T('ពី', 'From')}: <b>{vendor?.name ?? T('ផ្សារ', 'Market')}</b></span>
              <button type="button" className="underline" onClick={() => (vendor ? setVendor(null) : setPickingVendor(true))}>{vendor ? T('ត្រឡប់ទៅផ្សារ', 'Back to Market') : T('មិនមែនផ្សារ?', 'Not the market?')}</button>
            </div>
          )}
          {market.heard.length > 0 && <Label>{T('បានឮ', 'Heard')}</Label>}
          {lines.map((h) => (
            <HeardCard key={h.key} h={h} showPrice open={openKey === h.key} onOpen={() => setOpenKey(openKey === h.key ? null : h.key)}
              onChoose={(item) => market.choose(h, item)} onPatch={(c) => market.patch(h.key, c)} onRemove={() => market.remove(h.key)} />
          ))}
          {ignored.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {ignored.map((h) => <button key={h.key} type="button" onClick={() => market.remove(h.key)} className="rounded-full bg-neutral-200 px-3 py-1 text-xs text-neutral-600">“{h.said}” ×</button>)}
            </div>
          )}
                    <ItemSearch placeholder={T('ឬបន្ថែមតាមឈ្មោះ', 'Or add an item by name…')} onPick={(item) => { market.addItem(item); setAsking(true); }} />
          {(totals.usd > 0 || totals.khr > 0) && (
            <Card className="flex items-baseline justify-between"><span className="font-semibold">{T('សរុប', 'Total')}</span><span className="text-2xl font-bold">{totalsText(totals.usd, totals.khr)}</span></Card>
          )}
          <PhotoBoxes photos={photos} onChange={setPhotos} slots={[{ kind: 'items', label: T('រូបទំនិញ', 'Photo of the items') }, { kind: 'receipt', label: T('រូបវិក្កយបត្រ', 'Photo of receipt') }]} />
                  </>
      ) : (
        <>
          <MicCard single prompt={T('និយាយជាអ្វី និងតម្លៃ', 'Say what it is and the price')} example="“wifi USB adapter, 15 dollars”" onText={hearOther} />
          <Card tone={description ? 'green' : 'plain'} className="space-y-2">
            <input className={inputClass} placeholder={T('ជាអ្វី?', 'What was it?')} value={description}
              onChange={(e) => { setDescription(e.target.value); if (!typeManual) setType(guessExpenseType(e.target.value)); }} />
            <MoneyInput value={amount} onChange={setAmount} placeholder={T('តម្លៃ', 'Price')} />
            <div className="flex items-center gap-2 text-sm">
              <span>{T('ប្រភេទ', 'Type')}:</span>
              <span className="rounded-full bg-neutral-900 px-3 py-1.5 font-semibold text-white">{TYPE_LABEL[type]}</span>
              <button type="button" className="rounded-full border px-3 py-1.5 font-semibold" onClick={() => setChangingType(!changingType)}>{T('ប្តូរ', 'Change')}</button>
            </div>
            {changingType && (
              <Pills value={type} onChange={(t) => { setType(t); setTypeManual(true); setChangingType(false); }} options={EXPENSE_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))} />
            )}
                      </Card>
          <PhotoBoxes photos={photos} onChange={setPhotos} slots={[{ kind: 'receipt', label: T('ថតរូប', 'Take photo (item or receipt)') }]} />
        </>
      )}

      <PaidWith value={paid} onChange={setPaid} till={me.till} />
      {paid === 'till' && <p className="px-1 text-xs text-neutral-500">{T('បញ្ចូលតែអ្វីដែលបានចំណាយ', 'Took cash before going? Enter only what you spent.')}</p>}
      <p className="px-1 text-center text-xs text-neutral-400">{whoText(me.name, me.role)}</p>
    </Phone>
  );
}
