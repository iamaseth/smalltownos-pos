'use client';

/**
 * BackStreet purchase list: one list a day, a simple view for each job.
 * KitchenList: Khmer first, only their own lines, − / +, the mic, and Done. Nothing else on the screen.
 * ManagerList: everyone's lines by vendor, new words to tidy, move a line to another vendor, Send.
 */
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, ChevronDown, Minus, Plus, Send, Store } from 'lucide-react';
import api from '@/lib/api';
import { Btn, Card, ItemSearch, Label, Phone, VendorPicker, bigName, errorText, smallName, timeText, tr, type Item, type Lang, type Me, type Vendor } from './common';
import { MicCard, heardName, useHeard } from './Voice';
import { PhotoThumb } from './ItemPhoto';
import { BarToOrder, Count, OnHand } from './Count';
import { OrderCard, openTelegram, type OrderSummary } from './Orders';

type Area = 'kitchen' | 'bar';

export interface ListLine {
  id: number; area: Area; supply_id: string | null; name: string; name_km: string | null; said: string | null; is_new: boolean;
  quantity: number; unit: string; step: number; source: 'pos' | 'staff'; photo: string | null; sent: boolean;
  added_by_name: string | null; vendor_key: string; vendor_name: string; vendor_choice: string | null; usual_vendor_name: string | null;
  /** What the menu used on the list's days, and which dishes. */
  used: number | null; used_by: Array<{ name: string; sold: number; used: number }>;
  ordered_at: string | null; edited: boolean;
  group: ItemGroup;
  /** Ticked: order it today. Not ticked: it stays on the list and adds up with new sales. */
  picked: boolean;
  /** Used before today (not ordered yet then). */
  used_before: number | null;
}
type ItemGroup = 'meat' | 'veg' | 'bread' | 'dairy' | 'dry' | 'sauce' | 'drinks' | 'other';
const GROUPS: Array<[ItemGroup, string, string]> = [
  ['meat', 'សាច់ និងគ្រឿងសមុទ្រ', 'Meat & seafood'], ['veg', 'បន្លែ និងផ្លែឈើ', 'Vegetables & fruit'], ['bread', 'នំបុ័ង', 'Breads'],
  ['dairy', 'ពង ទឹកដោះគោ ឈីស', 'Eggs & dairy'], ['dry', 'អង្ករ ម្សៅ គ្រឿងទេស', 'Dry goods & spices'], ['sauce', 'ទឹកជ្រលក់', 'Sauces & condiments'],
  ['drinks', 'ភេសជ្ជៈ', 'Drinks'], ['other', 'ផ្សេងៗ', 'Other'],
];
interface AreaListData {
  date: string; area: Area; cutoff: string; done_at: string | null; done_by_name: string | null; lines: ListLine[];
  /** Sales are counted from here (the last order) to now. */
  since: string; first: boolean;
}
interface ManagerData {
  date: string; cutoff: string; to_send: number; new_count: number;
  areas: Array<{ area: Area; since: string; opened: boolean; done_at: string | null; done_by_name: string | null }>;
  groups: Array<{ key: string; name: string; lines: ListLine[] }>;
  sent_orders: Array<{ id: number; number: string; vendor_name: string; status: string }>;
  /** Kitchen and bar did not tick these: they wait for another day. */
  not_ordered?: ListLine[];
}

const AREA = { kitchen: { km: 'ផ្ទះបាយ', en: 'Kitchen' }, bar: { km: 'បារ', en: 'Bar' } } as const;
const KM_DIGITS = '០១២៣៤៥៦៧៨៩';
const kmNumber = (n: number) => String(n).replace(/\d/g, (d) => KM_DIGITS[Number(d)]);
const unitShort = (unit: string) => (unit === 'each' ? '' : unit === 'pack' ? 'pk' : unit);
const amountText = (q: number, unit: string) => `${Math.round(q * 1000) / 1000}${unitShort(unit) ? ` ${unitShort(unit)}` : ''}`;
const soldText = (n: number) => String(Math.round(n * 100) / 100);
const cutoffText = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
};

function RoundBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}
      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#C1C8C2] bg-white text-[#1B4332] active:scale-95">{children}</button>
  );
}

/** The dishes that used an item, most sold first. */
function DishList({ dishes }: { dishes: Array<{ name: string; sold: number }> }) {
  return (
    <ul className="mt-2 space-y-1 rounded-xl bg-[#F3F4F1] px-3 py-2">
      {[...dishes].sort((x, y) => y.sold - x.sold).map((d) => (
        <li key={d.name} className="flex justify-between gap-3 text-base text-[#1A1C1A]"><span className="min-w-0 truncate">{d.name}</span><span className="font-bold">{soldText(d.sold)}</span></li>
      ))}
    </ul>
  );
}

/** − amount + in one pill. */
function Stepper({ line, onChange, plus }: { line: ListLine; onChange: (q: number) => void; plus?: boolean }) {
  const w = plus ? 'min-w-[2.75rem]' : 'min-w-[3.25rem]';
  return (
    <div className="flex shrink-0 items-center rounded-full border border-[#C1C8C2] bg-[#F3F4F1] p-0.5">
      <RoundBtn label="Less" onClick={() => onChange(Math.max(0, Math.round((line.quantity - line.step) * 1000) / 1000))}><Minus className="size-5" /></RoundBtn>
      <span className={`${w} text-center text-base font-bold`}>{plus ? '+' : ''}{amountText(line.quantity, line.unit)}</span>
      <RoundBtn label="More" onClick={() => onChange(Math.round((line.quantity + line.step) * 1000) / 1000)}><Plus className="size-5" /></RoundBtn>
    </div>
  );
}

