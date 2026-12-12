'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Link2, Plus, Search, Sparkles, Upload, Unlink, Wand2 } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { parseCsv } from '@/lib/csv-table';

export interface VendorSummary {
  id: string;
  name: string;
  phone?: string | null;
  phone_2?: string | null;
  country_code?: string | null;
  contact_name?: string | null;
  telegram?: string | null;
}

export interface SupplyOption {
  id: string;
  name: string;
}

interface CatalogItem {
  id: string;
  code: string | null;
  barcode: string | null;
  name: string;
  name_km?: string | null;
  category: string | null;
  packing: string | null;
  pack_size: number | null;
  box_price: number | null;
  unit_price: number | null;
  retail_price: number | null;
  supply_id: string | null;
  supply_name: string | null;
}

interface ImportResult {
  added: number;
  updated: number;
  unchanged: number;
  skipped: Array<{ row: number; reason: string }>;
}

export interface VendorForm {
  name: string;
  contact_name: string;
  country_code: string;
  phone: string;
  phone_2: string;
  telegram: string;
  email: string;
  address: string;
  /** Credit days as typed ("" = not set, "0" = cash). Only shown where showTerms is on. */
  payment_terms_days?: string;
  /** Supplier price level we buy at, e.g. "offer". */
  price_tier?: string;
  /** Language of the vendor's order page: "" (Khmer, the default), "km" or "en". */
  language?: string;
}

interface PendingImport {
  fileName: string;
  rows: Record<string, unknown>[];
  priceColumns: string[];
  priceColumn: string;
  vendorChoice: string;
  newVendor: VendorForm;
  fromFile: boolean;
  result: ImportResult;
}

interface Suggestion {
  item_id: string;
  item_name: string;
  item_name_km?: string | null;
  item_code: string | null;
  kind: 'sure' | 'check' | 'new';
  reason: string;
  supply_id: string | null;
  supply_name: string | null;
}

const NEW = '__new__';
export const COUNTRY_CODES: Array<[string, string]> = [
  ['+855', 'Cambodia'], ['+66', 'Thailand'], ['+84', 'Vietnam'], ['+856', 'Laos'], ['+86', 'China'], ['+65', 'Singapore'],
  ['+60', 'Malaysia'], ['+63', 'Philippines'], ['+62', 'Indonesia'], ['+82', 'South Korea'], ['+81', 'Japan'], ['+91', 'India'],
  ['+61', 'Australia'], ['+44', 'UK'], ['+33', 'France'], ['+49', 'Germany'], ['+1', 'USA / Canada'],
];
export const emptyVendor: VendorForm = { name: '', contact_name: '', country_code: '+855', phone: '', phone_2: '', telegram: '', email: '', address: '' };
const money = (value: number | null) => (value === null ? '—' : `$${value.toFixed(2)}`);
const inputClass = 'w-full px-3 py-2 border border-border rounded-lg bg-card outline-none focus:ring-2 focus:ring-brand';

function errorMessage(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

async function fileToBody(file: File): Promise<{ rows?: Record<string, unknown>[]; file_base64?: string }> {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { file_base64: btoa(binary) };
  }
  if (/\.json$/i.test(file.name)) {
    const parsed = JSON.parse(await file.text()) as unknown;
    const rows = Array.isArray(parsed) ? parsed : (parsed as { products?: unknown })?.products;
    if (!Array.isArray(rows)) throw new Error('This JSON file has no product list');
    return { rows: rows as Record<string, unknown>[] };
  }
  const table = parseCsv(await file.text());
  const [header = [], ...data] = table;
  return {
    rows: data
      .filter((cells) => cells.some((cell) => cell.trim() !== ''))
      .map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? '']))),
  };
}

