'use client';

import { useState, type CSSProperties } from 'react';
import toast from 'react-hot-toast';
import { Gift, X } from 'lucide-react';
import api from '@/lib/api';
import type { Bill, Order } from '@/lib/types';

/**
 * Whole-bill Free: five short words for staff (keys are the server's COMP_REASONS).
 * Free on one item in Orders still offers the full list.
 */
const COMP_REASONS: [string, string][] = [
  ['entertainer', 'Artist'], ['event', 'Event'], ['owner_comp', 'Owner'], ['manager_meal', 'Manager (meal)'], ['complaint', 'Complaint'], ['other', 'Other'],
];
const REMOVED = ['cancelled', 'voided', 'void_adjustment', 'refunded'];

function errorText(error: unknown, fallback: string): string {
  return (error as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

type FreeTarget = Pick<Bill, 'order_id' | 'total' | 'paid_amount'>;

/** True when the bill has nothing left to pay because everything is free or removed. */
export function isZeroBill(bill: FreeTarget): boolean {
  return Number(bill.total) <= 0 && !(Number(bill.paid_amount) > 0);
}

/**
 * Free (comp): make the whole bill free with a reason and a manager PIN. Every item is marked
 * Free (recorded like Free in Orders), then the bill closes with no payment recorded.
 */
export default function FreeBillPanel({ bill, offerFree, onClosed, startOpen = false, onCancel }: {
  /** A bill, or (from the table popup) the order's id and total before a bill exists. */
  bill: FreeTarget;
  offerFree: boolean;
  onClosed: () => void;
  /** BackStreet: shown already open (inside Discount bill → Free); also closes a bill that is already $0. */
  startOpen?: boolean;
  onCancel?: () => void;
}) {
  const zero = isZeroBill(bill);
  const [open, setOpen] = useState(startOpen);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);

  const closeFree = async (closeReason: string) => {
    const { data } = await api.post(`/cash-handover/open-tickets/${bill.order_id}/close-free`, { pin, reason: closeReason });
    toast.success(`Bill closed · approved by ${data.approved_by}`);
    onClosed();
  };

  const finishFree = async () => {
    if (!reason) { toast.error('Choose a reason'); return; }
    // Words are only for "Other"; nothing else typed earlier is ever sent.
    const why = reason === 'other' ? note.trim() : '';
    setBusy(true);
    try {
      const { data } = await api.get(`/orders/${bill.order_id}`);
      const order: Order = data.order ?? data;
      const items = (order.items || []).filter((i) => !REMOVED.includes(String(i.status)) && !i.comped_at && Number(i.unit_price) > 0);
      for (const item of items) {
        await api.patch(`/orders/${bill.order_id}/items/${item.id}/comp`, { reason, note: why || undefined, override_pin: pin });
      }
      // The table popup has no bill yet: make it now so the $0 bill can be closed and settled.
      await api.post('/bills/generate', { order_id: bill.order_id });
      const label = COMP_REASONS.find(([key]) => key === reason)?.[1] ?? reason;
      await closeFree(why ? `${label}: ${why}` : label);
    } catch (error) {
      setPin('');
      toast.error(errorText(error, 'Could not make the bill free'));
    } finally { setBusy(false); }
  };

  const showPreview = () => {
    if (!reason) { toast.error('Choose a reason'); return; }
    if (reason === 'other' && !note.trim()) { toast.error('Write why'); return; }
    if (!pin) { toast.error('Enter manager PIN'); return; }
    setPreview(true);
  };

  const pinInput = (
    <label className="block space-y-1">
      <span className="block text-lg font-bold text-amber-100">Manager PIN</span>
      {/* Plain text box drawn as dots (not a password field), so the browser does not fill a saved login here. */}
      <input type="text" inputMode="numeric" name="free-manager-pin" autoComplete="one-time-code" value={pin}
        onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} maxLength={6}
        placeholder="PIN" aria-label="Manager PIN" style={{ WebkitTextSecurity: 'disc' } as unknown as CSSProperties}
        data-1p-ignore data-lpignore="true"
        className="min-h-14 w-full rounded-lg border-2 border-neutral-600 bg-neutral-950 px-3 py-2 text-center text-2xl tracking-widest text-white outline-none focus:ring-2 focus:ring-red-400" />
    </label>
  );

  if (zero && !startOpen) return null;

  if (!offerFree) return null;
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex min-h-11 items-center gap-2 rounded-xl border-2 border-neutral-600 px-4 text-base font-bold text-white hover:bg-neutral-800">
        <Gift size={16} /> Free
      </button>
    );
  }
  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 p-4">
      <div role="dialog" aria-modal="true" aria-labelledby="free-bill-title" data-testid="free-bill-panel" className="max-h-[90dvh] w-full max-w-xl space-y-2 overflow-y-auto rounded-2xl border-2 border-amber-500 bg-neutral-950 p-4 text-white shadow-2xl">
      <div className="flex items-center justify-between">
        <p id="free-bill-title" className="flex items-center gap-2 text-lg font-black"><Gift size={18} /> Free bill · $0</p>
        <button type="button" aria-label="Close" onClick={() => { setOpen(false); setPin(''); setPreview(false); onCancel?.(); }} className="rounded-lg p-1.5 hover:bg-neutral-800"><X size={16} /></button>
      </div>
      {preview ? (
        <div className="space-y-3" data-testid="free-bill-preview">
          <p className="text-sm text-amber-100">Review this bill before it is saved. Nothing has been changed yet.</p>
          <div className="rounded-xl border border-neutral-700 bg-neutral-900 p-4">
            <div className="flex justify-between text-lg"><span>Current total</span><strong>${Number(bill.total || 0).toFixed(2)}</strong></div>
            <div className="mt-2 flex justify-between text-2xl font-black text-amber-300"><span>Amount to collect</span><strong>$0.00</strong></div>
          </div>
          <p className="text-sm">Reason: <strong>{COMP_REASONS.find(([key]) => key === reason)?.[1] ?? reason}{reason === 'other' && note.trim() ? `: ${note.trim()}` : ''}</strong></p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={busy} onClick={() => setPreview(false)}
              className="min-h-14 rounded-xl border-2 border-neutral-600 text-lg font-bold hover:bg-neutral-800 disabled:opacity-50">Back</button>
            <button type="button" disabled={busy} onClick={() => void finishFree()}
              className="min-h-14 rounded-xl bg-amber-500 text-lg font-black text-black hover:bg-amber-400 disabled:opacity-50">
              {busy ? 'Saving…' : 'Complete $0 bill'}
            </button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm text-amber-100">{zero ? 'This bill is already $0. Choose a reason and enter the manager PIN.' : 'Choose a reason and enter the manager PIN. You will review the $0 total before anything is saved.'}</p>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {COMP_REASONS.map(([key, label]) => (
              <button key={key} type="button" aria-pressed={reason === key} onClick={() => setReason(key)}
                className={`min-h-16 rounded-lg border-2 px-2 text-xl font-bold ${reason === key ? 'border-amber-400 bg-amber-500 text-black' : 'border-neutral-600 hover:bg-neutral-800'}`}>
                {label}
              </button>
            ))}
          </div>
          {reason === 'other' && (
            <label className="block space-y-1">
              <span className="block text-lg font-bold text-amber-100">Why? (must write)</span>
              <textarea name="free-why" autoComplete="off" rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={200}
                placeholder="Why?" data-1p-ignore data-lpignore="true"
                className="min-h-14 w-full resize-none rounded-lg border-2 border-neutral-600 bg-neutral-950 px-3 py-2 text-lg text-white outline-none" />
            </label>
          )}
          {pinInput}
          <button type="button" disabled={busy || !reason || !pin || (reason === 'other' && !note.trim())} onClick={showPreview}
            className="min-h-14 w-full rounded-2xl bg-amber-500 text-xl font-black text-black hover:bg-amber-400 disabled:opacity-50">
            {!reason ? 'Pick why' : reason === 'other' && !note.trim() ? 'Write why' : !pin ? 'Type PIN' : 'Preview $0 bill'}
          </button>
        </>
      )}
      </div>
    </div>
  );
}
