'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Link2, Plus, Search, Upload, Unlink } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { parseCsv } from '@/lib/csv-table';

export interface VendorSummary {
  id: string;
  name: string;
  phone?: string | null;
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
  dry_run: boolean;
}

interface PendingImport {
  fileName: string;
  body: { rows?: Record<string, string>[]; file_base64?: string };
  preview: ImportResult;
}

const money = (value: number | null) => (value === null ? '—' : `$${value.toFixed(2)}`);

function errorMessage(err: unknown, fallback: string): string {
  const response = (err as { response?: { data?: { error?: string } } })?.response;
  return response?.data?.error || fallback;
}

async function fileToBody(file: File): Promise<{ rows?: Record<string, string>[]; file_base64?: string }> {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { file_base64: btoa(binary) };
  }
  const table = parseCsv(await file.text());
  const [header = [], ...data] = table;
  const rows = data
    .filter((cells) => cells.some((cell) => cell.trim() !== ''))
    .map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ''])));
  return { rows };
}

export default function VendorsTab({ vendors, supplies, onChanged }: {
  vendors: VendorSummary[];
  supplies: SupplyOption[];
  onChanged: () => void;
}) {
  const [chosenVendorId, setVendorId] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; items: CatalogItem[] }>({ key: '', items: [] });
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<PendingImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [linkChoice, setLinkChoice] = useState('');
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

  const chooseFile = async (file: File | undefined) => {
    if (!file || !vendorId) return;
    setBusy(true);
    try {
      const body = await fileToBody(file);
      const { data } = await api.post(`/vendors/${vendorId}/catalog/import`, { ...body, dry_run: true });
      setPending({ fileName: file.name, body, preview: data.result });
    } catch (err) {
      toast.error(errorMessage(err, 'Could not read this file'));
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const confirmImport = async () => {
    if (!pending || !vendorId) return;
    setBusy(true);
    try {
      const { data } = await api.post(`/vendors/${vendorId}/catalog/import`, pending.body);
      toast.success(`Catalogue saved: ${data.result.added} new, ${data.result.updated} updated`);
      setPending(null);
      load();
      onChanged();
    } catch (err) {
      toast.error(errorMessage(err, 'Import failed'));
    } finally {
      setBusy(false);
    }
  };

  const link = async (item: CatalogItem, create: boolean) => {
    if (!vendorId) return;
    if (!create && !linkChoice) {
      toast.error('Choose an ingredient first');
      return;
    }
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

  const unlink = async (item: CatalogItem) => {
    if (!vendorId) return;
    try {
      await api.post(`/vendors/${vendorId}/catalog/${item.id}/unlink`, {});
      load();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not unlink'));
    }
  };

  if (vendors.length === 0) {
    return <p className="py-8 text-center text-muted-foreground">Add a vendor first (Vendors button above), then import their catalogue here.</p>;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <select value={vendorId} onChange={(e) => { setVendorId(e.target.value); setPending(null); setLinkingId(null); }}
          aria-label="Vendor"
          className="min-w-48 px-3 py-2.5 bg-card border border-border rounded-lg outline-none focus:ring-2 focus:ring-brand">
          {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        {vendor && (
          <span className="text-sm text-muted-foreground">
            {[vendor.contact_name, vendor.phone, vendor.telegram].filter(Boolean).join(' · ') || 'No contact saved'}
            {' · '}{items.length} items, {linkedCount} linked
          </span>
        )}
        <div className="ms-auto">
          <input ref={fileInput} type="file" accept=".csv,.xlsx,text/csv" className="hidden" data-testid="catalogue-file"
            onChange={(e) => void chooseFile(e.target.files?.[0])} />
          <Button onClick={() => fileInput.current?.click()} disabled={busy}>
            <Upload size={16} className="me-1" /> Import catalogue
          </Button>
        </div>
      </div>

      {pending && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-2" role="status">
          <p className="font-semibold">Check before saving · {pending.fileName}</p>
          <p className="text-sm">
            <b>{pending.preview.added}</b> new · <b>{pending.preview.updated}</b> updated · {pending.preview.unchanged} unchanged
            {pending.preview.skipped.length > 0 && <> · <span className="text-amber-600">{pending.preview.skipped.length} skipped</span></>}
          </p>
          {pending.preview.skipped.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {pending.preview.skipped.slice(0, 8).map((s) => `row ${s.row}: ${s.reason}`).join(' · ')}
              {pending.preview.skipped.length > 8 ? ' …' : ''}
            </p>
          )}
          <p className="text-xs text-muted-foreground">Items are matched by code, then barcode. Nothing is deleted.</p>
          <div className="flex gap-2">
            <Button onClick={confirmImport} disabled={busy}>Save catalogue</Button>
            <Button variant="outline" onClick={() => setPending(null)} disabled={busy}>Cancel</Button>
          </div>
        </div>
      )}

      <div className="relative">
        <Search size={18} className="absolute start-3 top-1/2 -translate-y-1/2 text-gray-400" />
        <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, code or barcode"
          className="w-full ps-10 pe-4 py-2.5 bg-card border border-border rounded-lg focus:ring-2 focus:ring-brand outline-none" />
      </div>

      {loading ? (
        <p className="py-8 text-center text-muted-foreground">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="py-8 text-center text-muted-foreground">
          {items.length === 0 ? 'No catalogue yet. Import an Excel (.xlsx) or CSV file from this vendor.' : 'No items match your search.'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Code</th>
                <th className="px-3 py-2">Name</th>
                <th className="px-3 py-2">Packing</th>
                <th className="px-3 py-2 text-right">Box price</th>
                <th className="px-3 py-2 text-right">Per item</th>
                <th className="px-3 py-2 text-right">Retail</th>
                <th className="px-3 py-2">POS ingredient</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => (
                <tr key={item.id} className="border-t border-border align-top">
                  <td className="px-3 py-2 whitespace-nowrap">{item.code || '—'}{item.barcode && <div className="text-xs text-muted-foreground">{item.barcode}</div>}</td>
                  <td className="px-3 py-2">{item.name}{item.category && <div className="text-xs text-muted-foreground">{item.category}</div>}</td>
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
                        <Button size="sm" onClick={() => void link(item, false)} disabled={busy}>Link</Button>
                        <Button size="sm" variant="outline" onClick={() => void link(item, true)} disabled={busy}><Plus size={14} className="me-1" />Add new</Button>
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
    </div>
  );
}