export function VendorFields({ value, onChange, showTerms = false }: { value: VendorForm; onChange: (next: VendorForm) => void; showTerms?: boolean }) {
  const field = (key: keyof VendorForm, label: string, placeholder = '') => (
    <label className="space-y-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <input type="text" value={value[key] ?? ''} placeholder={placeholder} onChange={(e) => onChange({ ...value, [key]: e.target.value })} className={inputClass} />
    </label>
  );
  const knownCode = COUNTRY_CODES.some(([code]) => code === value.country_code);
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {field('name', 'Vendor name *')}
      {field('contact_name', 'Contact person')}
      <label className="space-y-1 text-sm">
        <span className="text-muted-foreground">Country code</span>
        <select value={value.country_code || '+855'} onChange={(e) => onChange({ ...value, country_code: e.target.value })} className={inputClass}>
          {!knownCode && value.country_code && <option value={value.country_code}>{value.country_code}</option>}
          {COUNTRY_CODES.map(([code, country]) => <option key={code} value={code}>{code} {country}</option>)}
        </select>
      </label>
      {field('telegram', 'Telegram username (if they have one)', '@username')}
      {field('phone_2', 'Telegram number', '+855 12 345 678')}
      {field('phone', 'Phone', '+855 12 345 678')}
      {field('email', 'Email')}
      {field('address', 'Address')}
      {showTerms && (
        <>
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Payment terms (days of credit, 0 = cash)</span>
            <input type="number" min={0} max={365} inputMode="numeric" value={value.payment_terms_days ?? ''} placeholder="e.g. 7"
              onChange={(e) => onChange({ ...value, payment_terms_days: e.target.value })} className={inputClass} />
          </label>
          {field('price_tier', 'Price tier we buy at', 'e.g. offer')}
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">Order page language</span>
            <select value={value.language || 'km'} onChange={(e) => onChange({ ...value, language: e.target.value })} className={inputClass}>
              <option value="km">ខ្មែរ Khmer</option>
              <option value="en">English</option>
            </select>
          </label>
        </>
      )}
    </div>
  );
}

export const vendorPayload = (form: VendorForm) => Object.fromEntries(Object.entries(form).map(([key, val]) => [key, String(val ?? '').trim() || null]));

