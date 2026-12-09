'use client';

/**
 * BackStreet purchase list: one list a day, a simple view for each job.
 * KitchenList: Khmer first, only their own lines, − / +, the mic, and Done. Nothing else on the screen.
 * ManagerList: everyone's lines by vendor, new words to tidy, move a line to another vendor, Send.
 */
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Minus, Plus, Send, Store } from 'lucide-react';
import api from '@/lib/api';
import { Btn, Card, ItemSearch, Label, Phone, VendorPicker, bigName, errorText, smallName, timeText, tr, type Item, type Lang, type Me, type Vendor } from './common';
import { MicCard, heardName, useHeard } from './Voice';
import { PhotoThumb } from './ItemPhoto';
import { BarToOrder, Count, OnHand } from './Count';
import { OrderCard, type OrderSummary } from './Orders';

type Area = 'kitchen' | 'bar';

export interface ListLine {
  id: number; area: Area; supply_id: string | null; name: string; name_km: string | null; said: string | null; is_new: boolean;
  quantity: number; unit: string; step: number; source: 'pos' | 'staff'; photo: string | null; sent: boolean;
  added_by_name: string | null; vendor_key: string; vendor_name: string; vendor_choice: string | null; usual_vendor_name: string | null;
  /** What the menu used on the list's days, and which dishes. */
  used: number | null; used_by: Array<{ name: string; sold: number; used: number }>;
  ordered_at: string | null; edited: boolean;
}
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
}

const AREA = { kitchen: { km: 'ផ្ទះបាយ', en: 'Kitchen' }, bar: { km: 'បារ', en: 'Bar' } } as const;
const KM_DIGITS = '០១២៣៤៥៦៧៨៩';
const kmNumber = (n: number) => String(n).replace(/\d/g, (d) => KM_DIGITS[Number(d)]);
const unitShort = (unit: string) => (unit === 'each' ? '' : unit === 'pack' ? 'pk' : unit);
const amountText = (q: number, unit: string) => `${Math.round(q * 1000) / 1000}${unitShort(unit) ? ` ${unitShort(unit)}` : ''}`;
const WEEKDAY = {
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  km: ['អាទិត្យ', 'ច័ន្ទ', 'អង្គារ', 'ពុធ', 'ព្រហ', 'សុក្រ', 'សៅរ៍'],
};
/** "since Wed 2 pm" — when the last order was sent (sales are counted from then). */
export const sinceText = (lang: Lang | undefined, at: string) => {
  const d = new Date(`${at.replace(' ', 'T')}Z`);
  const h = d.getHours();
  const time = `${((h + 11) % 12) + 1}${d.getMinutes() ? `:${String(d.getMinutes()).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
  return lang === 'en' ? `since ${WEEKDAY.en[d.getDay()]} ${time}` : `ចាប់ពី ${WEEKDAY.km[d.getDay()]} ${time}`;
};
const soldText = (n: number) => String(Math.round(n * 100) / 100);
/** "Hamburger 5 kg · Steak 5 kg": how much of this item each dish used. */
const usedByText = (dishes: Array<{ name: string; used: number }>, unit: string) => {
  const top = dishes.slice(0, 3).map((d) => `${d.name} ${amountText(Math.round(d.used * 10) / 10 || 0.1, unit)}`).join(' · ');
  return dishes.length > 3 ? `${top} · +${dishes.length - 3}` : top;
};
/** "10 Hamburger, 2 Steak" — the top three, then "+2 more". */
export const dishesText = (lang: Lang | undefined, dishes: Array<{ name: string; sold: number }>) => {
  const top = dishes.slice(0, 3).map((d) => `${soldText(d.sold)} ${d.name}`).join(', ');
  return dishes.length > 3 ? `${top} ${tr(lang, `+${dishes.length - 3}`, `+${dishes.length - 3} more`)}` : top;
};

const cutoffText = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
};

function RoundBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}
      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border bg-white active:scale-95">{children}</button>
  );
}

