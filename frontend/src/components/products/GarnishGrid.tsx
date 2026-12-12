'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Citrus, Flame, Leaf, Plus, Printer, Salad, Sprout, X } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';

interface Column { id: string; name: string; name_km: string | null; base_unit: string; quantity: number; unit: string }
interface Dish { id: string; name: string; name_km: string | null; group: string; has_recipe: boolean; ticks: Record<string, number> }
interface Grid { columns: Column[]; dishes: Dish[] }

/** A small picture for each garnish, so the columns stay narrow. */
function GarnishIcon({ name, className }: { name: string; className?: string }) {
  const n = name.toLowerCase();
  if (/lime|lemon|orange/.test(n)) return <Citrus className={className} aria-hidden="true" />;
  if (/chil|pepper/.test(n)) return <Flame className={className} aria-hidden="true" />;
  if (/onion|scallion|chive|leek/.test(n)) return <Sprout className={className} aria-hidden="true" />;
  if (/parsley|coriander|basil|mint|dill|herb|leaf|leaves/.test(n)) return <Leaf className={className} aria-hidden="true" />;
  return <Salad className={className} aria-hidden="true" />;
}

const unitText = (unit: string) => (unit === 'each' ? 'pc' : unit);
const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Garnish grid (Products → Recipes): tick which garnishes go on which dish, all at once.
 * Tick boxes on the left, dish names (Khmer and English) on the right, the garnish row pinned on top.
 */