export default function VendorsTab({ vendors, supplies, onChanged, onVendorsChanged }: {
  vendors: VendorSummary[];
  supplies: SupplyOption[];
  onChanged: () => void;
  onVendorsChanged: () => Promise<void> | void;
}) {
  const [chosenVendorId, setVendorId] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; items: CatalogItem[] }>({ key: '', items: [] });
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<PendingImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [linkChoice, setLinkChoice] = useState('');
  const [addingVendor, setAddingVendor] = useState(false);
  const [vendorDraft, setVendorDraft] = useState<VendorForm>(emptyVendor);
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const fileInput = useRef<HTMLInputElement>(null);

  const vendorId = vendors.some((v) => v.id === chosenVendorId) ? chosenVendorId : (vendors[0]?.id ?? '');
  const vendor = vendors.find((v) => v.id === vendorId) ?? null;
  const loadKey = `${vendorId}:${reloadKey}`;
  const loading = Boolean(vendorId) && loaded.key !== loadKey;
  const items = useMemo(() => (loaded.key.startsWith(`${vendorId}:`) ? loaded.items : []), [loaded, vendorId]);
  const load = useCallback(() => setReloadKey((key) => key + 1), []);

  useEffect(() => {
    if (!vendorId) return;
    let cancelled = false;
    api.get(`/vendors/${vendorId}/catalog`)
      .then(({ data }) => { if (!cancelled) setLoaded({ key: loadKey, items: data.items || [] }); })
      .catch((err) => {
        if (cancelled) return;
        setLoaded({ key: loadKey, items: [] });
        toast.error(errorMessage(err, 'Could not load the catalogue'));
      });
    return () => { cancelled = true; };
  }, [vendorId, loadKey]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return items;
    return items.filter((item) => [item.name, item.code, item.barcode, item.category, item.supply_name]
      .some((value) => value && value.toLowerCase().includes(term)));
  }, [items, search]);

  const linkedCount = items.filter((item) => item.supply_id).length;

  const saveNewVendor = async () => {
    if (!vendorDraft.name.trim()) { toast.error('Enter the vendor name'); return; }
    setBusy(true);
    try {
      const { data } = await api.post('/vendors', vendorPayload(vendorDraft));
      await onVendorsChanged();
      setVendorId(data.vendor.id);
      setAddingVendor(false);
      setVendorDraft(emptyVendor);
      toast.success(`${data.vendor.name} added`);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not add the vendor'));
    } finally {
      setBusy(false);
    }
  };

  const preview = async (next: Omit<PendingImport, 'result'>) => {
    const { data } = await api.post('/vendors/catalog/import', {
      rows: next.rows,
      dry_run: true,
      price_column: next.priceColumn || undefined,
      vendor_id: next.vendorChoice && next.vendorChoice !== NEW ? next.vendorChoice : undefined,
    });
    setPending({ ...next, result: data.result });
  };

  const chooseFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const body = await fileToBody(file);
      const { data } = await api.post('/vendors/catalog/import', { ...body, dry_run: true });
      const detected = data.detected_vendor as Partial<VendorForm> | null;
      const choice = data.matched_vendor_id || (detected ? NEW : (vendorId || NEW));
      const detectedForm = Object.fromEntries(Object.entries(detected ?? {}).filter(([, v]) => v).map(([k, v]) => [k, String(v)]));
      await preview({
        fileName: file.name,
        rows: data.rows as Record<string, unknown>[],
        priceColumns: (data.price_columns || []) as string[],
        priceColumn: '',
        vendorChoice: choice,
        newVendor: { ...emptyVendor, ...detectedForm } as VendorForm,
        fromFile: Boolean(detected),
      });
    } catch (err) {
      toast.error(err instanceof Error && !('response' in err) ? err.message : errorMessage(err, 'Could not read this file'));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const changePending = async (patch: Partial<PendingImport>) => {
    if (!pending) return;
    const next = { ...pending, ...patch };
    setPending(next);
    if (patch.vendorChoice !== undefined || patch.priceColumn !== undefined) {
      try { await preview(next); } catch (err) { toast.error(errorMessage(err, 'Could not update the preview')); }
    }
  };

  const loadSuggestions = async (forVendor: string) => {
    try {
      const { data } = await api.get(`/vendors/${forVendor}/catalog/suggestions`);
      setSuggestions(data.suggestions || []);
      setChoices({});
    } catch (err) {
      toast.error(errorMessage(err, 'Could not load suggestions'));
    }
  };

  const confirmImport = async () => {
    if (!pending) return;
    const isNew = pending.vendorChoice === NEW;
    if (isNew && !pending.newVendor.name.trim()) { toast.error('Enter the vendor name'); return; }
    setBusy(true);
    try {
      const { data } = await api.post('/vendors/catalog/import', {
        rows: pending.rows,
        price_column: pending.priceColumn || undefined,
        ...(isNew ? { new_vendor: vendorPayload(pending.newVendor) } : { vendor_id: pending.vendorChoice }),
      });
      toast.success(`Catalogue saved: ${data.result.added} new, ${data.result.updated} updated`);
      setPending(null);
      if (isNew) await onVendorsChanged();
      setVendorId(data.vendor_id);
      load();
      onChanged();
      await loadSuggestions(data.vendor_id);
    } catch (err) {
      toast.error(errorMessage(err, 'Import failed'));
    } finally {
      setBusy(false);
    }
  };

  const linkOne = async (item: CatalogItem, create: boolean) => {
    if (!create && !linkChoice) { toast.error('Choose an ingredient first'); return; }
    setBusy(true);
    try {
      await api.post(`/vendors/${vendorId}/catalog/${item.id}/link`, create ? { create: true } : { supply_id: linkChoice });
      toast.success(create ? `${item.name} added to ingredients` : `${item.name} linked`);
      setLinkingId(null);
      setLinkChoice('');
      load();
      onChanged();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not link this item'));
    } finally {
      setBusy(false);
    }
  };

  const acceptSuggestions = async (list: Array<{ item_id: string; supply_id?: string | null; create?: boolean }>) => {
    if (list.length === 0) return;
    setBusy(true);
    try {
      const { data } = await api.post(`/vendors/${vendorId}/catalog/link-many`, { links: list });
      toast.success(`${data.result.linked} linked${data.result.failed.length ? `, ${data.result.failed.length} failed` : ''}`);
      const done = new Set(list.map((entry) => entry.item_id));
      setSuggestions((current) => (current ?? []).filter((s) => !done.has(s.item_id)));
      load();
      onChanged();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not link'));
    } finally {
      setBusy(false);
    }
  };

  const askAi = async (suggestion: Suggestion) => {
    setBusy(true);
    try {
      const { data } = await api.post(`/vendors/${vendorId}/catalog/${suggestion.item_id}/ai-suggest`, {});
      setSuggestions((current) => (current ?? []).map((s) => (s.item_id === suggestion.item_id ? data.suggestion : s)));
      setChoices((c) => { const next = { ...c }; delete next[suggestion.item_id]; return next; });
      if (!data.suggestion.supply_id) toast('The AI found no matching ingredient');
    } catch (err) {
      toast.error(errorMessage(err, 'AI is not available'));
    } finally {
      setBusy(false);
    }
  };

  const unlink = async (item: CatalogItem) => {
    try {
      await api.post(`/vendors/${vendorId}/catalog/${item.id}/unlink`, {});
      load();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not unlink'));
    }
  };

  const sureOnes = (suggestions ?? []).filter((s) => s.kind === 'sure' && s.supply_id);
  const badge = (kind: Suggestion['kind'], reason: string) => {
    const style = kind === 'sure' ? 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200'
      : kind === 'check' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200'
        : 'bg-muted text-muted-foreground';
    const label = kind === 'sure' ? 'Sure' : kind === 'check' ? 'Check' : 'New';
    return <span className={`rounded px-2 py-0.5 text-xs ${style}`}>{label} · {reason}</span>;
  };
  const contact = vendor
    ? [vendor.contact_name, vendor.phone && `${vendor.country_code || ''} ${vendor.phone}`.trim(), vendor.phone_2, vendor.telegram].filter(Boolean).join(' · ')
    : '';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        {vendors.length > 0 && (
          <select value={vendorId} onChange={(e) => {
            setVendorId(e.target.value); setLinkingId(null); setSuggestions(null);
            // A catalogue waiting to be saved goes to the vendor chosen here too, so the two boxes never disagree.
            if (pending) void changePending({ vendorChoice: e.target.value });
          }}
            aria-label="Vendor" className="min-w-48 px-3 py-2.5 bg-card border border-border rounded-lg outline-none focus:ring-2 focus:ring-brand">
            {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        )}
        {vendor && (
          <span className="text-sm text-muted-foreground">
            {contact || 'No contact saved'}{' · '}{items.length} items, {linkedCount} linked
          </span>
        )}
        <div className="ms-auto flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => { setAddingVendor((open) => !open); setVendorDraft(emptyVendor); }}>
            <Plus size={16} className="me-1" /> Add vendor
          </Button>
          {vendorId && (
            <Button variant="outline" onClick={() => void loadSuggestions(vendorId)} disabled={busy}>
              <Wand2 size={16} className="me-1" /> Suggested links
            </Button>
          )}
          <input ref={fileInput} type="file" accept=".csv,.xlsx,.json,text/csv,application/json" className="hidden" data-testid="catalogue-file"
            onChange={(e) => void chooseFile(e.target.files?.[0])} />
          <Button onClick={() => fileInput.current?.click()} disabled={busy}>
            <Upload size={16} className="me-1" /> Import catalogue
          </Button>
        </div>
      </div>

      {addingVendor && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-3">
          <p className="font-semibold">New vendor</p>
          <VendorFields value={vendorDraft} onChange={setVendorDraft} />
          <div className="flex gap-2">
            <Button onClick={() => void saveNewVendor()} disabled={busy}>Save vendor</Button>
            <Button variant="outline" onClick={() => setAddingVendor(false)}>Cancel</Button>
          </div>
        </div>
      )}

      {pending && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-3" role="status">
          <p className="font-semibold">Check before saving · {pending.fileName}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              <span className="text-muted-foreground">Vendor{pending.fromFile ? ' (found in the file)' : ''}</span>
              <select value={pending.vendorChoice} onChange={(e) => void changePending({ vendorChoice: e.target.value })} className={inputClass}>
                <option value={NEW}>+ New vendor</option>
                {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
            </label>
            {pending.priceColumns.length > 1 && (
              <label className="space-y-1 text-sm">
                <span className="text-muted-foreground">Your price (what you pay)</span>
                <select value={pending.priceColumn} onChange={(e) => void changePending({ priceColumn: e.target.value })} className={inputClass}>
                  <option value="">Automatic</option>
                  {pending.priceColumns.map((column) => <option key={column} value={column}>{column}</option>)}
                </select>
              </label>
            )}
          </div>
          {pending.vendorChoice === NEW && (
            <VendorFields value={pending.newVendor} onChange={(next) => void changePending({ newVendor: next })} />
          )}
          <p className="text-sm">
            <b>{pending.result.added}</b> new · <b>{pending.result.updated}</b> updated · {pending.result.unchanged} unchanged
            {pending.result.skipped.length > 0 && <> · <span className="text-amber-600">{pending.result.skipped.length} skipped</span></>}
          </p>
          {pending.result.skipped.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {pending.result.skipped.slice(0, 8).map((s) => `row ${s.row}: ${s.reason}`).join(' · ')}{pending.result.skipped.length > 8 ? ' …' : ''}
            </p>
          )}
          <p className="text-xs text-muted-foreground">Items are matched by code, then barcode. Nothing is deleted.</p>
          <div className="flex gap-2">
            <Button onClick={() => void confirmImport()} disabled={busy}>
              {pending.vendorChoice === NEW
                ? `Save catalogue to new vendor${pending.newVendor.name.trim() ? ` ${pending.newVendor.name.trim()}` : ''}`
                : `Save catalogue to ${vendors.find((v) => v.id === pending.vendorChoice)?.name ?? 'this vendor'}`}
            </Button>
            <Button variant="outline" onClick={() => setPending(null)} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}

      {suggestions && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold flex-1">Suggested links · {suggestions.length} unlinked</p>
            <Button size="sm" onClick={() => void acceptSuggestions(sureOnes.map((s) => ({ item_id: s.item_id, supply_id: s.supply_id })))} disabled={busy || sureOnes.length === 0}>
              <Check size={14} className="me-1" /> Accept all sure ({sureOnes.length})
            </Button>
            <Button size="sm" variant="outline" onClick={() => setSuggestions(null)}>Close</Button>
          </div>
          {suggestions.length === 0 ? (
            <p className="text-sm text-muted-foreground">Everything from this vendor is linked.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-muted-foreground">
                  <tr><th className="px-2 py-1.5">Vendor item</th><th className="px-2 py-1.5">POS ingredient</th><th className="px-2 py-1.5">Match</th><th className="px-2 py-1.5 text-right">Action</th></tr>
                </thead>
                <tbody>
                  {suggestions.map((s) => {
                    const choice = choices[s.item_id] ?? s.supply_id ?? '';
                    return (
                      <tr key={s.item_id} className="border-t border-border align-top">
                        <td className="px-2 py-2">{s.item_code ? `${s.item_code} · ` : ''}{s.item_name}{s.item_name_km && <div className="text-xs text-muted-foreground">{s.item_name_km}</div>}</td>
                        <td className="px-2 py-2">
                          <select value={choice} onChange={(e) => setChoices((c) => ({ ...c, [s.item_id]: e.target.value }))} aria-label={`Ingredient for ${s.item_name}`}
                            className="max-w-52 px-2 py-1 border border-border rounded-lg bg-card">
                            <option value="">— none —</option>
                            {supplies.map((supply) => <option key={supply.id} value={supply.id}>{supply.name}</option>)}
                          </select>
                        </td>
                        <td className="px-2 py-2">{badge(s.kind, s.reason)}</td>
                        <td className="px-2 py-2 text-right whitespace-nowrap space-x-1">
                          {choice
                            ? <Button size="sm" onClick={() => void acceptSuggestions([{ item_id: s.item_id, supply_id: choice }])} disabled={busy}>Accept</Button>
                            : <Button size="sm" variant="outline" onClick={() => void acceptSuggestions([{ item_id: s.item_id, create: true }])} disabled={busy}>Add new</Button>}
                          {s.kind !== 'sure' && (
                            <Button size="sm" variant="ghost" onClick={() => void askAi(s)} disabled={busy} title="Ask AI" aria-label="Ask AI"><Sparkles size={14} /></Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => setSuggestions((cur) => (cur ?? []).filter((x) => x.item_id !== s.item_id))}>Skip</Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-muted-foreground">Nothing links until you accept. Linked items stay linked on the next import.</p>
        </div>
      )}

      {vendors.length === 0 ? (
        <p className="py-8 text-center text-muted-foreground">No vendors yet. Import a catalogue file, or press Add vendor.</p>
      ) : (
        <>
          <div className="relative">
            <Search size={18} className="absolute start-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, code or barcode"
              className="w-full ps-10 pe-4 py-2.5 bg-card border border-border rounded-lg focus:ring-2 focus:ring-brand outline-none" />
          </div>
          {loading ? (
            <p className="py-8 text-center text-muted-foreground">Loading…</p>
          ) : shown.length === 0 ? (
            <p className="py-8 text-center text-muted-foreground">
              {items.length === 0 ? 'No catalogue yet. Import an Excel (.xlsx), CSV or JSON file from this vendor.' : 'No items match your search.'}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full text-sm">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Code</th><th className="px-3 py-2">Name</th><th className="px-3 py-2">Packing</th>
                    <th className="px-3 py-2 text-right">Box price</th><th className="px-3 py-2 text-right">Per item</th>
                    <th className="px-3 py-2 text-right">Retail</th><th className="px-3 py-2">POS ingredient</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((item) => (
                    <tr key={item.id} className="border-t border-border align-top">
                      <td className="px-3 py-2 whitespace-nowrap">{item.code || '—'}{item.barcode && <div className="text-xs text-muted-foreground">{item.barcode}</div>}</td>
                      <td className="px-3 py-2">{item.name}{item.name_km && <div className="text-sm">{item.name_km}</div>}{item.category && <div className="text-xs text-muted-foreground">{item.category}</div>}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{item.packing || (item.pack_size ? `${item.pack_size} per box` : '—')}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(item.box_price)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(item.unit_price)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{money(item.retail_price)}</td>
                      <td className="px-3 py-2">
                        {item.supply_id ? (
                          <span className="inline-flex items-center gap-1 text-green-700 dark:text-green-400">
                            <Link2 size={14} /> {item.supply_name || 'Linked'}
                            <button type="button" onClick={() => void unlink(item)} title="Unlink" className="ms-1 text-muted-foreground hover:text-foreground"><Unlink size={14} /></button>
                          </span>
                        ) : linkingId === item.id ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <select value={linkChoice} onChange={(e) => setLinkChoice(e.target.value)} aria-label="Ingredient to link"
                              className="max-w-44 px-2 py-1 border border-border rounded-lg bg-card">
                              <option value="">Choose ingredient…</option>
                              {supplies.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                            </select>
                            <Button size="sm" onClick={() => void linkOne(item, false)} disabled={busy}>Link</Button>
                            <Button size="sm" variant="outline" onClick={() => void linkOne(item, true)} disabled={busy}><Plus size={14} className="me-1" />Add new</Button>
                            <button type="button" className="text-xs text-muted-foreground" onClick={() => setLinkingId(null)}>Cancel</button>
                          </div>
                        ) : (
                          <Button size="sm" variant="outline" onClick={() => { setLinkingId(item.id); setLinkChoice(''); }}>Link or add</Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
