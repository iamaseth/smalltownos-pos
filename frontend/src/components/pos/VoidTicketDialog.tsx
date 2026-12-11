'use client';

import { useState, type CSSProperties } from 'react';
import toast from 'react-hot-toast';
import { X, Ban } from 'lucide-react';
import api from '@/lib/api';
import type { Order, OrderItem } from '@/lib/types';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';

/** Same list the server accepts (VOID_TICKET_REASONS in main/routes/orders.ts). */
export const VOID_TICKET_REASONS = ['Rung in twice', 'Customer left', 'Wrong table', 'Other'] as const;

const REMOVED = ['cancelled', 'voided', 'void_adjustment', 'refunded'];

function errorText(error: unknown, fallback: string): string {
  return (error as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}

/** Takes a whole unpaid ticket off: shows every item, asks for a reason and always a manager PIN. */
export default function VoidTicketDialog({ order, label, onClose, onDone }: {
  order: Order; label: string; onClose: () => void; onDone: () => void;
}) {
  const fmt = useFormatCurrency();
  const items = (order.items || []).filter((i: OrderItem) => !REMOVED.includes(i.status));
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const total = Number(order.total) || 0;

  const voidIt = async () => {
    if (!reason) { toast.error('Choose a reason'); return; }
    if (!pin) { toast.error('Enter the manager PIN'); return; }
    setBusy(true);
    try {
      await api.patch(`/orders/${order.id}/status`, { status: 'cancelled', void_ticket: true, reason, override_pin: pin, free_table: true });
      toast.success(`${label} voided`);
      onDone();
    } catch (error) {
      toast.error(errorText(error, 'Could not void the ticket'));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-label="Void the whole ticket" onClick={(e) => e.stopPropagation()}
        className="dark max-h-[94vh] w-full max-w-md overflow-y-auto rounded-2xl border-2 border-neutral-700 bg-neutral-950 p-5 text-white">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-2xl font-black">Void the whole ticket?</h2>
            <p className="text-base font-semibold text-neutral-300">{label} · everything comes off. It can&apos;t be undone.</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="rounded-xl border-2 border-neutral-600 p-2 hover:bg-neutral-800"><X className="size-5" /></button>
        </div>

        <div className="mt-4 rounded-xl border-2 border-red-900 bg-red-950/60 px-4 py-2 text-base">
          {items.map((i) => (
            <div key={i.id} className="flex justify-between gap-3 py-0.5 text-red-200">
              <span className="line-through">{i.quantity} × {i.product_name}</span>
              <span className="tabular-nums">{fmt(Number(i.total) || 0)}</span>
            </div>
          ))}
          <div className="mt-1 flex justify-between border-t border-red-900 pt-1 text-lg font-black text-red-100">
            <span>Voiding</span><span className="tabular-nums">{fmt(total)}</span>
          </div>
        </div>

        <h3 className="mt-4 mb-2 text-lg font-bold">Reason</h3>
        <div className="grid grid-cols-2 gap-2">
          {VOID_TICKET_REASONS.map((r) => (
            <button key={r} type="button" onClick={() => setReason(r)} aria-pressed={reason === r}
              className={`min-h-14 rounded-xl border-2 px-3 py-2 text-start text-lg font-bold leading-tight ${reason === r ? 'border-white bg-white text-black' : 'border-neutral-600 hover:bg-neutral-800'}`}>
              {r}
            </button>
          ))}
        </div>

        <h3 className="mt-4 mb-2 text-sm font-semibold text-neutral-300">Manager PIN</h3>
        <input type="text" inputMode="numeric" autoComplete="off" name="void-ticket-pin" data-1p-ignore data-lpignore="true" value={pin}
          style={{ WebkitTextSecurity: 'disc' } as CSSProperties} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))}
          placeholder="Manager PIN" aria-label="Manager PIN"
          className="w-full rounded-xl border-2 border-neutral-600 bg-neutral-900 px-3 py-3 text-center text-xl tracking-widest" />

        <button type="button" disabled={busy} onClick={voidIt}
          className="mt-4 flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-red-600 text-xl font-black text-white hover:bg-red-500 disabled:opacity-50">
          <Ban className="size-6" />{busy ? 'Voiding…' : `Void ${fmt(total)}`}
        </button>
        <p className="mt-2 text-center text-sm text-neutral-400">Saved in the ticket history and the shift report</p>
      </div>
    </div>
  );
}