export default function GarnishGrid({ onClose, onSaved }: { onClose: () => void; onSaved?: () => void }) {
  const [grid, setGrid] = useState<Grid | null>(null);
  const [ticks, setTicks] = useState<Record<string, Set<string>>>({});
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<Array<{ id: string; name: string; name_km?: string | null }>>([]);
  const [khmerFor, setKhmerFor] = useState<Dish | null>(null);
  const [khmerText, setKhmerText] = useState('');

  const take = useCallback((data: Grid) => {
    setGrid(data);
    const next: Record<string, Set<string>> = {};
    for (const c of data.columns) next[c.id] = new Set(data.dishes.filter((d) => d.ticks[c.id] !== undefined).map((d) => d.id));
    setTicks(next);
    setAmounts(Object.fromEntries(data.columns.map((c) => [c.id, String(c.quantity)])));
  }, []);

  const load = useCallback((add?: string) => {
    api.get('/purchasing/garnish-grid', { params: add ? { add } : {} })
      .then(({ data }) => {
        if (!add) { take(data as Grid); return; }
        // Keep what was ticked so far; just add the new column.
        const g = data as Grid;
        setGrid((old) => (old ? { ...old, columns: g.columns } : g));
        setTicks((old) => ({ ...Object.fromEntries(g.columns.map((c) => [c.id, new Set(g.dishes.filter((d) => d.ticks[c.id] !== undefined).map((d) => d.id))])), ...old }));
        setAmounts((old) => ({ ...Object.fromEntries(g.columns.map((c) => [c.id, String(c.quantity)])), ...old }));
      })
      .catch(() => toast.error('Could not open the garnish list'));
  }, [take]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!adding || search.trim().length < 2) return;
    const timer = setTimeout(() => {
      api.get('/purchasing/items', { params: { q: search.trim() } })
        .then(({ data }) => setFound((data.items || []).slice(0, 8)))
        .catch(() => setFound([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [adding, search]);

  const groups = useMemo(() => {
    const out: Array<{ name: string; dishes: Dish[] }> = [];
    for (const d of grid?.dishes ?? []) {
      const last = out[out.length - 1];
      if (last && last.name === d.group) last.dishes.push(d); else out.push({ name: d.group, dishes: [d] });
    }
    return out;
  }, [grid]);

  const changes = useMemo(() => {
    if (!grid) return 0;
    let n = 0;
    for (const c of grid.columns) {
      const now = ticks[c.id] ?? new Set<string>();
      for (const d of grid.dishes) if ((d.ticks[c.id] !== undefined) !== now.has(d.id)) n += 1;
      if (Number(amounts[c.id]) !== c.quantity) n += 1;
    }
    return n;
  }, [grid, ticks, amounts]);

  const toggle = (columnId: string, dishId: string) => setTicks((old) => {
    const set = new Set(old[columnId] ?? []);
    if (set.has(dishId)) set.delete(dishId); else set.add(dishId);
    return { ...old, [columnId]: set };
  });

  const save = async () => {
    if (!grid) return;
    for (const c of grid.columns) {
      const q = Number(amounts[c.id]);
      if (!Number.isFinite(q) || q <= 0) { toast.error(`Set the amount per plate for ${c.name}`); return; }
    }
    setSaving(true);
    try {
      const { data } = await api.post('/purchasing/garnish-grid', {
        columns: grid.columns.map((c) => ({ id: c.id, quantity: Number(amounts[c.id]), unit: c.unit })),
        ticks: Object.fromEntries(grid.columns.map((c) => [c.id, [...(ticks[c.id] ?? [])]])),
        before: Object.fromEntries(grid.columns.map((c) => [c.id, c.quantity])),
      });
      take(data as Grid);
      toast.success('Garnishes saved to the recipes');
      onSaved?.();
    } catch {
      toast.error('Could not save. Nothing was changed.');
    } finally {
      setSaving(false);
    }
  };

  const saveKhmer = async () => {
    if (!khmerFor) return;
    try {
      await api.put('/purchasing/dish-khmer', { items: [{ id: khmerFor.id, name_km: khmerText }] });
      setGrid((g) => (g ? { ...g, dishes: g.dishes.map((d) => (d.id === khmerFor.id ? { ...d, name_km: khmerText.trim() || null } : d)) } : g));
      setKhmerFor(null);
    } catch {
      toast.error('Could not save the Khmer name');
    }
  };

  /** A sheet for the chef: today's ticks, empty boxes to tick by hand, room for notes. */
  const print = () => {
    if (!grid) return;
    const head = grid.columns.map((c) => `<th><div class="km">${esc(c.name_km || c.name)}</div><div>${esc(c.name)}</div><div class="amt">${esc(amounts[c.id] || String(c.quantity))} ${esc(unitText(c.unit))}</div></th>`).join('');
    const body = groups.map((g) => `<tr class="grp"><td colspan="${grid.columns.length + 1}">${esc(g.name)}</td></tr>` + g.dishes.map((d) => {
      const cells = grid.columns.map((c) => `<td class="box">${ticks[c.id]?.has(d.id) ? '☑' : '☐'}</td>`).join('');
      return `<tr>${cells}<td class="dish"><div class="km">${esc(d.name_km || '')}</div><div>${esc(d.name)}</div></td></tr>`;
    }).join('')).join('');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Garnish check</title><style>
      @page{size:A4;margin:10mm}
      body{font-family:"Noto Sans","Noto Sans Khmer",system-ui,sans-serif;font-size:11pt;color:#111}
      h1{font-size:16pt;margin:0 0 1mm} p{margin:0 0 4mm;color:#333}
      table{border-collapse:collapse;width:100%} thead{display:table-header-group} tr{break-inside:avoid}
      th{font-size:9pt;font-weight:600;padding:1.5mm;border-bottom:1.5px solid #333;width:17mm;text-align:center;vertical-align:bottom}
      th.d{text-align:left;width:auto}
      td{border-bottom:1px solid #ccc;padding:1.5mm} td.box{text-align:center;font-size:14pt;line-height:1;padding:0.5mm}
      td.dish{height:7mm;padding:1mm 1.5mm} .km{font-family:"Noto Sans Khmer",sans-serif} .amt{color:#1F4E9A}
      tr.grp td{background:#eee;font-weight:600;font-size:10pt}
    </style></head><body><h1>Garnish check · ពិនិត្យគ្រឿងលម្អ</h1>
      <p>Chef: tick what goes on each dish, cross out what doesn't. Write any change to the amount at the top.</p>
      <table><thead><tr>${head}<th class="d">Dish · ម្ហូប</th></tr></thead><tbody>${body}</tbody></table></body></html>`;
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    if (!doc || !frame.contentWindow) { frame.remove(); return; }
    doc.open(); doc.write(html); doc.close();
    frame.contentWindow.focus();
    frame.contentWindow.print();
    setTimeout(() => frame.remove(), 60000);
  };

  const cols = grid?.columns ?? [];
  const template = `repeat(${cols.length}, 56px) minmax(170px, 1fr)`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="garnish-title" data-testid="garnish-grid"
        className="flex max-h-[94vh] w-full max-w-3xl flex-col rounded-xl bg-white text-[#1A1C1A] shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
          <h2 id="garnish-title" className="me-auto flex items-center gap-2 text-lg font-bold"><Leaf className="size-5 text-[#2D6A4F]" aria-hidden="true" /> គ្រឿងលម្អ · Garnish</h2>
          <Button variant="outline" size="sm" onClick={print} disabled={!grid}><Printer size={16} className="me-1" /> Print for the chef</Button>
          <Button variant="outline" size="sm" onClick={() => { setAdding(true); setSearch(''); setFound([]); }}><Plus size={16} className="me-1" /> Add garnish</Button>
          <button type="button" onClick={onClose} aria-label="Close" className="flex size-9 items-center justify-center rounded-md hover:bg-neutral-100"><X size={18} /></button>
        </div>

        {adding && (
          <div className="border-b bg-[#F3F4F1] px-4 py-3">
            <div className="flex gap-2">
              <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Basil, mint, lemon…"
                aria-label="Find an ingredient to add as a garnish" className="h-10 flex-1 rounded-md border border-[#C1C8C2] bg-white px-3" />
              <Button variant="ghost" onClick={() => setAdding(false)}>Cancel</Button>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {found.filter((f) => !cols.some((c) => c.id === f.id)).map((f) => (
                <button key={f.id} type="button" onClick={() => { setAdding(false); load(f.id); }}
                  className="rounded-full border border-[#C1C8C2] bg-white px-3 py-1.5 text-sm font-semibold">{f.name}{f.name_km ? ` · ${f.name_km}` : ''}</button>
              ))}
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto">
          {!grid ? <p className="p-6 text-center text-[#414844]">Loading…</p> : cols.length === 0 ? (
            <p className="p-6 text-center text-[#414844]">No garnishes yet. Tap <b>Add garnish</b> to choose parsley, coriander, lime…</p>
          ) : (
            <div className="min-w-max">
              <div className="sticky top-0 z-20 grid border-b-2 border-[#C1C8C2] bg-white" style={{ gridTemplateColumns: template }}>
                {cols.map((c) => (
                  <div key={c.id} className="flex flex-col items-center px-0.5 pb-1.5 pt-2 text-center">
                    <GarnishIcon name={c.name} className="size-6 text-[#2D6A4F]" />
                    <span className="mt-0.5 line-clamp-1 text-[11px] leading-tight">{c.name_km || ' '}</span>
                    <span className="line-clamp-1 text-[11px] leading-tight text-[#414844]">{c.name}</span>
                    <label className="mt-1 flex items-center gap-0.5 text-[11px] text-[#1F4E9A]">
                      <input value={amounts[c.id] ?? ''} inputMode="decimal" aria-label={`${c.name} per plate`}
                        onChange={(e) => setAmounts((a) => ({ ...a, [c.id]: e.target.value }))}
                        className="h-6 w-9 rounded border border-[#C1C8C2] text-center text-[12px]" />{unitText(c.unit)}
                    </label>
                  </div>
                ))}
                <div className="sticky right-0 flex items-end bg-white px-3 pb-2 text-[12px] text-[#414844]">ម្ហូប · Dish</div>
              </div>
              {groups.map((g) => (
                <div key={g.name}>
                  <div className="sticky top-[92px] z-10 bg-[#F3F4F1] px-3 py-1 text-[12px] font-semibold text-[#414844]">{g.name}</div>
                  {g.dishes.map((d) => (
                    <div key={d.id} className="grid items-center border-b border-[#E3E6E1]" style={{ gridTemplateColumns: template }}>
                      {cols.map((c) => {
                        const on = ticks[c.id]?.has(d.id) ?? false;
                        const own = on && d.ticks[c.id] !== undefined && d.ticks[c.id] !== c.quantity ? d.ticks[c.id] : null;
                        return (
                          <button key={c.id} type="button" role="checkbox" aria-checked={on} aria-label={`${c.name} on ${d.name}`}
                            onClick={() => toggle(c.id, d.id)} className="flex h-12 flex-col items-center justify-center">
                            <span className={`flex size-7 items-center justify-center rounded-md border-2 ${on ? 'border-[#2D6A4F] bg-[#2D6A4F] text-white' : 'border-[#9AA39C] bg-white'}`}>
                              {on && <Check size={18} strokeWidth={3} />}
                            </span>
                            {own !== null && <span className="text-[10px] leading-none text-[#1F4E9A]">{own}{unitText(c.unit)}</span>}
                          </button>
                        );
                      })}
                      <button type="button" onClick={() => { setKhmerFor(d); setKhmerText(d.name_km || ''); }} title="Tap to set the Khmer name"
                        className="sticky right-0 flex h-12 flex-col justify-center bg-white px-3 text-start">
                        <span className={`line-clamp-1 text-[14px] leading-tight ${d.name_km ? '' : 'text-[#9AA39C]'}`}>{d.name_km || 'ឈ្មោះខ្មែរ?'}</span>
                        <span className="line-clamp-1 text-[12px] leading-tight text-[#414844]">{d.name}</span>
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 border-t px-4 py-3">
          <span className="me-auto text-sm text-[#414844]">{changes === 0 ? 'No changes' : `${changes} change${changes === 1 ? '' : 's'}`}</span>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button onClick={() => { void save(); }} disabled={saving || changes === 0}>{saving ? 'Saving…' : 'រក្សាទុក · Save'}</Button>
        </div>
      </div>

      {khmerFor && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4" onClick={(e) => { e.stopPropagation(); setKhmerFor(null); }}>
          <div role="dialog" aria-modal="true" aria-label="Khmer name" className="w-full max-w-sm rounded-xl bg-white p-4" onClick={(e) => e.stopPropagation()}>
            <p className="text-sm text-[#414844]">Khmer name for</p>
            <p className="mb-2 font-semibold">{khmerFor.name}</p>
            <input autoFocus value={khmerText} onChange={(e) => setKhmerText(e.target.value)} maxLength={120} aria-label="Khmer name"
              className="h-11 w-full rounded-md border border-[#C1C8C2] px-3 text-[16px]" />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setKhmerFor(null)}>Cancel</Button>
              <Button onClick={() => { void saveKhmer(); }}>Save</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
