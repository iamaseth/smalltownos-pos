'use client';

/**
 * Garnish: put one item (parsley, lime, coriander…) on many dishes at once.
 * Pick the item, the amount per plate, tick the dishes (or a whole menu group), Save.
 * Works for any menu: nothing here is specific to one restaurant.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Leaf } from 'lucide-react';
import api from '@/lib/api';
import { Btn, ItemSearch, Phone, errorText, type Lang } from './common';

interface Dish { id: string; name: string; group: string; has_recipe: boolean; per_plate: number | null }
interface View {
  supply: { id: string; name: string; name_km: string | null; base_unit: string } | null;
  garnishes: Array<{ id: string; name: string; name_km: string | null }>;
  dishes: Dish[];
}

const one = (lang: Lang | undefined, km: string, en: string) => (lang === 'en' ? en : km);
/** Amount per plate as the chef types it: grams for kg items, ml for litres, pieces for 'each'. */
const smallUnit = (base: string) => (base === 'kg' ? 'g' : base === 'l' ? 'ml' : base === 'each' ? 'each' : base);
const toSmall = (perPlate: number, base: string) => (base === 'kg' || base === 'l' ? Math.round(perPlate * 1000 * 100) / 100 : perPlate);

export function GarnishScreen({ lang, onBack }: { lang?: Lang; onBack: () => void }) {
  const [view, setView] = useState<View | null>(null);
  const [supplyId, setSupplyId] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [ticked, setTicked] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  const load = useCallback((id: string | null) => {
    api.get('/purchasing/garnish', { params: id ? { supply: id } : {} })
      .then(({ data }: { data: View }) => {
        setView(data);
        const had = data.dishes.filter((d) => d.per_plate !== null);
        setTicked(new Set(had.map((d) => d.id)));
        if (data.supply && had.length) setAmount(String(toSmall(had[0].per_plate as number, data.supply.base_unit)));
      })
      .catch((error) => toast.error(errorText(error, 'Could not open')));
  }, []);
  useEffect(() => { load(supplyId); }, [load, supplyId]);

  const groups = useMemo(() => {
    const out: Array<{ name: string; dishes: Dish[] }> = [];
    for (const d of view?.dishes ?? []) {
      const g = out.find((x) => x.name === d.group);
      if (g) g.dishes.push(d); else out.push({ name: d.group, dishes: [d] });
    }
    return out;
  }, [view]);

  const supply = view?.supply ?? null;
  const unit = supply ? smallUnit(supply.base_unit) : 'g';
  const toggle = (id: string) => setTicked((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleGroup = (dishes: Dish[]) => setTicked((c) => {
    const n = new Set(c);
    const all = dishes.every((d) => n.has(d.id));
    for (const d of dishes) { if (all) n.delete(d.id); else n.add(d.id); }
    return n;
  });

  const save = () => {
    if (!supply) return;
    const q = Number(amount);
    if (!(q > 0)) { toast.error(one(lang, 'វាយបរិមាណក្នុងមួយចាន', 'Type the amount per plate')); return; }
    const had = new Set((view?.dishes ?? []).filter((d) => d.per_plate !== null).map((d) => d.id));
    setSaving(true);
    api.post('/purchasing/garnish', { supply_id: supply.id, quantity: q, unit, add: [...ticked], remove: [...had].filter((id) => !ticked.has(id)) })
      .then(({ data }) => {
        toast.success(one(lang, `បានរក្សាទុក · ${ticked.size} មុខម្ហូប`, `Saved · ${ticked.size} dish${ticked.size === 1 ? '' : 'es'}`));
        setView(data);
        setTicked(new Set((data.dishes as Dish[]).filter((d) => d.per_plate !== null).map((d) => d.id)));
      })
      .catch((error) => toast.error(errorText(error, 'Could not save')))
      .finally(() => setSaving(false));
  };

  return (
    <Phone title={one(lang, 'គ្រឿងលម្អ', 'Garnish')} sub={supply ? (lang === 'en' ? supply.name : supply.name_km || supply.name) : one(lang, 'ជ្រើសរើសមុខទំនិញ', 'Pick the item')} onBack={onBack}
      footer={supply && <Btn tone="green" className="w-full text-lg" disabled={saving} onClick={save}><Check className="size-5" /> {saving ? '…' : one(lang, `រក្សាទុក · ${ticked.size} មុខម្ហូប`, `Save · ${ticked.size} dish${ticked.size === 1 ? '' : 'es'}`)}</Btn>}>
      <section className="space-y-2 rounded-2xl border border-[#C1C8C2] bg-white p-3">
        <p className="text-sm font-semibold text-[#414844]">1 · {one(lang, 'គ្រឿងលម្អអ្វី?', 'Which garnish?')}</p>
        {(view?.garnishes.length ?? 0) > 0 && (
          <div className="flex flex-wrap gap-2">
            {view?.garnishes.map((g) => (
              <button key={g.id} type="button" onClick={() => { setAmount(''); setSupplyId(g.id); }}
                className={`flex min-h-10 items-center gap-1.5 rounded-full border px-4 text-base font-semibold ${supply?.id === g.id ? 'border-[#1B4332] bg-[#1B4332] text-white' : 'border-[#C1C8C2] bg-[#F3F4F1]'}`}>
                <Leaf className="size-4" /> {lang === 'en' ? g.name : g.name_km || g.name}
              </button>
            ))}
          </div>
        )}
        <ItemSearch placeholder={one(lang, 'ស្វែងរក ឧ. ជីវ៉ាន់ស៊ុយ ក្រូចឆ្មារ', 'Search, e.g. parsley, lime…')} onPick={(item) => { setAmount(''); setSupplyId(item.id); }} />
      </section>

      {supply && (
        <>
          <section className="flex items-center gap-3 rounded-2xl border border-[#C1C8C2] bg-white p-3">
            <p className="flex-1 text-sm font-semibold text-[#414844]">2 · {one(lang, 'បរិមាណក្នុងមួយចាន', 'Amount per plate')}</p>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="5"
              className="h-12 w-24 rounded-xl border border-[#C1C8C2] px-3 text-center text-xl font-bold" />
            <span className="w-12 text-lg font-semibold">{unit === 'each' ? one(lang, 'ដុំ', 'pc') : unit}</span>
          </section>

          <p className="px-1 text-sm font-semibold text-[#414844]">3 · {one(lang, 'ធីកមុខម្ហូបដែលដាក់វា', 'Tick the dishes that get it')}</p>
          {groups.map((g) => {
            const all = g.dishes.every((d) => ticked.has(d.id));
            const some = g.dishes.filter((d) => ticked.has(d.id)).length;
            return (
              <section key={g.name} className="overflow-hidden rounded-2xl border border-[#C1C8C2] bg-white">
                <div className="flex items-center justify-between gap-2 bg-[#E8F1EA] px-4 py-2.5">
                  <span className="font-bold">{g.name} <span className="ms-1 rounded-full bg-[#D5E7DB] px-2 py-0.5 text-xs font-semibold text-[#1B4332]">{some}/{g.dishes.length}</span></span>
                  <button type="button" onClick={() => toggleGroup(g.dishes)} className="rounded-full border border-[#1B4332] px-3 py-1 text-sm font-semibold text-[#1B4332]">
                    {all ? one(lang, 'ដកចេញទាំងអស់', 'None') : one(lang, 'ទាំងអស់', 'All')}
                  </button>
                </div>
                <div className="divide-y divide-[#E2E3E0]">
                  {g.dishes.map((d) => (
                    <button key={d.id} type="button" onClick={() => toggle(d.id)} className="flex w-full items-center gap-3 px-4 py-2.5 text-left">
                      <span className={`flex size-8 shrink-0 items-center justify-center rounded-lg border-2 ${ticked.has(d.id) ? 'border-[#1B4332] bg-[#1B4332] text-white' : 'border-[#C1C8C2] bg-white'}`}>
                        {ticked.has(d.id) && <Check className="size-5" />}
                      </span>
                      <span className="min-w-0 flex-1 text-base font-semibold">{d.name}</span>
                      {d.per_plate !== null && <span className="text-sm text-[#414844]">{toSmall(d.per_plate, supply.base_unit)} {unit === 'each' ? '' : unit}</span>}
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </>
      )}
    </Phone>
  );
}