/** Ordering: one line. Tap the name to move or tidy it; the arrow shows the dishes. */
function LineRow({ line, onChange, showArea, onOpen, lang }: { line: ListLine; onChange?: (q: number) => void; showArea?: boolean; onOpen?: () => void; lang?: Lang }) {
  const [open, setOpen] = useState(false);
  const big = bigName(lang, line.name, line.name_km);
  const small = smallName(lang, line.name, line.name_km);
  const dishes = line.used_by.filter((d) => d.sold > 0);
  const body = (
    <div className="min-w-0 flex-1">
      <p className="line-clamp-2 break-words text-lg font-semibold leading-snug text-[#1A1C1A]">{big}</p>
      <p className="line-clamp-1 text-sm text-[#414844]">
        {[small, showArea ? (lang === 'en' ? AREA[line.area].en : AREA[line.area].km) : null, showArea && line.added_by_name ? line.added_by_name : null].filter(Boolean).join(' · ')}
      </p>
      {line.is_new && <p className="text-sm font-semibold text-violet-700">{tr(lang, 'ថ្មី', 'new')}{onOpen ? ` · ${tr(lang, 'ចុចដើម្បីរៀបចំ', 'tap to tidy')}` : ''}</p>}
      {line.sent && <p className="text-sm font-semibold text-[#1B4332]">{tr(lang, 'បានផ្ញើ', 'sent')}</p>}
    </div>
  );
  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-2">
        {line.photo && <PhotoThumb src={line.photo} size={44} />}
        {onOpen ? <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">{body}</button> : body}
        {onChange && !line.sent ? <Stepper line={line} onChange={onChange} /> : <span className="text-lg font-bold">{amountText(line.quantity, line.unit)}</span>}
      </div>
      {dishes.length > 0 && (
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="mt-1 flex items-center gap-1 text-sm font-semibold text-[#1B4332]">
          {tr(lang, 'បានប្រើ', 'Used')} {amountText(line.used ?? 0, line.unit)} · {dishes.length} {tr(lang, 'មុខម្ហូប', dishes.length === 1 ? 'dish' : 'dishes')}
          <ChevronDown className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      )}
      {open && <DishList dishes={dishes} />}
    </div>
  );
}

/** Khmer only in Khmer mode (the kitchen reads one language); English after EN. */
const one = (lang: Lang | undefined, km: string, en: string) => (lang === 'en' ? en : km);

/** One item on the kitchen list: what is already ordered (✓) and the extra still to send, side by side. */
interface KitchenItem { key: string; name: string; name_km: string | null; is_new: boolean; unit: string; ordered: number; ordered_at: string | null; sentLine: ListLine | null; open: ListLine | null }

function kitchenItems(lines: ListLine[]): KitchenItem[] {
  const map = new Map<string, KitchenItem>();
  for (const l of lines) {
    const key = l.supply_id ? `s${l.supply_id}` : `l${l.id}`;
    const it = map.get(key) ?? { key, name: l.name, name_km: l.name_km, is_new: l.is_new, unit: l.unit, ordered: 0, ordered_at: null, sentLine: null, open: null };
    if (l.sent) {
      it.ordered = Math.round((it.ordered + l.quantity) * 1000) / 1000;
      if (l.ordered_at && (!it.ordered_at || l.ordered_at > it.ordered_at)) it.ordered_at = l.ordered_at;
      it.sentLine = it.sentLine ?? l;
    } else if (!it.open) it.open = l;
    else { map.set(`l${l.id}`, { key: `l${l.id}`, name: l.name, name_km: l.name_km, is_new: l.is_new, unit: l.unit, ordered: 0, ordered_at: null, sentLine: null, open: l }); continue; }
    map.set(key, it);
  }
  return [...map.values()];
}

/**
 * Kitchen: one row per item. ✓ amount = already ordered (on its way); the pill next to it = the extra to send.
 * Nothing extra: ✓ and + only. Tap the name to see the dishes sold.
 */
