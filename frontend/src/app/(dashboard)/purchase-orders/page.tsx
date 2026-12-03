'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { Copy, ExternalLink, Send } from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { PAY_STYLE, Pill, STATUS_LABEL, day, errorMessage, moneyTotal, payState, telegramContact } from '@/components/purchasing/format';

interface OrderRow {
  id: number;
  number: string;
  kind: 'order' | 'market' | 'other';
  status: string;
  vendor_id: string | null;
  vendor_name: string | null;
  created_at: string;
  received_at: string | null;
  total_usd_cents: number;
  total_khr_riel: number;
  paid_with: string | null;
  payment_status: string | null;
  due_date: string | null;
  paid_at: string | null;
  vendor_invoice_number: string | null;
  vendor_invoice_date: string | null;
  line_count: number;
  items_summary: string | null;
  created_by_name: string | null;
}

interface OrderLine {
  id: number;
  description: string;
  quantity: number | null;
  unit: string | null;
  received_quantity: number | null;
  price_minor: number | null;
  price_currency: 'USD' | 'KHR' | null;
  vendor_answer: 'have' | 'changed' | 'unavailable' | null;
  vendor_quantity: number | null;
  vendor_price_minor: number | null;
}

interface VendorLinkInfo { expires_at: string; opened_at: string | null; ready_at: string | null; note: string | null; live: boolean }

interface OrderDetail extends OrderRow {
  note: string | null;
  delivery_note_number: string | null;
  delivered_by: string | null;
  lines: OrderLine[];
}

interface VendorOption { id: string; name: string; telegram: string | null; phone_2: string | null; country_code: string | null }

const STATUS_TABS: Array<[string, string]> = [
  ['', 'All'], ['draft,ordered,confirmed', 'Waiting to arrive'], ['received', 'Received'], ['cancelled', 'Cancelled'],
];
const PAYMENT_FILTERS: Array<[string, string]> = [['', 'Any payment'], ['unpaid', 'Unpaid'], ['overdue', 'Overdue'], ['paid', 'Paid']];
const KIND_LABEL: Record<string, string> = { order: 'Order', market: 'Market', other: 'Other spend' };
const inputClass = 'px-3 py-2 border border-border rounded-lg bg-card outline-none focus:ring-2 focus:ring-brand';

function priceText(minor: number | null, currency: 'USD' | 'KHR' | null): string {
  if (minor === null || !currency) return '—';
  return currency === 'USD' ? moneyTotal(minor, 0) : moneyTotal(0, minor);
}

/** The vendor's value, with ours crossed out (small and faded) when they changed it. */
function Changed({ ours, theirs }: { ours: string; theirs: string | null }) {
  if (theirs === null || theirs === ours) return <>{ours}</>;
  return <><span className="font-semibold text-amber-700 dark:text-amber-300">{theirs}</span> <span className="text-xs text-muted-foreground line-through">{ours}</span></>;
}

export default function PurchaseOrdersPage() {
  return <Suspense fallback={null}><PurchaseOrders /></Suspense>;
}

