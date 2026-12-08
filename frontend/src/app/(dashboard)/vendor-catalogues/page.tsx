'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import toast from 'react-hot-toast';
import { ImagePlus, Search, Upload } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import VendorsTab, { type SupplyOption, type VendorSummary } from '@/components/inventory/VendorsTab';
import { Pill, day, dollars, errorMessage, perUnitLabel } from '@/components/purchasing/format';
import { PhotoDialog, PhotoThumb, shrinkPhoto } from '@/components/purchasing/ItemPhoto';

interface CatalogRow {
  id: string;
  vendor_id: string;
  vendor_name: string;
  code: string | null;
  barcode: string | null;
  name: string;
  name_km: string | null;
  category: string | null;
  packing: string | null;
  pack_size: number | null;
  holds_quantity: number | null;
  box_price: number | null;
  retail_price: number | null;
  supply_id: string | null;
  supply_name: string | null;
  supply_unit: string | null;
  updated_at: string;
  match_status: 'linked' | 'not_linked';
  price_per_base_unit: number | null;
  photo_v: string | null;
}

const inputClass = 'px-3 py-2 border border-border rounded-lg bg-card outline-none focus:ring-2 focus:ring-brand';

function packageQty(row: CatalogRow): string {
  if (row.holds_quantity && row.supply_unit) {
    const unit = row.supply_unit === 'each' ? (row.holds_quantity === 1 ? 'item' : 'items') : row.supply_unit;
    return `${row.holds_quantity.toLocaleString()} ${unit}`;
  }
  if (row.pack_size && row.pack_size > 1) return `${row.pack_size} per box`;
  return '—';
}

export default function VendorCataloguesPage() {
  return <Suspense fallback={null}><VendorCatalogues /></Suspense>;
}