function KitchenRow({ item, onChange, onMore, onPick, lang, waiting, carried }: { item: KitchenItem; onChange: (line: ListLine, q: number) => void; onMore: () => void; onPick: (line: ListLine, picked: boolean) => void; lang?: Lang; waiting: boolean; carried?: boolean }) {
  const [open, setOpen] = useState(false);
  const line = item.open;
  const dishes = (line ?? item.sentLine)?.used_by.filter((d) => d.sold > 0) ?? [];
  const extra = line?.quantity ?? 0;
  const before = line?.used_before ?? 0;
  const today = Math.max(0, Math.round(((line?.used ?? 0) - before) * 1000) / 1000);
  return (
    <div className="px-4 py-3">
      <div className="flex items-center gap-2">
        {line && (
          <button type="button" role="checkbox" aria-checked={line.picked} aria-label={one(lang, 'បញ្ជាទិញថ្ងៃនេះ', 'Order today')} disabled={waiting && line.picked}
            onClick={() => onPick(line, !line.picked)}
            className={`flex size-9 shrink-0 items-center justify-center rounded-lg border-2 active:scale-95 ${line.picked ? 'border-[#1B4332] bg-[#1B4332] text-white' : 'border-[#8A938C] bg-white text-transparent'}`}>
            <Check className="size-6" strokeWidth={3} />
          </button>
        )}
        <button type="button" onClick={() => dishes.length > 0 && setOpen(!open)} aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 text-left">
          <span className="line-clamp-2 min-w-0 text-[17px] font-semibold leading-snug text-[#1A1C1A]">
            {lang === 'en' ? item.name : (item.name_km || item.name)}
            {item.is_new && <span className="ms-2 text-xs font-semibold text-violet-700">{one(lang, 'ថ្មី', 'new')}</span>}
          </span>
          {dishes.length > 0 && <ChevronDown className={`size-5 shrink-0 text-[#414844] transition-transform ${open ? 'rotate-180' : ''}`} />}
        </button>
        {item.ordered > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-base font-bold text-[#414844]">
            <span className="flex size-6 items-center justify-center rounded-full bg-[#1B4332] text-white"><Check className="size-4" /></span>
            {amountText(item.ordered, item.unit)}
          </span>
        )}
        {line && !waiting && <Stepper line={line} plus={item.ordered > 0} onChange={(q) => onChange(line, q)} />}
        {line && waiting && <span className="shrink-0 rounded-full bg-[#F3F4F1] px-3 py-2 text-base font-bold text-[#414844]">{item.ordered > 0 ? '+' : ''}{amountText(extra, item.unit)}</span>}
        {!line && item.ordered > 0 && <RoundBtn label="More" onClick={onMore}><Plus className="size-5" /></RoundBtn>}
      </div>
      {carried && line && before > 0 && (
        <p className="ms-11 mt-0.5 text-sm text-amber-900">
          {today > 0
            ? one(lang, `${amountText(before, item.unit)} មុន + ${amountText(today, item.unit)} ថ្មី`, `${amountText(before, item.unit)} earlier + ${amountText(today, item.unit)} new`)
            : one(lang, `${amountText(before, item.unit)} មុន · គ្មានការលក់ថ្មី`, `${amountText(before, item.unit)} earlier · no new sales`)}
        </p>
      )}
      {open && <DishList dishes={dishes} />}
    </div>
  );
}

/** First time only: kitchen or bar. Kept on the server for this person. */
function AreaPick({ onPicked, right, lang }: { onPicked: () => void; right?: React.ReactNode; lang?: Lang }) {
  const pick = (area: Area) => {
    api.post('/purchasing/list/area', { area }).then(onPicked).catch((error) => toast.error(errorText(error, 'Could not save')));
  };
  return (
    <Phone title={lang === 'en' ? 'AI list' : 'ត្រូវទិញ'} sub={tr(lang, 'ជ្រើសរើសម្តង', 'choose once')} right={right}>
      {(['kitchen', 'bar'] as Area[]).map((a) => (
        <button key={a} type="button" onClick={() => pick(a)} className="flex min-h-28 w-full flex-col items-center justify-center rounded-2xl border border-[#C1C8C2] bg-white text-center active:scale-[0.99]">
          <span className="text-3xl font-bold">{lang === 'en' ? AREA[a].en : AREA[a].km}</span>
          {lang !== 'en' && <span className="text-base text-neutral-500">{AREA[a].en}</span>}
        </button>
      ))}
    </Phone>
  );
}

