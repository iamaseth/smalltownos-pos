'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Ticket, X } from 'lucide-react';
import api from '@/lib/api';
import type { Bill } from '@/lib/types';

interface OfferedCoupon { id: string; code: string; name: string; label: string; amount: number }
interface CouponState { coupons: OfferedCoupon[]; applied: { reason: string; amount: number } | null; blocked: string | null }

function errorText(error: unknown, fallback: string): string {
  return (error as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

/** A compact coupon action that opens the eligible coupons without taking a full row. */
export default function CouponPicker({ bill, money, onBillUpdate }: {
  bill: Bill;
  money: (value: number) => string;
  onBillUpdate?: (bill: Bill) => void;
}) {
  const [state, setState] = useState<CouponState | null>(null);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [paper, setPaper] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    api.get(`/coupons/for-bill/${bill.id}`)
      .then(({ data }) => { if (active) setState(data); })
      .catch(() => { if (active) setState(null); });
    return () => { active = false; };
  }, [bill.id, bill.subtotal, bill.discount_amount, bill.discount_reason]);

  if (!state || (!state.applied && state.coupons.length === 0)) return null;

  const apply = async (coupon: OfferedCoupon) => {
    setBusy(true);
    try {
      const { data } = await api.post(`/coupons/for-bill/${bill.id}/apply`, { coupon_id: coupon.id, paper_confirmed: true });
      toast.success(`${coupon.code} applied: −${money(coupon.amount)}`);
      setConfirming(null);
      setPaper(false);
      setOpen(false);
      if (data.bill && onBillUpdate) onBillUpdate(data.bill);
    } catch (error) {
      toast.error(errorText(error, 'Could not apply the coupon'));
    } finally { setBusy(false); }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const { data } = await api.post(`/coupons/for-bill/${bill.id}/remove`, {});
      toast.success('Coupon removed');
      setOpen(false);
      if (data.bill && onBillUpdate) onBillUpdate(data.bill);
    } catch (error) {
      toast.error(errorText(error, 'Could not remove the coupon'));
    } finally { setBusy(false); }
  };

  const appliedLabel = state.applied?.reason.replace(/^Coupon /, '');

  return (
    <div className="relative min-w-0 flex-1">
      <button type="button" data-testid="coupon-picker" aria-expanded={open} onClick={() => setOpen((value) => !value)}
        className={`inline-flex min-h-12 w-full min-w-0 items-center justify-center gap-2 rounded-xl border-2 px-3 text-sm font-bold hover:brightness-110 ${state.applied ? 'border-emerald-500 bg-emerald-950/50 text-emerald-100' : 'border-emerald-700 bg-neutral-900 text-white'}`}>
        <Ticket size={16} className="shrink-0" />
        <span className="truncate">{state.applied ? `Coupon ${appliedLabel}` : `Coupons${state.coupons.length > 1 ? ` · ${state.coupons.length}` : ''}`}</span>
        {state.applied && <span className="shrink-0 tabular-nums">−{money(state.applied.amount)}</span>}
      </button>
      {open && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4">
          <div role="dialog" aria-modal="true" aria-label="Available coupons" className="max-h-[85dvh] w-full max-w-lg space-y-2 overflow-y-auto rounded-xl border-2 border-neutral-600 bg-neutral-950 p-4 text-white shadow-2xl">
          <div className="flex items-center justify-between">
            <p className="flex items-center gap-1.5 text-sm font-bold"><Ticket size={16} /> Coupons</p>
            <button type="button" aria-label="Close coupons" onClick={() => setOpen(false)} className="rounded-lg p-1.5 hover:bg-neutral-800"><X size={16} /></button>
          </div>
          {state.applied ? (
            <div className="rounded-lg border border-emerald-700 bg-emerald-950/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-bold">Coupon {appliedLabel}</span>
                <span className="shrink-0 font-extrabold tabular-nums">−{money(state.applied.amount)}</span>
              </div>
              {!(Number(bill.paid_amount) > 0) && (
                <button type="button" disabled={busy} onClick={() => void remove()}
                  className="mt-2 w-full rounded-lg border border-emerald-600 px-3 py-2 text-sm font-bold hover:bg-emerald-900 disabled:opacity-50">Remove coupon</button>
              )}
            </div>
          ) : state.coupons.map((coupon) => (
            <div key={coupon.id} className={`rounded-lg border-2 p-3 ${confirming === coupon.id ? 'border-amber-500 bg-amber-950/40' : 'border-neutral-700 bg-neutral-900'}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-sm font-extrabold">{coupon.code}</p>
                  <p className="truncate text-xs text-neutral-300">{coupon.name}</p>
                </div>
                <div className="shrink-0 text-end">
                  <p className="text-sm font-extrabold text-emerald-300">{coupon.label}</p>
                  <p className="text-xs tabular-nums text-neutral-300">−{money(coupon.amount)}</p>
                </div>
              </div>
              {confirming === coupon.id ? (
                <div className="mt-2 space-y-2">
                  <label className="flex items-start gap-2 text-sm font-semibold">
                    <input type="checkbox" className="mt-0.5 size-5 shrink-0" checked={paper} onChange={(e) => setPaper(e.target.checked)} />
                    I have the customer&apos;s paper coupon and put it in the drawer
                  </label>
                  <div className="flex gap-2">
                    <button type="button" disabled={busy || !paper} onClick={() => void apply(coupon)}
                      className="flex-1 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">Apply coupon</button>
                    <button type="button" onClick={() => { setConfirming(null); setPaper(false); }}
                      className="rounded-lg border border-neutral-600 px-3 py-2 text-sm">Cancel</button>
                  </div>
                </div>
              ) : (
                <button type="button" disabled={busy} onClick={() => { setConfirming(coupon.id); setPaper(false); }}
                  className="mt-2 w-full rounded-lg border-2 border-emerald-700 px-3 py-2 text-sm font-bold text-emerald-200 disabled:opacity-50">Use coupon</button>
              )}
            </div>
          ))}
          </div>
        </div>
      )}
    </div>
  );
}
