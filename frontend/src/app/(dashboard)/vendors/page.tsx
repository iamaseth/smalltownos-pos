'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { Edit, Mail, MapPin, Phone, Plus, Search, Send, Upload } from 'lucide-react';
import { VendorImport } from '@/components/purchasing/VendorImport';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { VendorFields, emptyVendor, vendorPayload, type VendorForm } from '@/components/inventory/VendorsTab';
import { VendorPayment } from '@/components/purchasing/VendorPayment';
import { PAY_STYLE, Pill, STATUS_LABEL, day, dollars, errorMessage, moneyTotal, payState, telegramContact, withCountryCode } from '@/components/purchasing/format';

interface VendorRow {
  id: string;
  name: string;
  contact_name: string | null;
  phone: string | null;
  phone_2: string | null;
  country_code: string | null;
  telegram: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  payment_terms_days: number | null;
  price_tier: string | null;
  language: string | null;
  is_active: number;
  listing_count: number;
  linked_count: number;
  order_count: number;
  last_order_at: string | null;
  owed_usd_cents: number;
  owed_khr_riel: number;
  unpaid_count: number;
  overdue_count: number;
}

interface Listing {
  id: string;
  code: string | null;
  name: string;
  name_km?: string | null;
  packing: string | null;
  box_price: number | null;
  supply_id: string | null;
  supply_name: string | null;
  updated_at: string;
}

interface OrderRow {
  id: number;
  number: string;
  kind: string;
  status: string;
  created_at: string;
  received_at: string | null;
  total_usd_cents: number;
  total_khr_riel: number;
  payment_status: string | null;
  due_date: string | null;
  paid_at: string | null;
  vendor_invoice_number: string | null;
  line_count: number;
}

interface PaymentRow {
  id: number;
  number: string;
  paid_at: string | null;
  paid_with: string | null;
  total_usd_cents: number;
  total_khr_riel: number;
  vendor_invoice_number: string | null;
  paid_by_name: string | null;
}

interface Profile {
  vendor: VendorRow;
  listings: Listing[];
  orders: OrderRow[];
  payments: PaymentRow[];
}

const inputClass = 'w-full px-3 py-2 border border-border rounded-lg bg-card outline-none focus:ring-2 focus:ring-brand';

function termsLabel(days: number | null): string {
  if (days === null) return '—';
  return days === 0 ? 'Cash' : `${days} days`;
}

function phoneText(v: { country_code: string | null; phone: string | null }): string {
  return withCountryCode(v.phone, v.country_code);
}

function TelegramLink({ vendor, button = false }: { vendor: { telegram: string | null; phone_2: string | null; country_code: string | null }; button?: boolean }) {
  const contact = telegramContact(vendor);
  if (!contact) return button ? null : <>—</>;
  return (
    <a href={contact.href} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}
      className={button
        ? 'inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1'
        : 'inline-flex items-center gap-1 whitespace-nowrap text-sky-700 hover:underline dark:text-sky-300'}>
      <Send size={14} /> {contact.label}
    </a>
  );
}

function formFrom(v: VendorRow): VendorForm {
  return {
    name: v.name, contact_name: v.contact_name ?? '', country_code: v.country_code ?? '+855', phone: v.phone ?? '', phone_2: v.phone_2 ?? '',
    telegram: v.telegram ?? '', email: v.email ?? '', address: v.address ?? '',
    payment_terms_days: v.payment_terms_days === null ? '' : String(v.payment_terms_days), price_tier: v.price_tier ?? '', language: v.language ?? 'km',
  };
}

