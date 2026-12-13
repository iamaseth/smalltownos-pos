'use client';

/**
 * BackStreet Riverside — Price sheet for a market vendor (or any vendor with no system).
 * Print: this vendor's items, or whole ingredient categories (Vegetables, Meat, Fish…) for a wet
 * market, plus 5 blank rows. Six boxes per price with a faint 8 in each; the vendor writes riel.
 * Then: a photo of the filled sheet is read (nothing saved yet), every number can be fixed, blank
 * rows are matched to an ingredient by a person, and Save keeps the prices for THIS vendor only.
 */
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import api from '@/lib/api';

interface Line { row: number; catalogItemId: string | null; supplyId: string | null; name: string; nameKm: string | null; unit: string; lastRiel: number | null; category?: string | null; blank?: boolean }
interface Sheet { id: string; vendorId: string; vendorName: string; rate: number; lines: Line[]; createdAt: string; createdBy: string; savedAt: string | null; categories: string[] | null }
interface ReadLine { row: number; name: string; unit: string; wasRiel: number | null; readRiel: number | null; changePct: number | null; check: boolean; blank: boolean; written: string | null }
interface Info { vendor: { id: string; name: string }; vendorItems: number; categories: { name: string; count: number }[]; sheets: { id: string; createdAt: string; createdBy: string; lines: number; savedAt: string | null }[] }
interface Found { id: string; name: string; nameKm: string | null; category: string | null }

const riel = (n: number | null) => (n == null ? '—' : `${n.toLocaleString('en-US')}៛`);
const errText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not reach the till. Try again.';
const when = (s: string) => new Date(`${s.replace(' ', 'T')}Z`).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Phone photos are big: shrink to 1600 px JPEG before sending. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85);
  } finally { URL.revokeObjectURL(url); }
}

export default function PriceSheetPageWrap() {
  return <Suspense fallback={<p className="p-4 text-sm">Loading…</p>}><PriceSheetPage /></Suspense>;
}