/** Kitchen / bar: what we need. − / +, the mic, Done. */
export function KitchenList({ me, area, onBack, right, afterDone }: { me: Me; area?: Area; onBack?: () => void; right?: React.ReactNode; afterDone?: () => void }) {
  const [data, setData] = useState<AreaListData | null>(null);
  const [needsArea, setNeedsArea] = useState(false);
  const [adding, setAdding] = useState(false);
  const [barTab, setBarTab] = useState<'list' | 'onhand' | 'count'>('list');
  /** Groups the kitchen folded away (tap the heading). */
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const voice = useHeard(true, [], { ai: Boolean(me.ai) });

  const load = useCallback(() => {
    api.get('/purchasing/list', { params: area ? { area } : {} })
      .then(({ data: d }) => { if (d.needs_area) setNeedsArea(true); else { setNeedsArea(false); setData(d); } })
      .catch((error) => toast.error(errorText(error, 'Could not open the list')));
  }, [area]);
  useEffect(() => { load(); }, [load]);

  const lang = me.lang;
  if (needsArea) return <AreaPick onPicked={load} right={right} lang={lang} />;
  if (!data) return <Phone title={lang === 'en' ? 'AI list' : 'ត្រូវទិញ'} onBack={onBack}><p className="text-neutral-500">…</p></Phone>;

  const change = (line: ListLine, quantity: number) => {
    setData((d) => (d ? { ...d, done_at: null, lines: quantity === 0 ? d.lines.filter((l) => l.id !== line.id) : d.lines.map((l) => (l.id === line.id ? { ...l, quantity } : l)) } : d));
    api.put(`/purchasing/list/lines/${line.id}`, { quantity })
      .then(() => { if (quantity > 0 && !line.picked) pick(line, true); })
      .catch((error) => { toast.error(errorText(error, 'Could not change it')); load(); });
  };

  /** Tick = order today. Untick = keep it for another day (it adds up with new sales). */
  const pick = (line: ListLine, picked: boolean) => {
    setData((d) => (d ? { ...d, done_at: null, lines: d.lines.map((l) => (l.id === line.id ? { ...l, picked } : l)) } : d));
    api.put(`/purchasing/list/lines/${line.id}/pick`, { picked })
      .catch((error) => { toast.error(errorText(error, 'Could not change it')); load(); });
  };
  const pickAll = (picked: boolean) => {
    api.post('/purchasing/list/pick-all', { area: data.area, picked })
      .then(({ data: d }) => setData(d)).catch((error) => toast.error(errorText(error, 'Could not change it')));
  };

  const heard = voice.heard.filter((h) => h.state === 'matched' || h.state === 'new');
  const which = voice.heard.find((h) => h.state === 'which');
  const addHeard = () => {
    if (which) { toast.error(tr(lang, 'ជ្រើសរើស', 'pick one first')); return; }
    if (heard.length === 0) return;
    setAdding(true);
    const lines = heard.map((h) => ({
      ...(h.item ? { supply_id: h.item.id } : { said: heardName(h) }),
      quantity: Number(h.quantity) > 0 ? Number(h.quantity) : 1, unit: h.unit,
    }));
    api.post('/purchasing/list/lines', { area: data.area, lines })
      .then(({ data: d }) => { setData(d); voice.heard.forEach((h) => voice.remove(h.key)); toast.success(lang === 'en' ? `Added ${lines.length}` : `បានបញ្ចូល ${kmNumber(lines.length)} · added ${lines.length}`); })
      .catch((error) => toast.error(errorText(error, 'Could not add')))
      .finally(() => setAdding(false));
  };
  const addItem = (item: Item) => {
    api.post('/purchasing/list/lines', { area: data.area, lines: [{ supply_id: item.id, quantity: 1 }] })
      .then(({ data: d }) => setData(d)).catch((error) => toast.error(errorText(error, 'Could not add')));
  };
  /** Already sent, but more is needed: a new line for the extra (one step to start). */
  const more = (line: ListLine) => {
    if (!line.supply_id) return;
    api.post('/purchasing/list/lines', { area: data.area, lines: [{ supply_id: line.supply_id, quantity: line.step, unit: line.unit }] })
      .then(({ data: d }) => setData(d)).catch((error) => toast.error(errorText(error, 'Could not add')));
  };
  const done = () => {
    api.post('/purchasing/list/done', { area: data.area })
      .then(() => { toast.success(one(lang, 'បានផ្ញើទៅ Ly', 'Sent to the manager')); load(); if (afterDone) window.setTimeout(afterDone, 1500); })
      .catch((error) => toast.error(errorText(error, 'Could not save')));
  };

  // Bar: To order (this list) · On hand · Count.
  const barTabs = data.area === 'bar' ? (
    <div className="grid grid-cols-3 gap-1 rounded-full border border-[#C1C8C2] bg-[#EEEEEB] p-1">
      {([['list', tr(lang, 'ត្រូវទិញ', 'To order')], ['onhand', tr(lang, 'មានក្នុងស្តុក', 'On hand')], ['count', tr(lang, 'រាប់', 'Count')]] as const).map(([v, label]) => (
        <button key={v} type="button" onClick={() => setBarTab(v)}
          className={`min-h-11 rounded-full text-sm font-semibold ${barTab === v ? 'bg-[#1B4332] text-white' : 'text-[#414844]'}`}>{label}</button>
      ))}
    </div>
  ) : null;
  if (data.area === 'bar' && barTab !== 'list') {
    return (
      <Phone title={one(lang, 'បារ', 'Bar')} onBack={onBack} right={right}>
        {barTabs}
        {barTab === 'onhand' ? <OnHand area="bar" lang={lang} canSetLevels={Boolean(me.can_manage_vendors)} /> : <Count area="bar" lang={lang} />}
      </Phone>
    );
  }

  const open = data.lines.filter((l) => !l.sent);
  const ticked = open.filter((l) => l.picked);
  /** Not ticked when the list was last sent: shown at the bottom, in yellow, with what came before and what today added. */
  const isCarried = (l: ListLine) => !l.sent && !l.is_new && (l.used_before ?? 0) > 0;
  const carried = kitchenItems(data.lines.filter(isCarried));
  const sentOnly = (it: KitchenItem) => !it.open;
  // Grouped by kind of thing (meat, vegetables, breads…). The supplier is Ly's job, not the kitchen's.
  const topLines = data.lines.filter((l) => !isCarried(l));
  const all = [
    ...(topLines.some((l) => l.is_new) ? [{ key: 'new', name: one(lang, 'ពាក្យថ្មី', 'New words'), lines: topLines.filter((l) => l.is_new) }] : []),
    ...GROUPS.map(([g, km, en]) => ({ key: g, name: one(lang, km, en), lines: topLines.filter((l) => !l.is_new && (l.group ?? 'other') === g) })),
  ].map((g) => ({ ...g, items: kitchenItems(g.lines) }));
  // Sent already today, nothing more to add: greyed at the very bottom.
  const groups = all.map((g) => ({ ...g, items: g.items.filter((it) => !sentOnly(it)) })).filter((g) => g.items.length > 0);
  const sentItems = all.flatMap((g) => g.items.filter(sentOnly));
  const row = (item: KitchenItem, isCarry?: boolean) => (
    <KitchenRow key={item.key} item={item} lang={lang} waiting={Boolean(data.done_at)} carried={isCarry} onChange={change} onPick={pick} onMore={() => item.sentLine && more(item.sentLine)} />
  );
  return (
    <Phone title={data.area === 'bar' ? one(lang, 'បារ', 'Bar') : one(lang, 'បញ្ជីទិញ', 'AI list')} onBack={onBack} right={right}
      footer={open.length === 0
        ? <div className="flex min-h-12 items-center justify-center gap-2 rounded-full bg-[#F3F4F1] text-base font-semibold text-[#414844]">{one(lang, 'គ្មានអ្វីថ្មីត្រូវផ្ញើ', 'Nothing new to send')}</div>
        : data.done_at
          ? <div className="flex min-h-12 items-center justify-center gap-2 rounded-full bg-[#D5E7DB] text-base font-semibold text-[#1B4332]"><Check className="size-5" /> {one(lang, 'បានផ្ញើទៅ Ly', 'Sent to the manager')} {timeText(data.done_at)}</div>
          : ticked.length === 0
            ? <div className="flex min-h-12 items-center justify-center gap-2 rounded-full bg-[#F3F4F1] text-base font-semibold text-[#414844]">{one(lang, 'ធីកអ្វីដែលត្រូវទិញថ្ងៃនេះ', 'Tick what to order today')}</div>
            : <Btn tone="green" className="w-full text-lg" onClick={done}><Send className="size-5" /> {one(lang, `ផ្ញើ ${kmNumber(ticked.length)} មុខដែលបានធីកទៅ Ly`, `Send ${ticked.length} ticked to the manager`)}</Btn>}>
      {barTabs}
      {data.area === 'bar' && <BarToOrder lang={lang} onCount={() => setBarTab('count')} />}
      {data.area === 'bar' && <p className="px-1 pt-2 text-sm font-semibold text-neutral-600">{one(lang, 'អ្វីផ្សេងទៀត (ក្រូចឆ្មា ទឹកកក…)', 'Anything else (lemons, ice…)')}</p>}
      {data.lines.length === 0 && <Card><p className="text-[#414844]">{one(lang, 'មិនទាន់មានអ្វីទេ', 'Nothing yet.')}</p></Card>}
      {open.length > 0 && !data.done_at && (
        <div className="flex items-center justify-between gap-2 px-1">
          <p className="text-sm text-[#414844]">{one(lang, 'ធីក = ទិញថ្ងៃនេះ។ មិនធីក = ទុកថ្ងៃក្រោយ', 'Tick = order today. Not ticked = later, it adds up.')}</p>
          <button type="button" onClick={() => pickAll(ticked.length < open.length)} className="shrink-0 rounded-full border border-[#C1C8C2] bg-white px-3 py-1.5 text-sm font-semibold text-[#1B4332]">
            {ticked.length < open.length ? one(lang, 'ធីកទាំងអស់', 'Tick all') : one(lang, 'ដោះធីកទាំងអស់', 'Untick all')}
          </button>
        </div>
      )}
      {groups.map((g) => {
        const shut = closed.has(g.key);
        return (
          <section key={g.key} className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
            <button type="button" aria-expanded={!shut} onClick={() => setClosed((c) => { const n = new Set(c); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })}
              className={`flex w-full items-center justify-between gap-2 bg-[#E8F1EA] px-4 py-2.5 text-left ${shut ? '' : 'border-b border-[#C1C8C2]'}`}>
              <h2 className="text-base font-bold text-[#1A1C1A]">{g.name}</h2>
              <span className="flex items-center gap-2">
                <span className="rounded-full bg-[#D5E7DB] px-2.5 py-0.5 text-sm font-semibold text-[#1B4332]">{g.items.length}</span>
                <ChevronDown className={`size-5 text-[#1B4332] transition-transform ${shut ? '-rotate-90' : ''}`} />
              </span>
            </button>
            {!shut && (
              <div className="divide-y divide-[#E2E3E0]">
                {g.items.map((item) => row(item))}
              </div>
            )}
          </section>
        );
      })}

      {carried.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-amber-300 bg-amber-50">
          <div className="border-b border-amber-200 px-4 py-2.5">
            <h2 className="flex items-center justify-between gap-2 text-base font-bold text-amber-950">
              {one(lang, 'មិនទាន់បានបញ្ជាទិញ', 'Not ordered yet')}
              <span className="rounded-full bg-amber-200 px-2.5 py-0.5 text-sm font-semibold">{carried.length}</span>
            </h2>
            <p className="text-xs text-amber-900">{one(lang, 'មិនបានធីកលើកមុន · បូកនឹងការលក់ថ្មី', 'Not ticked last time · added up with new sales')}</p>
          </div>
          <div className="divide-y divide-amber-200">{carried.map((item) => row(item, true))}</div>
        </section>
      )}

      {sentItems.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-[#E2E3E0] bg-[#F3F4F1] opacity-80">
          <h2 className="border-b border-[#E2E3E0] px-4 py-2 text-sm font-bold text-[#414844]">{one(lang, 'បានផ្ញើរួច', 'Sent')} · {sentItems.length}</h2>
          <div className="divide-y divide-[#E2E3E0]">{sentItems.map((item) => row(item))}</div>
        </section>
      )}

      <MicCard compact speak={lang === 'en' ? 'en' : 'km'} prompt={one(lang, 'និយាយដើម្បីបន្ថែម', 'Say it to add more')} example="" onText={voice.addText} />
      {which && (
        <Card tone="yellow" className="space-y-2">
          <p className="font-semibold text-amber-900">“{which.parsed.name}” · {tr(lang, 'មួយណា?', 'which one?')}</p>
          <div className="grid grid-cols-2 gap-2">
            {which.choices.slice(0, 8).map((c) => <Btn key={c.id} className="text-sm leading-tight" onClick={() => voice.choose(which, c)}>{bigName(lang, c.name, c.name_km)}</Btn>)}
          </div>
          <button type="button" className="text-sm underline" onClick={() => voice.patch(which.key, { state: 'new', choices: [] })}>{tr(lang, 'មិនមែន', 'none of these')}</button>
        </Card>
      )}
      {heard.length > 0 && (
        <Card tone="green" className="space-y-2">
          {heard.map((h) => (
            <div key={h.key} className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-base font-semibold">{h.item ? bigName(lang, h.item.name, h.item.name_km) : heardName(h)}{h.state === 'new' && <span className="ml-1 text-xs text-violet-700">{tr(lang, 'ថ្មី', 'new')}</span>}</span>
              <span className="flex shrink-0 items-center gap-2"><span className="font-bold">{amountText(Number(h.quantity) || 1, h.unit)}</span>
                <button type="button" aria-label="Remove" onClick={() => voice.remove(h.key)} className="rounded-full border px-2 text-sm">✕</button></span>
            </div>
          ))}
          <Btn tone="green" className="w-full" disabled={adding} onClick={addHeard}>{tr(lang, 'បញ្ចូល', 'Add to the list')}</Btn>
        </Card>
      )}
      <ItemSearch placeholder={one(lang, 'ឬស្វែងរកតាមឈ្មោះ', 'or find by name…')} onPick={addItem} />

    </Phone>
  );
}