function VendorCatalogues() {
  const searchParams = useSearchParams();
  const [tab, setTab] = useState('all');
  const [loaded, setLoaded] = useState<{ key: string; items: CatalogRow[] }>({ key: '', items: [] });
  const [vendorId, setVendorId] = useState(() => searchParams.get('vendor') ?? '');
  const [status, setStatus] = useState<'' | 'linked' | 'not_linked'>('');
  const [search, setSearch] = useState('');
  const [vendors, setVendors] = useState<VendorSummary[]>([]);
  const [supplies, setSupplies] = useState<SupplyOption[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [photoRow, setPhotoRow] = useState<CatalogRow | null>(null);
  const [uploading, setUploading] = useState(false);

  const loadVendors = useCallback(async () => {
    const { data } = await api.get('/vendors');
    setVendors(data.vendors || []);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.get('/vendors').then(({ data }) => { if (!cancelled) setVendors(data.vendors || []); })
      .catch((err) => { if (!cancelled) toast.error(errorMessage(err, 'Could not load vendors')); });
    api.get('/supplies').then(({ data }) => { if (!cancelled) setSupplies((data.supplies || []).map((s: SupplyOption) => ({ id: s.id, name: s.name }))); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [reloadKey]);

  const listKey = `${vendorId}|${status}|${search.trim()}|${reloadKey}`;
  const loading = loaded.key !== listKey;
  const items = loaded.items;
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      api.get('/vendors/catalog/all', { params: { vendor_id: vendorId || undefined, status: status || undefined, q: search.trim() || undefined } })
        .then(({ data }) => { if (!cancelled) setLoaded({ key: listKey, items: data.items || [] }); })
        .catch((err) => {
          if (cancelled) return;
          setLoaded({ key: listKey, items: [] });
          toast.error(errorMessage(err, 'Could not load the catalogues'));
        });
    }, search ? 250 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [vendorId, status, search, listKey]);

  // Price comparison: for each of our ingredients, the cheapest vendor listing per base unit.
  const cheapest = useMemo(() => {
    const best = new Map<string, { id: string; price: number; count: number }>();
    for (const row of items) {
      if (!row.supply_id || row.price_per_base_unit === null) continue;
      const current = best.get(row.supply_id);
      if (!current) best.set(row.supply_id, { id: row.id, price: row.price_per_base_unit, count: 1 });
      else {
        current.count += 1;
        if (row.price_per_base_unit < current.price) { current.id = row.id; current.price = row.price_per_base_unit; }
      }
    }
    return best;
  }, [items]);

  const linkedCount = items.filter((i) => i.match_status === 'linked').length;
  const changed = () => setReloadKey((k) => k + 1);
  const photoSrc = (row: CatalogRow) => (row.photo_v ? `${api.defaults.baseURL}/vendors/catalog-photo/${row.id}?v=${row.photo_v}` : null);

  /** Many photos for the chosen vendor, matched by file name: barcode or vendor code (e.g. 8849300470845.jpg). */
  const uploadPhotos = async (fileList: FileList | null) => {
    if (!fileList?.length || !vendorId) return;
    setUploading(true);
    try {
      const files = await Promise.all(Array.from(fileList).slice(0, 300).map(async (file) => ({ name: file.name, data: await shrinkPhoto(file) })));
      const { data } = await api.post(`/vendors/${vendorId}/catalog/photos`, { files });
      if (data.unmatched?.length) toast(`${data.matched} photos added. No product found for: ${data.unmatched.slice(0, 5).join(', ')}${data.unmatched.length > 5 ? '…' : ''}`, { duration: 8000 });
      else toast.success(`${data.matched} photos added`);
      changed();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not add the photos'));
    } finally {
      setUploading(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Vendor Catalogues</h1>
          <p className="text-sm text-muted-foreground">Every vendor&apos;s products and prices. Linking a product to one of our ingredients is always your choice.</p>
        </div>
        <Button onClick={() => setTab('import')}><Upload size={16} className="me-1" /> Import or update a catalogue</Button>
      </div>

      <Tabs value={tab} onValueChange={(next) => { setTab(next); if (next === 'all') changed(); }}>
        <TabsList>
          <TabsTrigger value="all">All products</TabsTrigger>
          <TabsTrigger value="import">Import &amp; match</TabsTrigger>
        </TabsList>

        <TabsContent value="all">
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="relative min-w-[240px] flex-1">
              <Search size={16} className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search product (English or Khmer), vendor code, barcode or ingredient" className={`${inputClass} w-full ps-9`} />
            </div>
            <select value={vendorId} onChange={(e) => setVendorId(e.target.value)} className={inputClass} aria-label="Vendor">
              <option value="">All vendors</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
            <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} className={inputClass} aria-label="Match status">
              <option value="">All match statuses</option>
              <option value="linked">Linked to an ingredient</option>
              <option value="not_linked">Not linked yet</option>
            </select>
            {vendorId ? (
              <label className={`inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border px-3 py-2 text-sm font-semibold ${uploading ? 'opacity-50' : ''}`} title="Name each photo with the product's barcode or vendor code, e.g. 8849300470845.jpg">
                <ImagePlus size={16} /> {uploading ? 'Adding photos…' : 'Add photos (by barcode)'}
                <input type="file" accept="image/*" multiple className="sr-only" disabled={uploading} onChange={(e) => { void uploadPhotos(e.target.files); e.target.value = ''; }} />
              </label>
            ) : <span className="text-xs text-muted-foreground">Choose a vendor to add photos in bulk</span>}
            <span className="text-sm text-muted-foreground">{items.length} products · {linkedCount} linked</span>
          </div>

          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-start">Product (English / Khmer)</th>
                  <th className="px-3 py-2 text-start">Vendor</th>
                  <th className="px-3 py-2 text-start">Vendor code</th>
                  <th className="px-3 py-2 text-start">Package</th>
                  <th className="px-3 py-2 text-end">Package qty</th>
                  <th className="px-3 py-2 text-end">Purchase price</th>
                  <th className="px-3 py-2 text-end">Price per unit</th>
                  <th className="px-3 py-2 text-start">Our ingredient</th>
                  <th className="px-3 py-2 text-start">Match</th>
                  <th className="px-3 py-2 text-start">Last updated</th>
                </tr>
              </thead>
              <tbody>
                {loading && items.length === 0 && <tr><td colSpan={10} className="px-3 py-8 text-center text-muted-foreground">Loading…</td></tr>}
                {!loading && items.length === 0 && (
                  <tr><td colSpan={10} className="px-3 py-8 text-center text-muted-foreground">
                    {search || vendorId || status ? 'No product matches these filters.' : 'No catalogues yet. Press "Import or update a catalogue" to add a vendor\'s price list.'}
                  </td></tr>
                )}
                {items.map((row) => {
                  const best = row.supply_id ? cheapest.get(row.supply_id) : undefined;
                  const isCheapest = Boolean(best && best.count > 1 && best.id === row.id);
                  return (
                    <tr key={row.id} className="border-t border-border">
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-3">
                          <PhotoThumb src={photoSrc(row)} size={44} onClick={() => setPhotoRow(row)} />
                          <div>
                            <div className="font-medium">{row.name}</div>
                            {row.name_km && <div className="text-sm">{row.name_km}</div>}
                            {row.category && <div className="text-xs text-muted-foreground">{row.category}</div>}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{row.vendor_name}</td>
                      <td className="px-3 py-2 font-mono text-xs">{row.code || '—'}</td>
                      <td className="px-3 py-2">{row.packing || '—'}</td>
                      <td className="px-3 py-2 text-end tabular-nums whitespace-nowrap">{packageQty(row)}</td>
                      <td className="px-3 py-2 text-end tabular-nums">{dollars(row.box_price)}</td>
                      <td className="px-3 py-2 text-end tabular-nums whitespace-nowrap">
                        {perUnitLabel(row.price_per_base_unit, row.supply_unit)}
                        {isCheapest && <div><Pill className="bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">Cheapest</Pill></div>}
                      </td>
                      <td className="px-3 py-2">{row.supply_name || <span className="text-muted-foreground">—</span>}</td>
                      <td className="px-3 py-2">
                        {row.match_status === 'linked'
                          ? <Pill className="bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">Linked</Pill>
                          : <Pill className="bg-muted text-muted-foreground">Not linked</Pill>}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{day(row.updated_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            To link products to our ingredients (Sure / Check / New suggestions), open <button type="button" className="underline" onClick={() => setTab('import')}>Import &amp; match</button>.
            Vendor codes stay with the vendor and never change our own ingredient codes.
          </p>
        </TabsContent>

        <TabsContent value="import">
          <VendorsTab vendors={vendors} supplies={supplies} onChanged={changed} onVendorsChanged={loadVendors} />
        </TabsContent>
      </Tabs>
      {photoRow && (
        <PhotoDialog
          title={`${photoRow.name} · ${photoRow.vendor_name}`}
          src={photoSrc(photoRow)}
          onSave={async (data) => {
            await api.put(`/vendors/${photoRow.vendor_id}/catalog/${photoRow.id}/photo`, { data });
            toast.success(photoRow.supply_id ? 'Photo saved (also on the linked ingredient if it had none)' : 'Photo saved');
            changed();
          }}
          onRemove={async () => {
            await api.delete(`/vendors/${photoRow.vendor_id}/catalog/${photoRow.id}/photo`);
            changed();
          }}
          onClose={() => setPhotoRow(null)}
        />
      )}
    </div>
  );
}