function PriceSheetPage() {
  const vendorId = useSearchParams().get('vendor') || '';
  const [info, setInfo] = useState<Info | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [mode, setMode] = useState<'vendor' | 'cats'>('cats');
  const [cats, setCats] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState<{ sheet: Sheet; qrSvg: string } | null>(null);
  const [entering, setEntering] = useState<Sheet | null>(null);

  const load = useCallback(() => {
    if (!vendorId) return;
    api.get<Info>(`/price-sheets/vendor/${vendorId}`).then(({ data }) => { setInfo(data); setMode(data.vendorItems > 0 ? 'vendor' : 'cats'); }).catch((e) => setErr(errText(e)));
  }, [vendorId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!printing) return;
    const t = setTimeout(() => window.print(), 300);
    return () => clearTimeout(t);
  }, [printing]);

  const make = () => {
    if (mode === 'cats' && cats.length === 0) { setErr('Tick at least one category.'); return; }
    setBusy(true); setErr(null);
    api.post<{ sheet: Sheet; qrSvg: string }>(`/price-sheets/vendor/${vendorId}`, { categories: mode === 'cats' ? cats : [] })
      .then(({ data }) => { setPrinting(data); load(); })
      .catch((e) => setErr(errText(e))).finally(() => setBusy(false));
  };
  const reprint = (id: string) => api.get<{ sheet: Sheet; qrSvg: string }>(`/price-sheets/${id}`).then(({ data }) => setPrinting({ ...data })).catch((e) => setErr(errText(e)));
  const enter = (id: string) => api.get<{ sheet: Sheet }>(`/price-sheets/${id}`).then(({ data }) => setEntering(data.sheet)).catch((e) => setErr(errText(e)));

  if (!vendorId) return <p className="p-4">Open a vendor and press “Price sheet”.</p>;
  return (
    <main className="mx-auto max-w-4xl space-y-4 p-4">
      <style>{`@media print { body * { visibility: hidden !important; } #print-sheet, #print-sheet * { visibility: visible !important; } #print-sheet { position: absolute; left: 0; top: 0; width: 100%; } @page { size: A4; margin: 10mm; } }`}</style>
      <div className="flex items-center justify-between gap-2 print:hidden">
        <div>
          <h1 className="text-2xl font-bold">Price sheet · តារាងតម្លៃ</h1>
          <p className="text-sm text-neutral-600">{info?.vendor.name ?? ''} · print a list, the vendor writes prices, take a photo, check, save.</p>
        </div>
        <Link href="/vendors" className="rounded-lg border border-neutral-300 px-3 py-2 text-sm font-semibold">Back to vendors</Link>
      </div>
      {err && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800 print:hidden">{err}</p>}

      {info && !entering && (
        <section className="space-y-3 rounded-2xl border border-neutral-200 bg-white p-4 print:hidden">
          <h2 className="font-bold">Print a new sheet</h2>
          <label className="flex items-center gap-2"><input type="radio" checked={mode === 'vendor'} disabled={info.vendorItems === 0} onChange={() => setMode('vendor')} /> This vendor&apos;s items ({info.vendorItems})</label>
          <label className="flex items-center gap-2"><input type="radio" checked={mode === 'cats'} onChange={() => setMode('cats')} /> Whole categories (for a wet market that may sell anything)</label>
          {mode === 'cats' && (
            <div className="grid grid-cols-2 gap-1 ps-6 sm:grid-cols-3">
              {info.categories.map((c) => (
                <label key={c.name} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={cats.includes(c.name)} onChange={(e) => setCats(e.target.checked ? [...cats, c.name] : cats.filter((x) => x !== c.name))} />
                  {c.name} <span className="text-neutral-500">({c.count})</span>
                </label>
              ))}
            </div>
          )}
          <p className="text-xs text-neutral-500">Every sheet ends with 5 blank rows where the vendor can write anything else they sell.</p>
          <button type="button" disabled={busy} onClick={make} className="h-11 rounded-xl bg-teal-700 px-5 font-semibold text-white">{busy ? 'Making…' : 'Make and print the sheet'}</button>
        </section>
      )}

      {info && !entering && info.sheets.length > 0 && (
        <section className="rounded-2xl border border-neutral-200 bg-white p-4 print:hidden">
          <h2 className="mb-2 font-bold">Sheets printed for this vendor</h2>
          <ul className="divide-y divide-neutral-100 text-sm">
            {info.sheets.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-mono font-semibold">{s.id}</span>
                <span className="text-neutral-600">{when(s.createdAt)} · {s.lines} rows · {s.createdBy}</span>
                {s.savedAt && <span className="rounded bg-emerald-50 px-2 text-xs text-emerald-800">prices saved {when(s.savedAt)}</span>}
                <span className="ms-auto flex gap-2">
                  <button type="button" onClick={() => reprint(s.id)} className="h-9 rounded-lg border border-neutral-300 px-3 font-semibold">Print again</button>
                  <button type="button" onClick={() => enter(s.id)} className="h-9 rounded-lg bg-neutral-900 px-3 font-semibold text-white">Enter prices</button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {entering && <EnterPrices sheet={entering} onDone={() => { setEntering(null); load(); }} />}
      {printing && <PrintSheet sheet={printing.sheet} qrSvg={printing.qrSvg} onClose={() => setPrinting(null)} />}
    </main>
  );
}

function PrintSheet({ sheet, qrSvg, onClose }: { sheet: Sheet; qrSvg: string; onClose: () => void }) {
  const box = 'inline-flex h-8 w-6 items-center justify-center rounded-sm border border-neutral-700 font-mono text-xl text-neutral-200 me-0.5';
  return (
    <section className="rounded-2xl border border-neutral-200 bg-white p-4">
      <div className="mb-3 flex gap-2 print:hidden">
        <button type="button" onClick={() => window.print()} className="h-10 rounded-lg bg-neutral-900 px-4 font-semibold text-white">Print</button>
        <button type="button" onClick={onClose} className="h-10 rounded-lg border border-neutral-300 px-4 font-semibold">Close</button>
      </div>
      <div id="print-sheet" className="bg-white text-[12px] text-black">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div>
            <p className="text-base font-bold">BackStreet Riverside · Price sheet · តារាងតម្លៃ</p>
            <p>Vendor · អ្នកលក់: <b>{sheet.vendorName}</b> &nbsp; Date · ថ្ងៃ: ____________</p>
            <p>Write one number in each box, in riel. Leave empty if you don&apos;t sell it. · សរសេរលេខមួយក្នុងប្រអប់នីមួយៗ (រៀល)។ ទុកទទេ បើមិនលក់។</p>
          </div>
          <div className="text-center">
            <div className="h-16 w-16" dangerouslySetInnerHTML={{ __html: qrSvg }} />
            <p className="font-mono text-[11px]">Sheet {sheet.id}</p>
          </div>
        </div>
        <table className="w-full border-collapse">
          <thead>
            <tr className="text-[11px] text-neutral-600"><th className="w-6 text-left">#</th><th className="text-left">Item · មុខទំនិញ</th><th className="w-14 text-left">Unit</th><th className="w-20 text-right">Last price</th><th className="w-48 text-right">New price ៛ · តម្លៃថ្មី</th></tr>
          </thead>
          <tbody>
            {sheet.lines.map((l) => (
              <tr key={l.row} className="border-t border-neutral-300" style={{ breakInside: 'avoid' }}>
                <td className="py-1">{l.row}</td>
                <td className="py-1">{l.blank ? <span className="inline-block w-full border-b border-dotted border-neutral-500">&nbsp;</span> : <>{l.name}{l.nameKm && <span className="block text-[11px] text-neutral-600">{l.nameKm}</span>}</>}</td>
                <td className="py-1">{l.blank ? '______' : l.unit}</td>
                <td className="py-1 text-right">{l.blank ? '' : riel(l.lastRiel)}</td>
                <td className="py-1 text-right whitespace-nowrap">{Array.from({ length: 6 }, (_, i) => <span key={i} className={box}>8</span>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function EnterPrices({ sheet, onDone }: { sheet: Sheet; onDone: () => void }) {
  const [rows, setRows] = useState<ReadLine[]>(() => sheet.lines.filter((l) => !l.blank).map((l) => ({ row: l.row, name: l.name, unit: l.unit, wasRiel: l.lastRiel, readRiel: null, changePct: null, check: false, blank: false, written: null })));
  const [values, setValues] = useState<Record<number, string>>({});
  const [picked, setPicked] = useState<Record<number, Found | null>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const read = async (f: File) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const photo = await shrink(f);
      const { data } = await api.post<{ sheetSeen: string | null; lines: ReadLine[] }>(`/price-sheets/${sheet.id}/read`, { photo });
      setRows(data.lines);
      setValues(Object.fromEntries(data.lines.filter((l) => l.readRiel).map((l) => [l.row, String(l.readRiel)])));
      const n = data.lines.filter((l) => l.readRiel).length;
      setMsg(`${n} prices read.${data.sheetSeen && data.sheetSeen !== sheet.id ? ` Careful: the photo looks like sheet ${data.sheetSeen}, not ${sheet.id}.` : ''} Check each one, fix any number, then save.`);
    } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
  };
  const change = (l: ReadLine) => {
    const v = Number(values[l.row]);
    if (!(v > 0)) return null;
    return l.wasRiel ? Math.round(((v - l.wasRiel) / l.wasRiel) * 1000) / 10 : null;
  };
  const save = () => {
    const prices = rows.filter((l) => Number(values[l.row]) > 0).map((l) => ({ row: l.row, riel: Number(values[l.row]), supplyId: l.blank ? picked[l.row]?.id : undefined }));
    if (prices.some((p, i) => rows.filter((l) => Number(values[l.row]) > 0)[i].blank && !p.supplyId)) { setErr('For each new item, choose which ingredient it is, or clear its price.'); return; }
    if (prices.length === 0) { setErr('No prices to save.'); return; }
    setBusy(true); setErr(null);
    api.post<{ saved: number; skipped: number }>(`/price-sheets/${sheet.id}/save`, { prices })
      .then(({ data }) => { setMsg(`${data.saved} prices saved for ${sheet.vendorName}.${data.skipped ? ` ${data.skipped} unchanged or skipped.` : ''}`); setTimeout(onDone, 1500); })
      .catch((e) => setErr(errText(e))).finally(() => setBusy(false));
  };

  return (
    <section className="space-y-3 rounded-2xl border border-neutral-200 bg-white p-4 print:hidden">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-bold">Enter prices · sheet <span className="font-mono">{sheet.id}</span> · {sheet.vendorName}</h2>
        <button type="button" onClick={onDone} className="ms-auto h-9 rounded-lg border border-neutral-300 px-3 text-sm font-semibold">Back</button>
      </div>
      <input ref={file} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void read(f); e.target.value = ''; }} />
      <button type="button" disabled={busy} onClick={() => file.current?.click()} className="h-11 rounded-xl bg-teal-700 px-5 font-semibold text-white">{busy ? 'Reading…' : 'Take or choose a photo of the filled sheet'}</button>
      <p className="text-xs text-neutral-500">Or type the numbers below. Nothing is saved until you press Save.</p>
      {msg && <p className="rounded-xl bg-emerald-50 p-2 text-sm text-emerald-900">{msg}</p>}
      {err && <p role="alert" className="rounded-xl bg-red-50 p-2 text-sm text-red-800">{err}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-neutral-500"><tr><th className="py-1 text-left">#</th><th className="text-left">Item</th><th className="text-left">Unit</th><th className="text-right">Was</th><th className="text-right">New ៛</th><th className="text-right">Change</th></tr></thead>
          <tbody>
            {rows.map((l) => {
              const pct = change(l);
              const flag = Number(values[l.row]) > 0 && (l.blank || (pct === null ? !l.wasRiel : Math.abs(pct) > 25));
              return (
                <tr key={l.row} className={`border-t border-neutral-100 ${flag ? 'bg-amber-50' : ''}`}>
                  <td className="py-1">{l.row}</td>
                  <td className="py-1">{l.blank ? <BlankRow written={l.written} picked={picked[l.row] ?? null} onPick={(f) => setPicked({ ...picked, [l.row]: f })} /> : l.name}</td>
                  <td>{l.unit}</td>
                  <td className="text-right tabular-nums">{riel(l.wasRiel)}</td>
                  <td className="text-right"><input inputMode="numeric" aria-label={`New price for row ${l.row}`} value={values[l.row] ?? ''} onChange={(e) => setValues({ ...values, [l.row]: e.target.value.replace(/\D/g, '').slice(0, 6) })} className="h-9 w-28 rounded-lg border border-neutral-300 px-2 text-right tabular-nums" /></td>
                  <td className="text-right text-xs">{flag ? <span className="rounded bg-amber-200 px-2 py-0.5 text-amber-900">{l.blank ? 'new item' : pct === null ? 'first price' : `${pct > 0 ? '+' : ''}${pct}% check`}</span> : pct !== null ? `${pct > 0 ? '+' : ''}${pct}%` : ''}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button type="button" disabled={busy} onClick={save} className="h-11 rounded-xl bg-neutral-900 px-5 font-semibold text-white">Save prices for {sheet.vendorName}</button>
    </section>
  );
}

function BlankRow({ written, picked, onPick }: { written: string | null; picked: Found | null; onPick: (f: Found | null) => void }) {
  const [q, setQ] = useState(written ?? '');
  const [found, setFound] = useState<Found[]>([]);
  useEffect(() => {
    const term = q.trim();
    if (!term || picked) { queueMicrotask(() => setFound([])); return; }
    const t = setTimeout(() => { api.get<Found[]>('/price-sheets/ingredients/find', { params: { q: term } }).then(({ data }) => setFound(data)).catch(() => setFound([])); }, 250);
    return () => clearTimeout(t);
  }, [q, picked]);
  if (picked) return <span>New item “{written}” → <b>{picked.name}</b> <button type="button" className="text-xs underline" onClick={() => onPick(null)}>change</button></span>;
  return (
    <div className="relative">
      <span className="text-xs text-neutral-500">Written: “{written || '?'}” · which ingredient is it?</span>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type to find" aria-label="Find the ingredient" className="block h-9 w-56 rounded-lg border border-neutral-300 px-2" />
      {found.length > 0 && (
        <ul className="absolute z-10 mt-1 w-64 rounded-lg border border-neutral-200 bg-white shadow-lg">
          {found.map((f) => <li key={f.id}><button type="button" onClick={() => onPick(f)} className="w-full px-2 py-1 text-left hover:bg-neutral-50">{f.name}{f.nameKm ? ` · ${f.nameKm}` : ''} <span className="text-xs text-neutral-500">{f.category}</span></button></li>)}
        </ul>
      )}
      <span className="text-xs text-neutral-500">Not there? Leave the price empty; add the ingredient in Inventory first.</span>
    </div>
  );
}