/* ── manager ──────────────────────────────────────────────────────────── */

type Sheet = { kind: 'tidy' | 'move'; line: ListLine } | null;

function TidySheet({ line, onDone, onCancel, lang }: { line: ListLine; onDone: () => void; onCancel: () => void; lang?: Lang }) {
  const khmer = /[ក-៿]/.test(line.said ?? '');
  const [name, setName] = useState(khmer ? '' : (line.said ?? ''));
  const [nameKm, setNameKm] = useState(khmer ? (line.said ?? '') : '');
  const [unit, setUnit] = useState(['kg', 'g', 'l', 'ml', 'each'].includes(line.unit) ? line.unit : 'kg');
  const [matches, setMatches] = useState<Array<{ id: string; name: string; name_km: string | null }>>([]);
  const [busy, setBusy] = useState(false);

  const resolve = (body: Record<string, unknown>) => {
    setBusy(true);
    api.post(`/purchasing/list/lines/${line.id}/resolve`, body)
      .then(({ data }) => { toast.success(`${tr(lang, 'ឥឡូវ', 'Now')} “${data.name}”`); onDone(); })
      .catch((error) => {
        const d = (error as { response?: { data?: { code?: string; matches?: typeof matches } } }).response?.data;
        if (d?.matches?.length) setMatches(d.matches);
        toast.error(errorText(error, 'Could not save'));
      })
      .finally(() => setBusy(false));
  };
  const makeNew = (confirm: boolean) => resolve({ new_item: { name, name_km: nameKm || null, unit, confirm } });

  return (
    <Card tone="purple" className="space-y-3">
      <div>
        <p className="text-lg font-bold">“{line.said}” · {amountText(line.quantity, line.unit)}</p>
        <p className="text-xs text-neutral-600">{tr(lang, AREA[line.area].km, AREA[line.area].en)}{line.added_by_name ? ` · ${line.added_by_name}` : ''}</p>
      </div>
      <div className="space-y-1">
        <p className="text-sm font-semibold">{tr(lang, 'នេះគឺ…', 'This is…')}</p>
        <ItemSearch placeholder={tr(lang, 'ស្វែងរកគ្រឿងផ្សំដែលមាន', 'Find the ingredient we already have')} onPick={(item) => resolve({ supply_id: item.id })} />
      </div>
      {matches.length > 0 && (
        <div className="space-y-1 rounded-xl bg-white p-2">
          <p className="text-sm font-semibold text-amber-800">{tr(lang, 'ទាំងនេះដូចគ្នា។ ជាមួយក្នុងចំណោមនេះទេ?', 'These look the same. Is it one of them?')}</p>
          {matches.map((m) => <Btn key={m.id} className="w-full" disabled={busy} onClick={() => resolve({ supply_id: m.id })}>{m.name_km || m.name}{m.name_km ? ` · ${m.name}` : ''}</Btn>)}
          <Btn tone="ghost" className="w-full" disabled={busy} onClick={() => makeNew(true)}>{tr(lang, 'ទេ ថ្មី', 'No, it is new')}: “{name}”</Btn>
        </div>
      )}
      <div className="space-y-2 border-t border-violet-200 pt-3">
        <p className="text-sm font-semibold">{tr(lang, 'ឬធ្វើជាមុខទំនិញថ្មី', 'Or make it a new item')}</p>
        <input className="h-12 w-full rounded-xl border bg-white px-3 text-base" placeholder={tr(lang, 'ឈ្មោះអង់គ្លេស', 'English name, e.g. Lemongrass')} value={name} onChange={(e) => setName(e.target.value)} />
        <input className="h-12 w-full rounded-xl border bg-white px-3 text-base" placeholder="ឈ្មោះខ្មែរ · Khmer name" value={nameKm} onChange={(e) => setNameKm(e.target.value)} />
        <div className="flex flex-wrap gap-1">
          {['kg', 'g', 'l', 'ml', 'each'].map((u) => (
            <button key={u} type="button" onClick={() => setUnit(u)} className={`min-h-10 rounded-full px-4 text-sm font-semibold ${unit === u ? 'bg-[#1B4332] text-white' : 'border bg-white'}`}>{u}</button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Btn onClick={onCancel}>{tr(lang, 'បោះបង់', 'Cancel')}</Btn>
          <Btn tone="black" disabled={busy || !name.trim()} onClick={() => makeNew(false)}>{tr(lang, 'ធ្វើថ្មី', 'Make new item')}</Btn>
        </div>
      </div>
    </Card>
  );
}

function MoveSheet({ line, onDone, onCancel, lang }: { line: ListLine; onDone: () => void; onCancel: () => void; lang?: Lang }) {
  const [target, setTarget] = useState<{ id: string; name: string } | null>(null);
  const move = (always: boolean) => {
    if (!target) return;
    api.post(`/purchasing/list/lines/${line.id}/move`, { vendor: target.id, always })
      .then(() => { toast.success(`${line.name} → ${target.name}`); onDone(); })
      .catch((error) => toast.error(errorText(error, 'Could not move it')));
  };
  if (!target) {
    return (
      <div className="space-y-2">
        <Card className="flex items-center justify-between">
          <span><span className="block font-bold">{line.name} · {amountText(line.quantity, line.unit)}</span><span className="block text-xs text-neutral-500">{tr(lang, 'ឥឡូវ', 'Now')}: {line.vendor_name}</span></span>
          <Btn onClick={() => setTarget({ id: 'market', name: 'Market' })}><Store className="size-4" /> {tr(lang, 'ផ្សារ', 'Market')}</Btn>
        </Card>
        <VendorPicker canAdd={false} onNew={() => {}} onCancel={onCancel} onPick={(v: Vendor) => setTarget({ id: v.id, name: v.name })} />
      </div>
    );
  }
  return (
    <Card className="space-y-2">
      <p className="font-bold">{line.name} → {target.name}</p>
      {line.supply_id && <Btn tone="black" className="w-full" onClick={() => move(true)}>{tr(lang, 'ទិញនៅទីនេះជានិច្ច', 'Always buy it here')}</Btn>}
      <Btn className="w-full" onClick={() => move(false)}>{tr(lang, 'តែលើកនេះ', 'Only this time')}</Btn>
      <Btn tone="ghost" className="w-full" onClick={onCancel}>{tr(lang, 'បោះបង់', 'Cancel')}</Btn>
    </Card>
  );
}

/** Manager: everyone's list by vendor. Tidy new words, move a line, change an amount, Send. */
export function ManagerList({ me, onBack, onEdit }: { me: Me; onBack: () => void; onEdit: (id: number) => void }) {
  const [data, setData] = useState<ManagerData | null>(null);
  const [toCopy, setToCopy] = useState<OrderSummary[]>([]);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [sending, setSending] = useState<string | null>(null);
  /** The lines the kitchen or bar kept for later: folded until tapped. */
  const [showWaiting, setShowWaiting] = useState(false);
  /** Supplier groups opened to check (tap the heading). New words always stay open. */
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const load = useCallback(() => {
    api.get('/purchasing/list/all').then(({ data: d }) => setData(d)).catch((error) => toast.error(errorText(error, 'Could not open the list')));
    // Sent today (Copy or Telegram again), plus any order still not sent.
    const today = new Date().toDateString();
    Promise.all([
      api.get('/purchasing/orders', { params: { status: 'draft', limit: 100 } }),
      api.get('/purchasing/orders', { params: { status: 'ordered', limit: 100 } }),
    ]).then(([a, b]) => setToCopy([
      ...((a.data.orders || []) as OrderSummary[]),
      ...((b.data.orders || []) as OrderSummary[]).filter((o) => { const at = o.sent_at ?? o.created_at; return new Date(at.replace(' ', 'T') + (at.includes('Z') ? '' : 'Z')).toDateString() === today; }),
    ])).catch(() => setToCopy([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  const lang = me.lang;
  if (!data) return <Phone title={tr(lang, 'បញ្ជាទិញ', 'Ordering')} onBack={onBack}><p className="text-neutral-500">…</p></Phone>;

  const change = (line: ListLine, quantity: number) => {
    api.put(`/purchasing/list/lines/${line.id}`, { quantity }).then(load).catch((error) => toast.error(errorText(error, 'Could not change it')));
  };
  // After the cut-off time (3 pm) a list not sent yet shows red, so Ly knows to ask.
  const nowHm = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`;
  const late = nowHm >= data.cutoff;
  /** One supplier at a time. A supplier's order is marked sent; Market goes to Receive as the shopping list. */
  const sendOne = (key: string, name: string) => {
    // A supplier: Telegram opens with the order typed in; Ly picks their group and taps send.
    const win = key !== 'market' ? window.open('', '_blank') : null;
    setSending(key);
    api.post('/purchasing/list/send', { vendor: key })
      .then(async ({ data: d }) => {
        const made = d.orders as Array<{ id: number }>;
        for (const o of made) if (key !== 'market') await api.post(`/purchasing/orders/${o.id}/ordered`, {}).catch(() => undefined);
        toast.success(`${tr(lang, 'បានផ្ញើ', 'Sent')}: ${name}`);
        load();
        if (key !== 'market' && made[0]) await openTelegram(made[0].id, win);
        else if (win) win.close();
      })
      .catch((error) => { if (win) win.close(); toast.error(errorText(error, 'Could not send')); })
      .finally(() => setSending(null));
  };
  const closeSheet = () => { setSheet(null); load(); };

  return (
    <Phone title={tr(lang, 'បញ្ជាទិញ', 'Ordering')} sub={`${tr(lang, 'ផ្ទះបាយ និងបារ មុន', 'Kitchen and bar by')} ${cutoffText(data.cutoff)}`} onBack={onBack}>
      {late && data.areas.some((a) => !a.done_at) && (
        <p className="text-sm font-semibold text-rose-700">
          {tr(lang, 'មិនទាន់ផ្ញើ', 'Not sent yet')}: {data.areas.filter((a) => !a.done_at).map((a) => (lang === 'en' ? AREA[a.area].en : AREA[a.area].km)).join(', ')}
        </p>
      )}

      {sheet?.kind === 'tidy' && <TidySheet line={sheet.line} lang={lang} onDone={closeSheet} onCancel={() => setSheet(null)} />}
      {sheet?.kind === 'move' && <MoveSheet line={sheet.line} lang={lang} onDone={closeSheet} onCancel={() => setSheet(null)} />}

      {data.groups.length > 0 && <Label>{tr(lang, 'ត្រូវពិនិត្យ', 'To check')}</Label>}
      {data.groups.length === 0 && toCopy.length === 0 && <Card><p className="text-[#414844]">{tr(lang, 'គ្មានអ្វីត្រូវពិនិត្យ', 'Nothing to check. Kitchen and bar lists show here when they tap Send.')}</p></Card>}
      {data.groups.map((g) => (
        <section key={g.key} className={`overflow-hidden rounded-2xl border bg-white ${g.key === 'new' ? 'border-violet-300' : 'border-[#C1C8C2]'}`}>
          <div className={`flex items-center justify-between gap-2 py-2.5 pe-3 ps-4 ${g.key === 'new' ? 'border-b border-violet-200 bg-violet-50' : `bg-[#E8F1EA] ${openGroups.has(g.key) ? 'border-b border-[#C1C8C2]' : ''}`}`}>
            <button type="button" disabled={g.key === 'new'} aria-expanded={g.key === 'new' || openGroups.has(g.key)}
              onClick={() => setOpenGroups((c) => { const n = new Set(c); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })} className="min-w-0 flex-1 text-left">
              <h2 className="flex items-center gap-2 text-base font-bold text-[#1A1C1A]">
                <span className="truncate">{g.key === 'new' ? tr(lang, 'ពាក្យថ្មី', 'New words to tidy') : g.name}</span>
                <span className="shrink-0 rounded-full bg-[#D5E7DB] px-2.5 py-0.5 text-sm font-semibold text-[#1B4332]">{g.lines.length}</span>
                {g.key !== 'new' && <ChevronDown className={`size-5 shrink-0 text-[#1B4332] transition-transform ${openGroups.has(g.key) ? 'rotate-180' : ''}`} />}
              </h2>
              <p className="text-xs text-[#414844]">{g.key === 'new' ? tr(lang, 'ចុចដើម្បីរៀបចំ', 'tap to tidy') : g.key === 'market' ? tr(lang, 'ទៅ ទទួល ជាបញ្ជីទិញ', 'goes to Receive as the shopping list') : openGroups.has(g.key) ? tr(lang, 'ចុចឈ្មោះមុខទំនិញដើម្បីប្តូរ', 'tap an item to move it') : tr(lang, 'ចុចដើម្បីមើល', 'tap to check')}</p>
            </button>
            {g.key !== 'new' && (
              <button type="button" disabled={sending !== null} onClick={() => sendOne(g.key, g.name)}
                className="flex min-h-10 shrink-0 items-center gap-1.5 rounded-full bg-[#1B4332] px-4 text-sm font-semibold text-white active:scale-[0.98] disabled:opacity-50">
                <Send className="size-4" /> {sending === g.key ? '…' : g.key === 'market' ? tr(lang, 'ផ្ញើ', 'Send') : tr(lang, 'ផ្ញើ Telegram', 'Send · Telegram')}
              </button>
            )}
          </div>
          {(g.key === 'new' || openGroups.has(g.key)) && (
            <div className="divide-y divide-[#E2E3E0]">
              {g.lines.map((line) => (
                <LineRow key={line.id} line={line} lang={me.lang} showArea onChange={(q) => change(line, q)}
                  onOpen={() => setSheet({ kind: line.is_new ? 'tidy' : 'move', line })} />
              ))}
            </div>
          )}
        </section>
      ))}

      {(data.not_ordered?.length ?? 0) > 0 && (
        <section className="overflow-hidden rounded-2xl border border-amber-300 bg-amber-50">
          <button type="button" aria-expanded={showWaiting} onClick={() => setShowWaiting(!showWaiting)} className={`flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left ${showWaiting ? 'border-b border-amber-200' : ''}`}>
            <span>
              <span className="block text-base font-bold text-amber-950">{tr(lang, 'មិនទាន់បានបញ្ជាទិញ', 'Not ordered yet')} · {data.not_ordered!.length}</span>
              <span className="block text-xs text-amber-900">{tr(lang, 'ផ្ទះបាយ ឬបារ មិនបានធីក · ទុកថ្ងៃក្រោយ', 'Kitchen or bar did not tick these · kept for another day')}</span>
            </span>
            <ChevronDown className={`size-5 shrink-0 text-amber-900 transition-transform ${showWaiting ? 'rotate-180' : ''}`} />
          </button>
          {showWaiting && <ul className="divide-y divide-amber-200">
            {data.not_ordered!.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-3 px-4 py-2 text-base">
                <span className="min-w-0 truncate">{bigName(lang, l.name, l.name_km)} <span className="text-sm text-amber-900">· {lang === 'en' ? AREA[l.area].en : AREA[l.area].km}</span></span>
                <span className="shrink-0 font-bold">{amountText(l.quantity, l.unit)}</span>
              </li>
            ))}
          </ul>}
        </section>
      )}

      {toCopy.length > 0 && (
        <>
          <Label right={tr(lang, 'ចម្លង ឬ Telegram', 'Copy or Telegram to their group')}>{tr(lang, 'បានផ្ញើថ្ងៃនេះ', 'Sent today')}</Label>
          {toCopy.map((o) => <OrderCard key={o.id} o={o} me={me} fold noReceive onReceive={() => undefined} onEdit={onEdit} onChanged={load} />)}
        </>
      )}

    </Phone>
  );
}
