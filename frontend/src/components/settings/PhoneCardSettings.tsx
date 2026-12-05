'use client';

/**
 * BackStreet: the staff phone card. Print it once and keep it at the till. A waiter scans it,
 * the cashier types their PIN on the phone, then the waiter uses their own PIN. Phones only work
 * during the open shift and on the same Wi-Fi as the till. "New card" stops the old one at once.
 */
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Printer, RefreshCw, Smartphone } from 'lucide-react';
import api from '@/lib/api';
import { Button } from '@/components/ui/button';

type Phone = { id: string; approved_by_name: string; created_at: string; ended_at: string | null; end_reason: string | null };
type Card = { url: string; qr_svg: string; version: number; changed_at: string; phones: Phone[] };

function localTime(ts: string): string {
  const d = new Date(`${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function localDate(ts: string): string {
  const d = new Date(`${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export function PhoneCardSettings() {
  const [card, setCard] = useState<Card | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.get<Card>('/phone-access/card')
    .then(({ data }) => { setCard(data); setError(''); })
    .catch(() => setError('Could not load the phone card.')), []);
  useEffect(() => { void load(); }, [load]);

  const print = () => {
    if (!card) return;
    const win = window.open('', '_blank', 'width=420,height=600');
    if (!win) { toast.error('Allow pop-ups to print the card'); return; }
    win.document.write(`<!doctype html><html><head><title>Staff phone card</title><style>
      body{font-family:system-ui,sans-serif;text-align:center;margin:24px}
      .card{border:2px solid #000;border-radius:16px;padding:20px;display:inline-block;width:300px}
      svg{width:240px;height:240px} h1{font-size:22px;margin:0 0 4px} p{margin:6px 0;font-size:14px}
    </style></head><body><div class="card"><h1>BackStreet staff phones</h1>
      <p>Scan with your phone camera</p>${card.qr_svg}
      <p><b>Then ask the cashier to enter their PIN.</b></p>
      <p>Works on the restaurant Wi-Fi during the shift.</p>
      <p style="font-size:11px;color:#555">Card ${card.version} · ${localDate(card.changed_at)}</p>
    </div></body></html>`);
    win.document.close();
    win.focus();
    win.print();
  };

  const change = async () => {
    if (!window.confirm('Make a new card? The old card stops working straight away and every phone is logged out. You will need to print the new card.')) return;
    setBusy(true);
    try {
      const { data } = await api.post<Card>('/phone-access/card/change');
      setCard(data);
      toast.success('New card made. Print it and throw the old one away.');
    } catch {
      toast.error('Could not make a new card');
    } finally {
      setBusy(false);
    }
  };

  const inNow = card?.phones.filter((p) => !p.ended_at) ?? [];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="flex items-center gap-2 text-lg font-semibold"><Smartphone size={20} /> Staff phone card</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Keep this card at the till. A waiter scans it with their phone, the cashier enters their PIN on the phone,
          then the waiter uses their own PIN. No email. Phones only work during the open shift, on the same Wi-Fi as
          the till, and only for the POS.
        </p>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {card && (
        <>
          <div className="flex flex-col items-start gap-4 sm:flex-row">
            <div className="size-48 shrink-0 rounded-xl border bg-white p-2 [&_svg]:h-full [&_svg]:w-full"
              data-testid="phone-card-qr" dangerouslySetInnerHTML={{ __html: card.qr_svg }} />
            <div className="space-y-3">
              <p className="text-sm">Card {card.version} · made {localDate(card.changed_at)}</p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={print}><Printer size={16} /> Print card</Button>
                <Button variant="outline" onClick={change} disabled={busy}><RefreshCw size={16} /> New card</Button>
              </div>
              <p className="text-xs text-muted-foreground">Card lost or photographed? Make a new card. The old one stops working at once.</p>
            </div>
          </div>
          <div>
            <h3 className="font-semibold">Phones this shift</h3>
            {card.phones.length === 0
              ? <p className="text-sm text-muted-foreground">No phones yet this shift.</p>
              : (
                <ul className="mt-2 divide-y rounded-lg border text-sm">
                  {card.phones.map((p) => (
                    <li key={p.id} className="flex justify-between px-3 py-2">
                      <span>Let in by {p.approved_by_name} at {localTime(p.created_at)}</span>
                      <span className={p.ended_at ? 'text-muted-foreground' : 'font-medium text-green-700'}>{p.ended_at ? 'logged out' : 'in'}</span>
                    </li>
                  ))}
                </ul>
              )}
            {inNow.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{inNow.length} phone{inNow.length === 1 ? '' : 's'} in now. Closing the shift logs them all out.</p>}
          </div>
        </>
      )}
    </div>
  );
}
