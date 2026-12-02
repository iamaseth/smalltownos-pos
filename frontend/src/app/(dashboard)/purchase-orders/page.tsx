'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { ExternalLink } from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { tenantCan } from '@/lib/permissions';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { PAY_STYLE, Pill, STATUS_LABEL, day, errorMessage, moneyTotal, payState } from '@/components/purchasing/format';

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
}

interface OrderDetail extends OrderRow {
  note: string | null;
  delivery_note_number: string | null;
  delivered_by: string | null;
  lines: OrderLine[];
}

interface VendorOption { id: string; name: string }

const STATUS_TABS: Array<[string, string]> = [
  ['', 'All'], ['draft,ordered,confirmed', 'Waiting to arrive'], ['received', 'Received'], ['cancelled', 'Cancelled'],
];
const PAYMENT_FILTERS: Array<[string, string]> = [['', 'Any payment'], ['unpaid', 'Unpaid'], ['overdue', 'Overdue'], ['paid', 'Paid']];
const KIND_LABEL: Record<string, string> = { order: 'Order', market: 'Market', other: 'Other spend' };
const inputClass = 'px-3 py-2 border border-border rounded-lg bg-card outline-none focus:ring-2 focus:ring-brand';

function linePrice(line: OrderLine): string {
  if (line.price_minor === null || !line.price_currency) return '—';
  return line.price_currency === 'USD' ? moneyTotal(line.price_minor, 0) : moneyTotal(0, line.price_minor);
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
      .then(({ data }) => { if (!cancelled) setLoadedDetail(data.order); })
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
                      <tr key={l.id} className="border-t border-border">
                        <td className="py-1 pe-2">{l.description}</td>
                        <td className="py-1 pe-2 text-end tabular-nums">{l.quantity ?? '—'}{l.unit && l.unit !== 'each' ? ` ${l.unit}` : ''}</td>
                        <td className="py-1 pe-2 text-end tabular-nums">{l.received_quantity ?? '—'}{l.received_quantity !== null && l.unit && l.unit !== 'each' ? ` ${l.unit}` : ''}</td>
                        <td className="py-1 text-end tabular-nums">{linePrice(l)}</td>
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
