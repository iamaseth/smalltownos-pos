'use client';

/**
 * Market: someone went out with cash and came back. One receipt = one ticket:
 * Market (goes into stock), Staff food, or Other (wifi, repairs). Say what it was and the price,
 * one photo of the receipt (needed for Other), then the cashier types their PIN and the money comes
 * out of the open shift. Paid by the owner or bank: Save, no till money moves.
 */
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { parseSpokenLine } from '@shared/purchasing';
import {
  Btn, Card, ItemSearch, Label, MoneyInput, Phone, PhotoBoxes, Segment, T,
  emptyMoney, errorText, inputClass, money, moneyMinor, photosForSave, timeText, totalsText, unitsFor,
  type Me, type MoneyValue, type Photo,
} from './common';
import { AskSheet, MicCard, heardName, nextQuestion, useHeard } from './Voice';
import { HeardCard } from './MarketOther';
import type { OrderSummary } from './Orders';

type TicketType = 'market' | 'staff' | 'other';

/** Today's tickets, then + New ticket. */
export function MarketTickets({ me, onBack }: { me: Me; onBack: () => void }) {
  const [list, setList] = useState<OrderSummary[] | null>(null);
  const [making, setMaking] = useState(false);
  const load = useCallback(() => {
    api.get('/purchasing/orders', { params: { status: 'received', limit: 60 } })
      .then(({ data }) => {
        const today = new Date().toDateString();
        setList((data.orders as OrderSummary[]).filter((o) => (o.kind === 'market' || o.kind === 'other')
          && new Date(`${String(o.received_at ?? o.created_at).replace(' ', 'T')}Z`).toDateString() === today));
      })
      .catch(() => setList([]));
  }, []);
  useEffect(() => { load(); }, [load]);

  if (making) return <TicketForm me={me} onDone={() => { setMaking(false); load(); }} onBack={() => setMaking(false)} />;
  return (
    <Phone title={T('ចំណាយពីថតលុយ', 'Paid from the drawer')} sub={T('ផ្សារ ទឹកកក និងរបស់តូចៗ ទិញដោយលុយពីថត', 'Market, ice, small buys with till cash')} onBack={onBack}
      footer={<Btn tone="black" className="w-full text-lg" onClick={() => setMaking(true)}>+ {T('សំបុត្រថ្មី', 'New ticket')}</Btn>}>
      <Label>{T('ថ្ងៃនេះ', 'Today')}</Label>
      {list === null && <p className="text-neutral-500">…</p>}
      {list !== null && list.length === 0 && <Card><p className="text-neutral-500">{T('មិនទាន់មាន ចុច + សំបុត្រថ្មី ពេលត្រឡប់មកវិញ', 'Nothing yet. Tap + New ticket when you are back.')}</p></Card>}
      {list?.map((o) => (
        <Card key={o.id} className="flex items-center justify-between gap-2">
          <span className="min-w-0">
            <span className="block font-semibold">{o.kind === 'market' ? T('ផ្សារ', 'Market') : (o.items_summary ?? T('ផ្សេង', 'Other'))}</span>
            <span className="block truncate text-xs text-neutral-500">{o.kind === 'market' ? o.items_summary : ''}{o.kind === 'market' ? ' · ' : ''}{o.created_by_name ?? ''} · {timeText(o.received_at)}</span>
          </span>
          <span className="shrink-0 text-right">
            <span className="block font-bold">{totalsText(o.total_usd_cents, o.total_khr_riel)}</span>
            <span className="block text-xs text-neutral-500">{o.paid_with === 'till' ? T('ពីថត', 'from till') : T('ម្ចាស់ / ធនាគារ', 'owner / bank')}</span>
          </span>
        </Card>
      ))}
    </Phone>
  );
}