function initialOrderId(value: string | null): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function PurchaseOrders() {
  const searchParams = useSearchParams();
  const { currentTenant } = useAuthStore();
  const canPay = tenantCan(currentTenant, 'purchasing.receive');
  const [loaded, setLoaded] = useState<{ key: string; orders: OrderRow[] }>({ key: '', orders: [] });
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState('');
  const [payment, setPayment] = useState('');
  const [vendorId, setVendorId] = useState('');
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [openId, setOpenId] = useState<number | null>(() => initialOrderId(searchParams.get('order')));
  const [loadedDetail, setLoadedDetail] = useState<OrderDetail | null>(null);
  const [paying, setPaying] = useState(false);
  const [link, setLink] = useState<{ orderId: number; info: VendorLinkInfo | null; url: string | null } | null>(null);
  const [linking, setLinking] = useState(false);
  const canOrder = tenantCan(currentTenant, 'purchasing.order');

  const listKey = `${status}|${payment}|${vendorId}|${reloadKey}`;
  const loading = loaded.key !== listKey;
  const orders = loaded.orders;
  const detail = loadedDetail && loadedDetail.id === openId ? loadedDetail : null;

  useEffect(() => {
    let cancelled = false;
    api.get('/purchasing/vendors').then(({ data }) => { if (!cancelled) setVendors(data.vendors || []); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.get('/purchasing/orders', { params: { status: status || undefined, payment: payment || undefined, vendor_id: vendorId || undefined, limit: 500 } })
      .then(({ data }) => { if (!cancelled) setLoaded({ key: listKey, orders: data.orders || [] }); })
      .catch((err) => {
        if (cancelled) return;
        setLoaded({ key: listKey, orders: [] });
        toast.error(errorMessage(err, 'Could not load purchase orders'));
      });
    return () => { cancelled = true; };
  }, [status, payment, vendorId, listKey]);

  useEffect(() => {
    if (openId === null) return;
    let cancelled = false;
    api.get(`/purchasing/orders/${openId}`)
      .then(({ data }) => { if (!cancelled) { setLoadedDetail(data.order); setLink({ orderId: data.order.id, info: data.vendor_link ?? null, url: null }); } })
      .catch((err) => { if (!cancelled) toast.error(errorMessage(err, 'Could not open this order')); });
    return () => { cancelled = true; };
  }, [openId]);

  const pay = async (paidWith: 'till' | 'other') => {
    if (!detail) return;
    setPaying(true);
    try {
      const { data } = await api.post(`/purchasing/orders/${detail.id}/pay`, { paid_with: paidWith });
      setLoadedDetail(data.order);
      toast.success(paidWith === 'till' ? 'Paid from the till' : 'Marked as paid');
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not mark this bill paid'));
    } finally {
      setPaying(false);
    }
  };

  const detailPay = detail ? payState(detail) : null;
  const linkState = link && detail && link.orderId === detail.id ? link : null;
  const detailVendor = detail ? vendors.find((v) => v.id === detail.vendor_id) ?? null : null;
  const vendorTelegram = detailVendor ? telegramContact(detailVendor) : null;
  const canLink = Boolean(detail && canOrder && detail.kind === 'order' && detail.vendor_id && ['draft', 'ordered', 'confirmed'].includes(detail.status));

  const makeLink = async () => {
    if (!detail) return;
    if (linkState?.info?.live && !window.confirm('Make a new link? The old link in the group will stop working.')) return;
    setLinking(true);
    try {
      const { data } = await api.post(`/purchasing/orders/${detail.id}/vendor-link`);
      const url = `${window.location.origin}${data.path}`;
      setLoadedDetail(data.order);
      setLink({ orderId: detail.id, info: { expires_at: data.expires_at, opened_at: null, ready_at: null, note: null, live: true }, url });
      try { await navigator.clipboard.writeText(url); toast.success('Link copied. Paste it in the vendor\'s Telegram group.'); } catch { toast.success('Link ready. Copy it below.'); }
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not make the link'));
    } finally {
      setLinking(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Purchase Orders</h1>
          <p className="text-sm text-muted-foreground">Orders to vendors, what arrived, and which bills are still to pay.</p>
        </div>
        <Link href="/purchasing" className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground">
          Order or receive (staff app) <ExternalLink size={14} />
        </Link>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {STATUS_TABS.map(([value, label]) => (
          <button key={label} type="button" onClick={() => setStatus(value)}
            className={`rounded-full border px-3 py-1 text-sm ${status === value ? 'border-foreground bg-foreground text-background' : 'border-border'}`}>{label}</button>
        ))}
        <span className="mx-1 h-5 w-px bg-border" />
        <select value={payment} onChange={(e) => setPayment(e.target.value)} className={inputClass} aria-label="Payment">
          {PAYMENT_FILTERS.map(([value, label]) => <option key={label} value={value}>{label}</option>)}
        </select>
        <select value={vendorId} onChange={(e) => setVendorId(e.target.value)} className={inputClass} aria-label="Vendor">
          <option value="">All vendors</option>
          {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-start">Order</th>
              <th className="px-3 py-2 text-start">Vendor</th>
              <th className="px-3 py-2 text-start">Items</th>
              <th className="px-3 py-2 text-start">Vendor invoice</th>
              <th className="px-3 py-2 text-start">Date</th>
              <th className="px-3 py-2 text-start">Status</th>
              <th className="px-3 py-2 text-end">Total</th>
              <th className="px-3 py-2 text-start">Payment</th>
            </tr>
          </thead>
          <tbody>
            {loading && orders.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-muted-foreground">Loading…</td></tr>}
            {!loading && orders.length === 0 && <tr><td colSpan={8} className="px-3 py-8 text-center text-muted-foreground">No purchase orders match.</td></tr>}
            {orders.map((o) => {
              const p = payState(o);
              return (
                <tr key={o.id} onClick={() => setOpenId(o.id)} className="cursor-pointer border-t border-border hover:bg-muted/40">
                  <td className="px-3 py-2">
                    <div className="font-semibold">{o.number}</div>
                    <div className="text-xs text-muted-foreground">{KIND_LABEL[o.kind] ?? o.kind}</div>
                  </td>
                  <td className="px-3 py-2">{o.vendor_name || '—'}</td>
                  <td className="max-w-[260px] truncate px-3 py-2" title={o.items_summary ?? ''}>{o.items_summary || `${o.line_count} items`}</td>
                  <td className="px-3 py-2">{o.vendor_invoice_number || '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{day(o.received_at || o.created_at)}</td>
                  <td className="px-3 py-2">{STATUS_LABEL[o.status] ?? o.status}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{moneyTotal(o.total_usd_cents, o.total_khr_riel)}</td>
                  <td className="px-3 py-2">
                    {p ? <Pill className={PAY_STYLE[p]}>{p === 'paid' ? 'Paid' : p === 'overdue' ? `Overdue · ${day(o.due_date)}` : `Due ${day(o.due_date)}`}</Pill> : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Sheet open={openId !== null} onOpenChange={(open) => { if (!open) setOpenId(null); }}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-xl">
          {!detail ? <div className="p-6 text-muted-foreground">Loading…</div> : (
            <>
              <SheetHeader>
                <SheetTitle className="text-xl">{detail.number} · {detail.vendor_name || KIND_LABEL[detail.kind]}</SheetTitle>
                <SheetDescription>
                  {STATUS_LABEL[detail.status] ?? detail.status} · {day(detail.received_at || detail.created_at)}{detail.created_by_name ? ` · by ${detail.created_by_name}` : ''}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 px-4 pb-6">
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">Vendor invoice</div><div className="font-semibold">{detail.vendor_invoice_number || '—'}{detail.vendor_invoice_date ? ` · ${day(detail.vendor_invoice_date)}` : ''}</div></div>
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">Delivery note / delivered by</div><div className="font-semibold">{[detail.delivery_note_number, detail.delivered_by].filter(Boolean).join(' · ') || '—'}</div></div>
                  <div className="rounded-lg border border-border p-2"><div className="text-xs text-muted-foreground">Total</div><div className="font-semibold">{moneyTotal(detail.total_usd_cents, detail.total_khr_riel)}</div></div>
                  <div className="rounded-lg border border-border p-2">
                    <div className="text-xs text-muted-foreground">Payment</div>
                    <div className="font-semibold">
                      {detailPay ? <Pill className={PAY_STYLE[detailPay]}>{detailPay === 'paid' ? `Paid ${day(detail.paid_at)}${detail.paid_with === 'till' ? ' · till' : ''}` : detailPay === 'overdue' ? `Overdue · due ${day(detail.due_date)}` : `Unpaid · due ${day(detail.due_date)}`}</Pill> : '—'}
                    </div>
                  </div>
                </div>

                {canLink && (
                  <div className="space-y-2 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm dark:border-sky-800 dark:bg-sky-950/30">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="me-auto font-semibold">
                        {!linkState?.info ? 'Vendor link: not sent yet'
                          : linkState.info.ready_at ? `Vendor: ready to deliver ✓ (${day(linkState.info.ready_at)})`
                          : linkState.info.opened_at ? 'Vendor has opened the link'
                          : linkState.info.live ? `Link sent · works until ${day(linkState.info.expires_at)}` : 'Link expired'}
                      </span>
                      <Button size="sm" disabled={linking} onClick={() => void makeLink()}><Copy size={14} className="me-1" />{linkState?.info?.live ? 'New link' : 'Copy link for vendor'}</Button>
                      {vendorTelegram && <a href={vendorTelegram.href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2 py-1"><Send size={14} /> Open Telegram</a>}
                    </div>
                    {linkState?.url && <input readOnly value={linkState.url} onFocus={(e) => e.currentTarget.select()} className={`${inputClass} w-full text-xs`} />}
                    {linkState?.info?.note && <p className="rounded bg-card p-2">Vendor note: {linkState.info.note}</p>}
                  </div>
                )}

                {detailPay && detailPay !== 'paid' && canPay && (
                  <div className="flex flex-wrap gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/30">
                    <span className="me-auto self-center text-sm font-semibold">Pay this bill</span>
                    <Button disabled={paying} onClick={() => void pay('till')}>Paid from the till</Button>
                    <Button variant="outline" disabled={paying} onClick={() => void pay('other')}>Paid another way</Button>
                  </div>
                )}

                <table className="w-full text-sm">
                  <thead className="text-xs text-muted-foreground"><tr><th className="py-1 pe-2 text-start">Item</th><th className="py-1 pe-2 text-end">Ordered</th><th className="py-1 pe-2 text-end">Arrived</th><th className="py-1 pe-2 text-end">Price</th></tr></thead>
                  <tbody>
                    {detail.lines.map((l) => (
                      <tr key={l.id} className={`border-t border-border ${l.vendor_answer === 'unavailable' ? 'text-muted-foreground' : ''}`}>
                        <td className="py-1 pe-2">
                          <span className={l.vendor_answer === 'unavailable' ? 'line-through' : ''}>{l.description}</span>
                          {l.vendor_answer === 'unavailable' && <span className="ms-1 text-xs">· vendor: not available</span>}
                        </td>
                        <td className="py-1 pe-2 text-end tabular-nums">
                          <Changed ours={`${l.quantity ?? '—'}`} theirs={l.vendor_quantity === null ? null : `${l.vendor_quantity}`} />{l.unit && l.unit !== 'each' ? ` ${l.unit}` : ''}
                        </td>
                        <td className="py-1 pe-2 text-end tabular-nums">{l.received_quantity ?? '—'}{l.received_quantity !== null && l.unit && l.unit !== 'each' ? ` ${l.unit}` : ''}</td>
                        <td className="py-1 text-end tabular-nums">
                          <Changed ours={priceText(l.price_minor, l.price_currency)} theirs={l.vendor_price_minor === null ? null : priceText(l.vendor_price_minor, l.price_currency ?? 'USD')} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {detail.note && <p className="rounded-lg bg-muted/50 p-2 text-sm">{detail.note}</p>}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