export default function VendorsPage() {
  const [listKey, setListKey] = useState(0);
  const [loaded, setLoaded] = useState<{ key: number; vendors: VendorRow[] }>({ key: -1, vendors: [] });
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [profileKey, setProfileKey] = useState(0);
  const [loadedProfile, setLoadedProfile] = useState<{ key: string; data: Profile } | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; form: VendorForm; active: boolean; notes: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const paySave = useRef<(() => Promise<void>) | null>(null);

  const vendors = loaded.vendors;
  const loading = loaded.key !== listKey;
  const profileFor = openId ? `${openId}:${profileKey}` : '';
  const profile = loadedProfile && loadedProfile.key === profileFor ? loadedProfile.data : null;
  const load = useCallback(() => setListKey((k) => k + 1), []);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/vendors/overview')
      .then(({ data }) => { if (!cancelled) setLoaded({ key: listKey, vendors: data.vendors || [] }); })
      .catch((err) => {
        if (cancelled) return;
        setLoaded({ key: listKey, vendors: [] });
        toast.error(errorMessage(err, 'Could not load vendors'));
      });
    return () => { cancelled = true; };
  }, [listKey]);

  useEffect(() => {
    if (!openId) return;
    let cancelled = false;
    api.get(`/vendors/${openId}/profile`)
      .then(({ data }) => { if (!cancelled) setLoadedProfile({ key: `${openId}:${profileKey}`, data }); })
      .catch((err) => { if (!cancelled) toast.error(errorMessage(err, 'Could not load this vendor')); });
    return () => { cancelled = true; };
  }, [openId, profileKey]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    return vendors.filter((v) => (showInactive || v.is_active)
      && (!term || [v.name, v.contact_name, v.phone, v.phone_2, v.telegram, v.email].some((x) => x && x.toLowerCase().includes(term))));
  }, [vendors, search, showInactive]);

  const owedTotal = useMemo(() => vendors.reduce((sum, v) => ({ usd: sum.usd + v.owed_usd_cents, khr: sum.khr + v.owed_khr_riel }), { usd: 0, khr: 0 }), [vendors]);
  const overdueVendors = vendors.filter((v) => v.overdue_count > 0).length;

  const save = async () => {
    if (!editing) return;
    if (!editing.form.name.trim()) { toast.error('Enter the vendor name'); return; }
    setSaving(true);
    try {
      const body = { ...vendorPayload(editing.form), notes: editing.notes.trim() || null, ...(editing.id ? { is_active: editing.active } : {}) };
      if (editing.id) {
        await api.put(`/vendors/${editing.id}`, body);
        await paySave.current?.();
      }
      else {
        const { data } = await api.post('/vendors', body);
        setOpenId(data.vendor.id);
      }
      toast.success(editing.id ? 'Vendor saved' : 'Vendor added');
      setEditing(null);
      load();
      setProfileKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not save the vendor'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Vendors</h1>
          <p className="text-sm text-muted-foreground">Who we buy from, what they sell, and what we owe them.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setImporting(true)}>
            <Upload size={16} className="me-1" /> Import vendors
          </Button>
          <Button onClick={() => setEditing({ id: null, form: { ...emptyVendor, payment_terms_days: '', price_tier: '' }, active: true, notes: '' })}>
            <Plus size={16} className="me-1" /> Add vendor
          </Button>
        </div>
      </div>
      <VendorImport open={importing} onClose={() => setImporting(false)} onDone={load} />

      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">Active vendors</div>
          <div className="text-2xl font-bold">{vendors.filter((v) => v.is_active).length}</div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">We owe (unpaid bills)</div>
          <div className="text-2xl font-bold">{moneyTotal(owedTotal.usd, owedTotal.khr)}</div>
        </div>
        <div className="rounded-xl border border-border bg-card p-3">
          <div className="text-xs text-muted-foreground">Vendors with overdue bills</div>
          <div className={`text-2xl font-bold ${overdueVendors ? 'text-red-600' : ''}`}>{overdueVendors}</div>
        </div>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="relative min-w-[240px] flex-1">
          <Search size={16} className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, contact, phone, Telegram or email" className={`${inputClass} ps-9`} />
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> Show inactive
        </label>
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-start text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-start">Vendor</th>
              <th className="px-3 py-2 text-start">Telegram</th>
              <th className="px-3 py-2 text-start">Contact person</th>
              <th className="px-3 py-2 text-start">Phone</th>
              <th className="px-3 py-2 text-start">Email</th>
              <th className="px-3 py-2 text-start">Address</th>
              <th className="px-3 py-2 text-end">Catalogue</th>
              <th className="px-3 py-2 text-start">Terms</th>
              <th className="px-3 py-2 text-end">We owe</th>
              <th className="px-3 py-2 text-start">Status</th>
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={10} className="px-3 py-8 text-center text-muted-foreground">Loading…</td></tr>}
            {!loading && shown.length === 0 && (
              <tr><td colSpan={10} className="px-3 py-8 text-center text-muted-foreground">{vendors.length ? 'No vendor matches your search.' : 'No vendors yet. Press Add vendor, or import a price list in Vendor Catalogues.'}</td></tr>
            )}
            {shown.map((v) => (
              <tr key={v.id} onClick={() => setOpenId(v.id)} className="cursor-pointer border-t border-border hover:bg-muted/40">
                <td className="px-3 py-2 font-semibold">{v.name}</td>
                <td className="px-3 py-2"><TelegramLink vendor={v} /></td>
                <td className="px-3 py-2">{v.contact_name || '—'}</td>
                <td className="px-3 py-2 whitespace-nowrap">{phoneText(v) || '—'}</td>
                <td className="px-3 py-2">{v.email || '—'}</td>
                <td className="max-w-[180px] truncate px-3 py-2" title={v.address ?? ''}>{v.address || '—'}</td>
                <td className="px-3 py-2 text-end tabular-nums">{v.listing_count}{v.listing_count ? <span className="text-xs text-muted-foreground"> ({v.linked_count} linked)</span> : null}</td>
                <td className="px-3 py-2">{termsLabel(v.payment_terms_days)}</td>
                <td className="px-3 py-2 text-end tabular-nums">
                  {v.unpaid_count ? <span className={v.overdue_count ? 'font-semibold text-red-600' : ''}>{moneyTotal(v.owed_usd_cents, v.owed_khr_riel)}</span> : '—'}
                </td>
                <td className="px-3 py-2">
                  <Pill className={v.is_active ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' : 'bg-muted text-muted-foreground'}>{v.is_active ? 'Active' : 'Inactive'}</Pill>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Sheet open={Boolean(openId)} onOpenChange={(open) => { if (!open) setOpenId(null); }}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
          {!profile ? (
            <div className="p-6 text-muted-foreground">Loading…</div>
          ) : (
            <>
              <SheetHeader>
                <SheetTitle className="flex items-center gap-2 text-xl">
                  {profile.vendor.name}
                  {!profile.vendor.is_active && <Pill className="bg-muted text-muted-foreground">Inactive</Pill>}
                </SheetTitle>
                <SheetDescription>
                  {[profile.vendor.contact_name, termsLabel(profile.vendor.payment_terms_days) !== '—' ? `Terms: ${termsLabel(profile.vendor.payment_terms_days)}` : null,
                    profile.vendor.price_tier ? `Price tier: ${profile.vendor.price_tier}` : null].filter(Boolean).join(' · ') || 'No contact details yet'}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-4 pb-6">
                <div className="flex flex-wrap gap-2 text-sm">
                  {profile.vendor.phone && <a className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1" href={`tel:${phoneText(profile.vendor).replace(/\s/g, '')}`}><Phone size={14} /> {phoneText(profile.vendor)}</a>}
                  <TelegramLink vendor={profile.vendor} button />
                  {profile.vendor.email && <a className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1" href={`mailto:${profile.vendor.email}`}><Mail size={14} /> {profile.vendor.email}</a>}
                  {profile.vendor.address && <span className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1"><MapPin size={14} /> {profile.vendor.address}</span>}
                  <Link className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 font-semibold" href={`/vendors/price-sheet?vendor=${profile.vendor.id}`}>Price sheet</Link>
                  <Button variant="outline" size="sm" className="ms-auto" onClick={() => setEditing({ id: profile.vendor.id, form: formFrom(profile.vendor), active: Boolean(profile.vendor.is_active), notes: profile.vendor.notes ?? '' })}>
                    <Edit size={14} className="me-1" /> Edit vendor
                  </Button>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">We owe</div><div className="font-bold">{moneyTotal(profile.vendor.owed_usd_cents, profile.vendor.owed_khr_riel)}</div></div>
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">Unpaid / overdue bills</div><div className={`font-bold ${profile.vendor.overdue_count ? 'text-red-600' : ''}`}>{profile.vendor.unpaid_count} / {profile.vendor.overdue_count}</div></div>
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">Last order</div><div className="font-bold">{day(profile.vendor.last_order_at)}</div></div>
                </div>
                {profile.vendor.notes && <p className="rounded-lg bg-muted/50 p-2 text-sm">{profile.vendor.notes}</p>}

                <Tabs defaultValue="catalogue">
                  <TabsList>
                    <TabsTrigger value="catalogue">Catalogue ({profile.listings.length})</TabsTrigger>
                    <TabsTrigger value="orders">Purchases ({profile.orders.length})</TabsTrigger>
                    <TabsTrigger value="payments">Payments ({profile.payments.length})</TabsTrigger>
                  </TabsList>
                  <TabsContent value="catalogue">
                    <div className="mb-2 flex justify-end">
                      <Link className="text-sm font-semibold text-brand underline" href={`/vendor-catalogues?vendor=${profile.vendor.id}`}>Open in Vendor Catalogues →</Link>
                    </div>
                    {profile.listings.length === 0 ? <p className="py-4 text-sm text-muted-foreground">No catalogue yet. Import this vendor&apos;s price list in Vendor Catalogues.</p> : (
                      <table className="w-full text-sm">
                        <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pe-2 text-start">Code</th><th className="py-1 pe-2 text-start">Product</th><th className="py-1 pe-2 text-start">Package</th><th className="py-1 pe-2 text-end">Price</th><th className="py-1 pe-2 text-start">Our ingredient</th></tr></thead>
                        <tbody>
                          {profile.listings.map((l) => (
                            <tr key={l.id} className="border-t border-border">
                              <td className="py-1 pe-2 font-mono text-xs">{l.code || '—'}</td>
                              <td className="py-1 pe-2">{l.name}{l.name_km && <div className="text-xs text-muted-foreground">{l.name_km}</div>}</td>
                              <td className="py-1 pe-2">{l.packing || '—'}</td>
                              <td className="py-1 pe-2 text-end tabular-nums">{dollars(l.box_price)}</td>
                              <td className="py-1">{l.supply_name ? l.supply_name : <span className="text-muted-foreground">Not linked</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </TabsContent>
                  <TabsContent value="orders">
                    {profile.orders.length === 0 ? <p className="py-4 text-sm text-muted-foreground">No purchases from this vendor yet.</p> : (
                      <table className="w-full text-sm">
                        <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pe-2 text-start">Order</th><th className="py-1 pe-2 text-start">Invoice</th><th className="py-1 pe-2 text-start">Date</th><th className="py-1 pe-2 text-start">Status</th><th className="py-1 pe-2 text-end">Total</th><th className="py-1 pe-2 text-start">Payment</th></tr></thead>
                        <tbody>
                          {profile.orders.map((o) => {
                            const pay = payState(o);
                            return (
                              <tr key={o.id} className="border-t border-border">
                                <td className="py-1 pe-2"><Link className="font-semibold underline" href={`/purchase-orders?order=${o.id}`}>{o.number}</Link></td>
                                <td className="py-1 pe-2">{o.vendor_invoice_number || '—'}</td>
                                <td className="py-1 pe-2">{day(o.received_at || o.created_at)}</td>
                                <td className="py-1 pe-2">{STATUS_LABEL[o.status] ?? o.status}</td>
                                <td className="py-1 pe-2 text-end tabular-nums">{moneyTotal(o.total_usd_cents, o.total_khr_riel)}</td>
                                <td className="py-1">{pay ? <Pill className={PAY_STYLE[pay]}>{pay === 'paid' ? 'Paid' : pay === 'overdue' ? `Overdue · due ${day(o.due_date)}` : `Due ${day(o.due_date)}`}</Pill> : '—'}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </TabsContent>
                  <TabsContent value="payments">
                    {profile.payments.length === 0 ? <p className="py-4 text-sm text-muted-foreground">No payments recorded yet.</p> : (
                      <table className="w-full text-sm">
                        <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pe-2 text-start">Paid on</th><th className="py-1 pe-2 text-start">Order</th><th className="py-1 pe-2 text-start">Invoice</th><th className="py-1 pe-2 text-start">How</th><th className="py-1 pe-2 text-start">By</th><th className="py-1 pe-2 text-end">Amount</th></tr></thead>
                        <tbody>
                          {profile.payments.map((p) => (
                            <tr key={p.id} className="border-t border-border">
                              <td className="py-1 pe-2">{day(p.paid_at)}</td>
                              <td className="py-1 pe-2">{p.number}</td>
                              <td className="py-1 pe-2">{p.vendor_invoice_number || '—'}</td>
                              <td className="py-1 pe-2">{p.paid_with === 'till' ? 'From the till' : p.paid_with === 'other' ? 'Other' : '—'}</td>
                              <td className="py-1 pe-2">{p.paid_by_name || '—'}</td>
                              <td className="py-1 text-end tabular-nums">{moneyTotal(p.total_usd_cents, p.total_khr_riel)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </TabsContent>
                </Tabs>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader><DialogTitle>{editing?.id ? 'Edit vendor' : 'Add vendor'}</DialogTitle></DialogHeader>
          {editing && (
            <div className="space-y-3">
              <VendorFields value={editing.form} onChange={(form) => setEditing({ ...editing, form })} showTerms />
              <label className="block space-y-1 text-sm">
                <span className="text-muted-foreground">Notes</span>
                <textarea value={editing.notes} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} rows={2} className={inputClass} placeholder="Delivery days, minimum order…" />
              </label>
              {editing.id && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={editing.active} onChange={(e) => setEditing({ ...editing, active: e.target.checked })} /> Active (we still buy from this vendor)
                </label>
              )}
              {editing.id
                ? <VendorPayment vendorId={editing.id} saveRef={paySave} />
                : <p className="text-xs text-muted-foreground">Save the vendor first, then add how we pay them.</p>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