/** One line: photo, Khmer name big, English small, − amount +. Sent lines are read-only. */
function LineRow({ line, onChange, showArea, onOpen, lang }: { line: ListLine; onChange?: (q: number) => void; showArea?: boolean; onOpen?: () => void; lang?: Lang }) {
  const big = bigName(lang, line.name, line.name_km);
  const small = smallName(lang, line.name, line.name_km);
  const body = (
    <div className="min-w-0 flex-1">
      <p className="line-clamp-2 break-words text-lg font-semibold leading-snug">{big}</p>
      <p className="line-clamp-2 text-xs text-neutral-500">
        {[small, showArea ? (lang === 'en' ? AREA[line.area].en : AREA[line.area].km) : null, showArea && line.added_by_name ? line.added_by_name : null].filter(Boolean).join(' · ')}
      </p>
      {line.edited && line.used !== null && (
        <p className="text-xs font-semibold text-amber-800">{tr(lang, 'ចុងភៅបានប្តូរ · លក់', 'Changed by the kitchen · sales')} {amountText(line.used, line.unit)}</p>
      )}
      {line.used_by.length > 0 && (
        <p className="text-xs text-sky-800">{tr(lang, 'បានប្រើ', 'Used')} {amountText(line.used ?? 0, line.unit)}: {dishesText(lang, line.used_by)}</p>
      )}
      {line.is_new && <p className="text-xs font-semibold text-violet-700">{tr(lang, 'ថ្មី', 'new')}{onOpen ? ` · ${tr(lang, 'ចុចដើម្បីរៀបចំ', 'tap to tidy')}` : ''}</p>}
      {line.sent && <p className="text-xs font-semibold text-emerald-700">{tr(lang, 'បានផ្ញើ', 'sent')}</p>}
    </div>
  );
  return (
    <div className="flex items-center gap-2 p-3">
      {line.photo && <PhotoThumb src={line.photo} size={44} />}
      {onOpen ? <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">{body}</button> : body}
      {onChange && !line.sent ? (
        <div className="flex items-center gap-1">
          <RoundBtn label="Less" onClick={() => onChange(Math.max(0, Math.round((line.quantity - line.step) * 1000) / 1000))}><Minus className="size-5" /></RoundBtn>
          <span className="min-w-[3.25rem] text-center text-base font-bold">{amountText(line.quantity, line.unit)}</span>
          <RoundBtn label="More" onClick={() => onChange(Math.round((line.quantity + line.step) * 1000) / 1000)}><Plus className="size-5" /></RoundBtn>
        </div>
      ) : <span className="text-lg font-bold">{amountText(line.quantity, line.unit)}</span>}
    </div>
  );
}

/** Khmer only in Khmer mode (the kitchen reads one language); English after EN. */
const one = (lang: Lang | undefined, km: string, en: string) => (lang === 'en' ? en : km);

/**
 * Kitchen: one line per item. Name, − amount +. Tap the name to see what sold.
 * Sent (to the manager, or on to the supplier): grey with ✓ until it is delivered; + asks for more.
 */
function KitchenRow({ line, onChange, onMore, lang, waiting }: { line: ListLine; onChange: (q: number) => void; onMore: () => void; lang?: Lang; waiting: boolean }) {
  const [why, setWhy] = useState(false);
  const locked = line.sent || waiting;
  return (
    <div className={`py-3 ${locked ? 'opacity-60' : ''}`}>
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => setWhy(!why)} className="min-w-0 flex-1 break-words text-left text-lg font-semibold leading-snug">
          {lang === 'en' ? line.name : (line.name_km || line.name)}
          {line.is_new && <span className="ms-2 text-xs font-semibold text-violet-700">{one(lang, 'ថ្មី', 'new')}</span>}
        </button>
        {locked ? (
          <>
            <span className="min-w-[3.5rem] text-center text-lg font-bold">{amountText(line.quantity, line.unit)}</span>
            <span className="flex size-6 items-center justify-center rounded-full bg-emerald-600 text-white"><Check className="size-4" /></span>
            {line.sent && <RoundBtn label="More" onClick={onMore}><Plus className="size-5" /></RoundBtn>}
          </>
        ) : (
          <>
            <RoundBtn label="Less" onClick={() => onChange(Math.max(0, Math.round((line.quantity - line.step) * 1000) / 1000))}><Minus className="size-5" /></RoundBtn>
            <span className="min-w-[3.5rem] text-center text-lg font-bold">{amountText(line.quantity, line.unit)}</span>
            <RoundBtn label="More" onClick={() => onChange(Math.round((line.quantity + line.step) * 1000) / 1000)}><Plus className="size-5" /></RoundBtn>
          </>
        )}
      </div>
      {line.edited && line.used !== null && <p className="mt-0.5 text-xs text-neutral-500">{one(lang, 'លក់', 'sales')}: {amountText(line.used, line.unit)}</p>}
      {line.sent && <p className="mt-0.5 text-xs text-emerald-700">{one(lang, 'បានបញ្ជាទិញ', 'ordered')} {line.ordered_at ? timeText(line.ordered_at) : ''}</p>}
      {why && line.used_by.length > 0 && <p className="mt-0.5 text-xs text-neutral-500">{usedByText(line.used_by, line.unit)}</p>}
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
        <button key={a} type="button" onClick={() => pick(a)} className="flex min-h-28 w-full flex-col items-center justify-center rounded-2xl bg-white text-center active:scale-[0.99]">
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
      .catch((error) => { toast.error(errorText(error, 'Could not change it')); load(); });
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
    <div className="grid grid-cols-3 gap-1 rounded-2xl bg-neutral-200 p-1">
      {([['list', tr(lang, 'ត្រូវទិញ', 'To order')], ['onhand', tr(lang, 'មានក្នុងស្តុក', 'On hand')], ['count', tr(lang, 'រាប់', 'Count')]] as const).map(([v, label]) => (
        <button key={v} type="button" onClick={() => setBarTab(v)}
          className={`min-h-11 rounded-xl text-sm font-semibold ${barTab === v ? 'bg-white shadow-sm' : 'text-neutral-600'}`}>{label}</button>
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
  // Grouped by supplier (name small, just to separate them); sent items stay in their group until delivered.
  const groupsMap = new Map<string, ListLine[]>();
  for (const l of data.lines) {
    const key = l.is_new ? one(lang, 'ពាក្យថ្មី', 'New words') : l.vendor_name;
    groupsMap.set(key, [...(groupsMap.get(key) ?? []), l]);
  }
  const byVendor = [...groupsMap.entries()].map(([name, lines]) => ({ name, lines }));
  return (
    <Phone title={data.area === 'bar' ? one(lang, 'បារ', 'Bar') : one(lang, 'បញ្ជីទិញ', 'AI list')} onBack={onBack} right={right}
      footer={open.length === 0
        ? <div className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-neutral-100 text-base font-semibold text-neutral-600">{one(lang, 'គ្មានអ្វីថ្មីត្រូវផ្ញើ', 'Nothing new to send')}</div>
        : data.done_at
          ? <div className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-emerald-50 text-base font-semibold text-emerald-800"><Check className="size-5" /> {one(lang, 'បានផ្ញើទៅ Ly', 'Sent to the manager')} {timeText(data.done_at)}</div>
          : <Btn tone="black" className="w-full text-lg" onClick={done}>{one(lang, 'ផ្ញើទៅ Ly', 'Send to the manager')}</Btn>}>
      {barTabs}
      {data.area === 'bar' && <BarToOrder lang={lang} onCount={() => setBarTab('count')} />}
      {data.area === 'bar' && <p className="px-1 pt-2 text-sm font-semibold text-neutral-600">{one(lang, 'អ្វីផ្សេងទៀត (ក្រូចឆ្មា ទឹកកក…)', 'Anything else (lemons, ice…)')}</p>}
      <div className="rounded-2xl bg-white px-4">
        {data.lines.length === 0 && <p className="py-4 text-neutral-500">{one(lang, 'មិនទាន់មានអ្វីទេ', 'Nothing yet.')}</p>}
        {byVendor.map((g) => (
          <div key={g.name}>
            <p className="pt-3 text-[11px] text-neutral-500">{g.name}</p>
            <div className="divide-y">
              {g.lines.map((line) => <KitchenRow key={line.id} line={line} lang={lang} waiting={!line.sent && Boolean(data.done_at)} onChange={(q) => change(line, q)} onMore={() => more(line)} />)}
            </div>
          </div>
        ))}
      </div>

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
            <button key={u} type="button" onClick={() => setUnit(u)} className={`min-h-10 rounded-full px-4 text-sm font-semibold ${unit === u ? 'bg-neutral-900 text-white' : 'border bg-white'}`}>{u}</button>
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
export function ManagerList({ me, onBack, onEdit, onArea }: { me: Me; onBack: () => void; onEdit: (id: number) => void; onArea: (area: Area) => void }) {
  const [data, setData] = useState<ManagerData | null>(null);
  const [toCopy, setToCopy] = useState<OrderSummary[]>([]);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [sending, setSending] = useState(false);
  const load = useCallback(() => {
    api.get('/purchasing/list/all').then(({ data: d }) => setData(d)).catch((error) => toast.error(errorText(error, 'Could not open the list')));
    // Orders made by Send that still need to go to the supplier (Send · Copy into their Telegram group).
    api.get('/purchasing/orders', { params: { status: 'draft', limit: 100 } }).then(({ data: d }) => setToCopy(d.orders || [])).catch(() => setToCopy([]));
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
  const send = () => {
    if (data.new_count > 0) { toast.error(tr(lang, 'រៀបចំពាក្យថ្មីជាមុន', 'Tidy the new words first (tap each one)')); return; }
    setSending(true);
    api.post('/purchasing/list/send', {})
      .then(({ data: d }) => { toast.success(`${tr(lang, 'បានផ្ញើ', 'Sent')}: ${d.orders.map((o: { vendor_name: string }) => o.vendor_name).join(', ')}`); load(); })
      .catch((error) => toast.error(errorText(error, 'Could not send')))
      .finally(() => setSending(false));
  };
  const closeSheet = () => { setSheet(null); load(); };

  return (
    <Phone title={tr(lang, 'បញ្ជាទិញ', 'Ordering')} sub={`${tr(lang, 'ផ្ទះបាយ និងបារ មុន', 'Kitchen and bar by')} ${cutoffText(data.cutoff)}`} onBack={onBack}
      footer={data.to_send > 0 && (
        <Btn tone="black" className="w-full" disabled={sending} onClick={send}><Send className="size-5" /> {tr(lang, `ផ្ញើ ${data.to_send}`, `Send ${data.to_send} item${data.to_send === 1 ? '' : 's'}`)}</Btn>
      )}>
      <div className="grid grid-cols-2 gap-2">
        {data.areas.map((a) => (
          <button key={a.area} type="button" onClick={() => onArea(a.area)} className={`rounded-2xl p-3 text-left ${a.done_at ? 'bg-emerald-50' : 'bg-white'}`}>
            <span className="block font-bold">{lang === 'en' ? AREA[a.area].en : AREA[a.area].km} ›</span>
            <span className={`block text-xs ${a.done_at ? 'text-emerald-800' : 'text-neutral-500'}`}>
              {a.done_at ? `${tr(lang, 'បានផ្ញើ', 'Sent')} ${timeText(a.done_at)}${a.done_by_name ? ` · ${a.done_by_name}` : ''}` : late ? <span className="font-semibold text-rose-700">{tr(lang, 'មិនទាន់ផ្ញើ', 'Not sent yet')}</span> : a.opened ? tr(lang, 'កំពុងធ្វើ', 'Still working on it') : tr(lang, 'មិនទាន់បើក', 'Not opened yet')}
            </span>
            <span className="block text-xs text-sky-800">{sinceText(lang, a.since)}</span>
          </button>
        ))}
      </div>

      {sheet?.kind === 'tidy' && <TidySheet line={sheet.line} lang={lang} onDone={closeSheet} onCancel={() => setSheet(null)} />}
      {sheet?.kind === 'move' && <MoveSheet line={sheet.line} lang={lang} onDone={closeSheet} onCancel={() => setSheet(null)} />}

      {data.groups.length > 0 && <Label>{tr(lang, 'ត្រូវពិនិត្យ', 'To check')}</Label>}
      {data.groups.length === 0 && toCopy.length === 0 && <Card><p className="text-neutral-500">{tr(lang, 'គ្មានអ្វីត្រូវពិនិត្យ', 'Nothing to check. Kitchen and bar lists show here when they tap Done.')}</p></Card>}
      {data.groups.map((g) => (
        <div key={g.key} className="space-y-1">
          <Label right={g.key === 'new' ? tr(lang, 'ចុចដើម្បីរៀបចំ', 'tap to tidy') : tr(lang, 'ចុចដើម្បីប្តូរ', 'tap a line to move it')}>{g.key === 'new' ? tr(lang, 'ពាក្យថ្មី', 'New words to tidy') : g.name}</Label>
          <Card tone={g.key === 'new' ? 'purple' : 'plain'} className="divide-y p-0">
            {g.lines.map((line) => (
              <LineRow key={line.id} line={line} lang={me.lang} showArea onChange={(q) => change(line, q)}
                onOpen={() => setSheet({ kind: line.is_new ? 'tidy' : 'move', line })} />
            ))}
          </Card>
        </div>
      ))}

      {toCopy.length > 0 && (
        <>
          <Label right={tr(lang, 'ផ្ញើ · ចម្លង ទៅ Telegram', 'Send · Copy, then paste in Telegram')}>{tr(lang, 'ទៅអ្នកផ្គត់ផ្គង់', 'To the suppliers')}</Label>
          {toCopy.map((o) => <OrderCard key={o.id} o={o} me={me} onReceive={() => undefined} onEdit={onEdit} onChanged={load} />)}
        </>
      )}

    </Phone>
  );
}