function TicketForm({ me, onDone, onBack }: { me: Me; onDone: () => void; onBack: () => void }) {
  const [type, setType] = useState<TicketType>('market');
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [openKey, setOpenKey] = useState<number | null>(null);
  const [asking, setAsking] = useState(false);
  const market = useHeard(true, [], { ai: Boolean(me.ai), withPrice: true });
  const [total, setTotal] = useState<MoneyValue>(emptyMoney());
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState<MoneyValue>(emptyMoney());
  const [pinStage, setPinStage] = useState(false);
  const [pin, setPin] = useState('');
  const [pinMsg, setPinMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const lines = market.heard.filter((h) => h.state !== 'ignored');
  const sums = lines.reduce((t, h) => {
    const m = moneyMinor(h.price);
    if (m === null) return t;
    return h.price.currency === 'USD' ? { ...t, usd: t.usd + m } : { ...t, khr: t.khr + m };
  }, { usd: 0, khr: 0 });
  const totalMinor = moneyMinor(total);
  const amountMinor = moneyMinor(amount);
  const shown = type === 'market'
    ? (sums.usd || sums.khr ? totalsText(sums.usd, sums.khr) : totalMinor !== null ? money(totalMinor, total.currency) : '')
    : amountMinor !== null ? money(amountMinor, amount.currency) : '';
  const question = type === 'market' && asking ? nextQuestion(lines, true) : null;

  const hearOne = (text: string) => {
    const p = parseSpokenLine(text);
    setDescription(p.name || text.trim());
    if (p.priceMinor !== null && p.currency) setAmount({ text: p.currency === 'USD' ? (p.priceMinor / 100).toFixed(2) : String(p.priceMinor), currency: p.currency, manual: true });
  };

  const problem = (): string | null => {
    if (type === 'market') {
      if (lines.length === 0) return T('និយាយអ្វីដែលបានទិញ', 'Say what you bought');
      if (nextQuestion(lines, true)) { setAsking(true); return T('ឆ្លើយសំណួរ', 'Answer the question first'); }
      for (const h of lines) {
        if (h.state === 'looking') return T('រង់ចាំបន្តិច', 'Wait a moment');
        if (h.state === 'which') return `${h.parsed.name}: ${T('មួយណា?', 'which one?')}`;
        if (!(Number(h.quantity) > 0)) return `${heardName(h)}: ${T('ប៉ុន្មាន?', 'how much?')}`;
      }
      if (!sums.usd && !sums.khr && totalMinor === null) return T('និយាយតម្លៃ ឬសរុបវិក្កយបត្រ', 'Say the prices, or the total of the receipt');
    } else {
      if (type === 'other' && !description.trim()) return T('ជាអ្វី?', 'What was it?');
      if (amountMinor === null) return T('ប៉ុន្មាន?', 'How much was it?');
    }
    if (type === 'other' && photos.length === 0) return T('ថតរូបវិក្កយបត្រ', 'Take a photo of the receipt');
    return null;
  };

  const body = async (paidWith: 'till' | 'other', pinValue?: string) => {
    const photoBody = await photosForSave(photos, setPhotos);
    if (type === 'market') {
      const withPrices = lines.some((h) => moneyMinor(h.price) !== null);
      return {
        type, paid_with: paidWith, pin: pinValue, photos: photoBody,
        lines: lines.map((h) => ({
          ...(h.item ? { supply_id: h.item.id } : { new_item: { name: heardName(h), unit: h.unit === 'pack' ? 'each' : h.unit } }),
          quantity: Number(h.quantity), unit: h.unit,
          ...(moneyMinor(h.price) === null ? {} : { price_minor: moneyMinor(h.price), currency: h.price.currency }),
        })),
        ...(withPrices || totalMinor === null ? {} : { total_minor: totalMinor, currency: total.currency }),
      };
    }
    return { type, paid_with: paidWith, pin: pinValue, photos: photoBody, description: description.trim(), total_minor: amountMinor, currency: amount.currency };
  };

  const save = (paidWith: 'till' | 'other', pinValue?: string) => {
    setSaving(true);
    body(paidWith, pinValue)
      .then((b) => api.post('/purchasing/ticket', b))
      .then(() => { toast.success(T('បានរក្សាទុក', 'Saved')); onDone(); })
      .catch((error) => {
        const msg = errorText(error, 'Could not save. Try again.');
        if (pinValue) { setPin(''); setPinMsg(msg); } else toast.error(msg);
      })
      .finally(() => setSaving(false));
  };
  const tryPay = (paidWith: 'till' | 'other') => {
    const p = problem();
    if (p) { toast.error(p); return; }
    if (paidWith === 'other') save('other');
    else { setPin(''); setPinMsg(null); setPinStage(true); }
  };

  if (pinStage) {
    const press = (d: string) => {
      if (saving) return;
      const next = (pin + d).slice(0, 4);
      setPin(next);
      if (next.length === 4) save('till', next);
    };
    return (
      <Phone title={T('អ្នកគិតលុយ', 'Cashier')} sub={T('វាយលេខសម្ងាត់របស់អ្នក', 'type your PIN')} onBack={() => setPinStage(false)}>
        <Card tone="yellow"><p className="font-semibold">{T('ប្រាក់ចេញពីថតប្រាក់', 'Cash out of the till')}: {shown}</p><p className="text-sm">{T('វានឹងចូលក្នុងវេនបច្ចុប្បន្ន', 'It goes into the open shift, under your name.')}</p></Card>
        {pinMsg && <Card tone="red"><p className="font-semibold">{pinMsg}</p></Card>}
        <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
        <div className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">{d}</button>)}
          <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">{T('លុប', 'Clear')}</button>
          <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">0</button>
          <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">⌫</button>
        </div>
      </Phone>
    );
  }

  return (
    <Phone title={T('សំបុត្រ', 'Ticket')} sub={T('វិក្កយបត្រមួយ = សំបុត្រមួយ', 'One receipt = one ticket')} onBack={onBack}
      footer={(
        <div className="space-y-2">
          <Btn tone="black" className="w-full text-lg" disabled={saving} onClick={() => tryPay('till')}>{T('បង់ពីថតប្រាក់ · លេខសម្ងាត់', 'Paid from the till · PIN')}{shown ? ` · ${shown}` : ''}</Btn>
          <button type="button" disabled={saving} onClick={() => tryPay('other')} className="block w-full text-center text-sm underline">{T('ម្ចាស់ ឬធនាគារបានបង់', 'Paid by owner / bank')}</button>
        </div>
      )}>
      <Segment value={type} onChange={(v) => setType(v)} options={[
        { value: 'market', label: T('ផ្សារ', 'Market') },
        { value: 'staff', label: T('អាហារបុគ្គលិក', 'Staff food') },
        { value: 'other', label: T('ផ្សេង', 'Other') },
      ]} />

      {type === 'market' ? (
        <>
          <MicCard prompt={T('និយាយមុខទំនិញ ចំនួន តម្លៃ', 'Say item, amount, price')} example="“beef 2 kg 48,000 … tomato 3 kg 12,000”" onText={market.addText} onAdded={() => setAsking(true)} />
          {question && (
            <AskSheet key={`${question.h.key}-${question.ask}`} question={question}
              units={question.h.item ? unitsFor(question.h.item.base_unit, Boolean(question.h.item.pack_size)) : ['each', 'kg', 'g', 'l', 'ml']}
              onAnswer={(change, choose) => (choose ? market.choose(question.h, choose) : market.patch(question.h.key, change))} />
          )}
          {lines.map((h) => (
            <HeardCard key={h.key} h={h} showPrice open={openKey === h.key} onOpen={() => setOpenKey(openKey === h.key ? null : h.key)}
              onChoose={(item) => market.choose(h, item)} onPatch={(c) => market.patch(h.key, c)} onRemove={() => market.remove(h.key)} />
          ))}
          <ItemSearch placeholder={T('ឬបន្ថែមតាមឈ្មោះ', 'Or add an item by name…')} onPick={(item) => { market.addItem(item); setAsking(true); }} />
          {lines.length > 0 && !sums.usd && !sums.khr && (
            <>
              <p className="px-1 text-sm font-semibold">{T('គ្មានតម្លៃមួយៗ? សរុបវិក្កយបត្រ', 'No price per item? The receipt total')}</p>
              <MoneyInput big value={total} onChange={setTotal} placeholder={T('សរុប', 'Total')} />
            </>
          )}
        </>
      ) : (
        <>
          <MicCard single prompt={T('និយាយជាអ្វី និងតម្លៃ', 'Say what it is and the price')} example={type === 'staff' ? '“lunch for six, twenty thousand”' : '“wifi router, 25 dollars”'} onText={hearOne} />
          <Card className="space-y-2">
            <input className={inputClass} placeholder={type === 'staff' ? T('ឧ. អាហារថ្ងៃត្រង់', 'e.g. lunch for 6') : T('ជាអ្វី?', 'What was it?')} value={description} onChange={(e) => setDescription(e.target.value)} />
            <MoneyInput big value={amount} onChange={setAmount} placeholder={T('តម្លៃ', 'Price')} />
          </Card>
        </>
      )}

      <Label>{type === 'other' ? T('រូបវិក្កយបត្រ (ត្រូវការ)', 'Receipt photo (needed)') : T('រូបវិក្កយបត្រ (បើមាន)', 'Receipt photo (if there is one)')}</Label>
      <PhotoBoxes photos={photos} onChange={setPhotos} slots={[{ kind: 'receipt', label: T('ថតរូបវិក្កយបត្រ', 'Take photo of the receipt') }]} />
    </Phone>
  );
}
