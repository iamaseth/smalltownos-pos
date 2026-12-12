'use client';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Banknote, CreditCard, Loader2, QrCode } from 'lucide-react';
import api from '@/lib/api';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorText } from '@/components/pos/BillItemActions';

/**
 * BackStreet Riverside: change how a paid ticket was paid (rung QR, the guest paid cash…), while the
 * shift is still open. The sale stays the same; the drawer's expected cash updates at once.
 * After the shift is closed only the owner can fix it, in the Office.
 */

export type PayKind = 'cash' | 'card' | 'qr';
export interface ShiftPayment {
  billId: number; orderId: number; lineIndex: number; time: string; table: string; order: string;
  amount: number; kind: PayKind; label: string; takenBy: string;
  changed: { from: string; to: string; by: string; at: string }[];
}

const CHOICES: { kind: PayKind; label: string; Icon: typeof Banknote }[] = [
  { kind: 'cash', label: 'Cash', Icon: Banknote },
  { kind: 'card', label: 'Card', Icon: CreditCard },
  { kind: 'qr', label: 'QR', Icon: QrCode },
];

const usd = (n: number) => `$${n.toFixed(2)}`;
const riel = (n: number) => `${Math.round(n).toLocaleString('en-US')} ៛`;

function hhmm(ts: string): string {
  if (!ts) return '';
  const d = new Date(ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

export function useShiftPayments(kind?: PayKind) {
  const [payments, setPayments] = useState<ShiftPayment[] | null>(null);
  const [rate, setRate] = useState(4100);
  const reload = useCallback(async () => {
    try {
      const { data } = await api.get('/payment-changes/shift', { params: kind ? { kind } : {} });
      setPayments(data.payments || []);
      setRate(Number(data.rate) || 4100);
    } catch {
      setPayments([]);
    }
  }, [kind]);
  useEffect(() => {
    let live = true;
    api.get('/payment-changes/shift', { params: kind ? { kind } : {} })
      .then(({ data }) => { if (live) { setPayments(data.payments || []); setRate(Number(data.rate) || 4100); } })
      .catch(() => { if (live) setPayments([]); });
    return () => { live = false; };
  }, [kind]);
  return { payments, rate, reload };
}

/** The change dialog for one payment line. */
export function ChangePaymentDialog({ payment, rate, initialTo, onClose, onChanged }: {
  payment: ShiftPayment | null; rate: number; initialTo?: PayKind;
  onClose: () => void; onChanged: () => void;
}) {
  return (
    <Dialog open={!!payment} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-sm">
        {payment && <ChangeForm key={`${payment.billId}:${payment.lineIndex}`} payment={payment} rate={rate} initialTo={initialTo} onClose={onClose} onChanged={onChanged} />}
      </DialogContent>
    </Dialog>
  );
}

function ChangeForm({ payment, rate, initialTo, onClose, onChanged }: {
  payment: ShiftPayment; rate: number; initialTo?: PayKind; onClose: () => void; onChanged: () => void;
}) {
  const [to, setTo] = useState<PayKind | null>(initialTo && initialTo !== payment.kind ? initialTo : null);
  const [inRiel, setInRiel] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!to) return;
    setBusy(true);
    try {
      const { data } = await api.post('/payment-changes', {
        bill_id: payment.billId, line_index: payment.lineIndex, from: payment.kind, to, riel: to === 'cash' && inRiel,
      });
      toast.success(`Changed to ${data.to}.${to === 'cash' || payment.kind === 'cash' ? ' The drawer is updated.' : ''}`);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(errorText(error, 'Could not change the payment'));
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const toLabel = to ? CHOICES.find((c) => c.kind === to)?.label : '';
  return (
    <>
      <DialogHeader>
        <DialogTitle>Change payment</DialogTitle>
        <DialogDescription>
          {[payment.table, payment.order, hhmm(payment.time)].filter(Boolean).join(' · ')} · <b className="text-foreground">{usd(payment.amount)}</b>. The sale stays the same.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div>
          <p className="text-xs text-muted-foreground">Was</p>
          <p className="text-base font-semibold">{payment.label}{payment.takenBy ? <span className="font-normal text-muted-foreground"> · rung by {payment.takenBy}</span> : null}</p>
        </div>
        <div>
          <p className="mb-1 text-xs text-muted-foreground">Guest really paid by</p>
          <div className="grid grid-cols-3 gap-2">
            {CHOICES.map(({ kind, label, Icon }) => {
              const current = kind === payment.kind;
              const active = kind === to;
              return (
                <button key={kind} type="button" disabled={current || busy} onClick={() => setTo(kind)} aria-pressed={active}
                  className={`flex flex-col items-center gap-1 rounded-xl border-2 px-2 py-3 text-base font-bold ${active ? 'border-foreground bg-foreground text-background' : current ? 'border-dashed border-border text-muted-foreground opacity-60' : 'border-border'}`}>
                  <Icon size={22} aria-hidden="true" />{label}
                  {current && <span className="text-[10px] font-normal">now</span>}
                </button>
              );
            })}
          </div>
        </div>
        {to === 'cash' && (
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setInRiel(false)} aria-pressed={!inRiel}
              className={`rounded-xl border-2 px-2 py-2 text-sm font-bold ${!inRiel ? 'border-emerald-700 bg-emerald-50 text-emerald-900' : 'border-border'}`}>
              Dollars · {usd(payment.amount)}
            </button>
            <button type="button" onClick={() => setInRiel(true)} aria-pressed={inRiel}
              className={`rounded-xl border-2 px-2 py-2 text-sm font-bold ${inRiel ? 'border-emerald-700 bg-emerald-50 text-emerald-900' : 'border-border'}`}>
              Riel · {riel(Math.round((payment.amount * rate) / 100) * 100)}
            </button>
          </div>
        )}
        {to === 'cash' && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">This cash goes into the drawer count for this shift.</p>}
        {payment.kind === 'cash' && to && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{usd(payment.amount)} comes out of the drawer count for this shift.</p>}
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={onClose} disabled={busy} className="h-12 flex-1 rounded-xl border text-base font-semibold">Cancel</button>
          <button type="button" onClick={() => void save()} disabled={!to || busy}
            className="flex h-12 flex-1 items-center justify-center gap-2 rounded-xl bg-foreground text-base font-bold text-background disabled:opacity-40">
            {busy && <Loader2 size={16} className="animate-spin" />}{to ? `Change to ${toLabel}` : 'Choose one'}
          </button>
        </div>
      </div>
    </>
  );
}

/** Orders → a paid ticket: "Change payment". Lists the ticket's payments from the open shift. */
export function ChangePaymentButton({ orderId, className, onChanged }: { orderId: number; className?: string; onChanged?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={className}>
        <Banknote size={15} className="me-1.5 text-muted-foreground" aria-hidden="true" />Change payment
      </button>
      {open && <TicketPayments orderId={orderId} onClose={() => setOpen(false)} onChanged={onChanged} />}
    </>
  );
}

function TicketPayments({ orderId, onClose, onChanged }: { orderId: number; onClose: () => void; onChanged?: () => void }) {
  const { payments, rate, reload } = useShiftPayments();
  const mine = (payments || []).filter((p) => p.orderId === orderId);
  const [picked, setPicked] = useState<ShiftPayment | null>(null);
  if (payments === null) return null;
  if (mine.length === 1 || picked) {
    return <ChangePaymentDialog payment={picked ?? mine[0]} rate={rate} onClose={onClose} onChanged={() => { void reload(); onChanged?.(); }} />;
  }
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Change payment</DialogTitle>
          <DialogDescription>
            {mine.length === 0 ? 'This ticket was not paid in the shift that is open now. After a shift is closed, only the owner can fix it in the Office.' : 'This ticket was paid in parts. Which part?'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          {mine.map((p) => (
            <button key={`${p.billId}:${p.lineIndex}`} type="button" onClick={() => setPicked(p)}
              className="flex w-full items-center justify-between rounded-xl border-2 px-3 py-3 text-base font-semibold">
              <span>{p.label} <span className="text-sm font-normal text-muted-foreground">{hhmm(p.time)}</span></span><span className="tabular-nums">{usd(p.amount)}</span>
            </button>
          ))}
          <button type="button" onClick={onClose} className="h-11 w-full rounded-xl border text-base">Close</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Close shift → "QR tickets": every QR ticket of this shift, before the count. If the guest really
 * paid cash, tap "Was cash" so the drawer count is right. Never blocks closing; the bank check
 * still checks every QR ticket the next day.
 */
export function QrCheckSection({ onChanged }: { onChanged: () => void }) {
  const { payments, rate, reload } = useShiftPayments('qr');
  const [picked, setPicked] = useState<ShiftPayment | null>(null);
  const list = payments || [];
  const total = list.reduce((sum, p) => sum + p.amount, 0);
  return (
    <section data-testid="close-qr-check" className="rounded-xl border bg-card p-4">
      <h2 className="mb-1 text-lg font-bold">QR tickets this shift{payments ? ` · ${list.length}` : ''}</h2>
      {payments === null ? <p className="text-sm text-muted-foreground">Loading…</p> : list.length === 0 ? (
        <p className="text-base text-muted-foreground">No QR tickets this shift.</p>
      ) : (
        <>
          <p className="mb-2 text-sm text-muted-foreground">Check each one came in the ACLEDA group. If the guest paid cash instead, tap <b>Was cash</b> before you count.</p>
          <ul className="divide-y rounded-lg border">
            {list.map((p) => (
              <li key={`${p.billId}:${p.lineIndex}`} className="flex items-center gap-2 px-3 py-2 text-base">
                <span className="w-12 shrink-0 tabular-nums text-muted-foreground">{hhmm(p.time)}</span>
                <span className="min-w-0 flex-1 truncate">{p.table || p.order}{p.takenBy ? <span className="text-xs text-muted-foreground"> · {p.takenBy}</span> : null}</span>
                <span className="font-semibold tabular-nums">{usd(p.amount)}</span>
                <button type="button" onClick={() => setPicked(p)} className="rounded-lg border-2 border-emerald-700 px-2 py-1 text-sm font-bold text-emerald-800">Was cash</button>
              </li>
            ))}
          </ul>
          <p className="mt-2 flex justify-between text-sm font-semibold"><span>Total QR</span><span className="tabular-nums">{usd(total)}</span></p>
        </>
      )}
      <ChangePaymentDialog payment={picked} rate={rate} initialTo="cash" onClose={() => setPicked(null)}
        onChanged={() => { void reload(); onChanged(); }} />
    </section>
  );
}
