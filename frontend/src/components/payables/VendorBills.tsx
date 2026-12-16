'use client';

/**
 * Who we pay → a vendor → Bills. What we still owe them (with the bill photo), the last bills paid, and
 * "Add a bill we owe" for a paper bill the till does not know yet: date, bill number, amount and a photo.
 * It shows as Not paid in Payables; stock is not touched.
 */
import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Button } from '@/components/ui/button';

interface Bill {
  id: number; number: string; billDate: string | null; billNumber: string | null; usdCents: number; khrRiel: number;
  dueDate: string | null; paid: boolean; invoiceId: number | null;
}

const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm';
const label = 'block text-xs font-medium text-muted-foreground mb-1';
const errorText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.';

function money(b: Bill): string {
  const parts: string[] = [];
  if (b.usdCents) parts.push(`$${(b.usdCents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  if (b.khrRiel) parts.push(`${b.khrRiel.toLocaleString('en-US')} ៛`);
  return parts.join(' + ') || '$0.00';
}
function dayText(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function cambodiaToday(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
}

export function VendorBills({ payeeKey, onChanged }: { payeeKey: string; onChanged: () => void }) {
  const base = `/payees/${encodeURIComponent(payeeKey)}/bills`;
  const [bills, setBills] = useState<Bill[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [date, setDate] = useState('');
  const [number, setNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState<'USD' | 'KHR'>('USD');
  const [photo, setPhoto] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<{ id: number; url: string } | null>(null);

  const load = useCallback(() => {
    api.get(base).then(({ data }) => setBills(data.bills ?? [])).catch(() => setBills([]));
  }, [base]);
  useEffect(() => { load(); }, [load]);

  const reset = () => { setAdding(false); setDate(''); setNumber(''); setAmount(''); setCurrency('USD'); setPhoto(null); setErr(null); };
  const pick = (file: File | undefined) => {
    if (!file) return;
    shrinkPhoto(file).then(setPhoto).catch(() => setErr('The photo could not be read. Take it again.'));
  };
  const save = () => {
    setBusy(true); setErr(null);
    api.post(base, { billDate: date, billNumber: number, amount, currency, photo })
      .then(() => { reset(); load(); onChanged(); })
      .catch((e) => setErr(errorText(e)))
      .finally(() => setBusy(false));
  };
  const view = (b: Bill) => {
    if (!b.invoiceId) return;
    if (shown?.id === b.id) { setShown(null); return; }
    api.get(`${base}/${b.id}/photo/${b.invoiceId}`).then(({ data }) => setShown({ id: b.id, url: data.photo })).catch(() => setShown(null));
  };

  const unpaid = (bills ?? []).filter((b) => !b.paid);
  const paid = (bills ?? []).filter((b) => b.paid);
  const today = cambodiaToday();

  return (
    <div className="border-t border-border pt-3 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">Bills</h3>
        {!adding && <Button size="sm" variant="outline" onClick={() => setAdding(true)}>Add a bill we owe</Button>}
      </div>

      {adding && (
        <div className="rounded-xl border border-border bg-muted/30 p-3 space-y-3">
          <p className="text-xs text-muted-foreground">For a paper bill that is not on the till yet. It shows as <b>Not paid</b>. Stock does not change.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label><span className={label}>Date on the bill</span>
              <input className={field} type="date" max={today} value={date} onChange={(e) => setDate(e.target.value)} />
              {date && <span className="mt-1 block text-xs text-muted-foreground">{dayText(date)}</span>}
            </label>
            <label><span className={label}>Bill number (if it has one)</span>
              <input className={field} value={number} onChange={(e) => setNumber(e.target.value)} />
            </label>
            <label><span className={label}>Amount</span>
              <div className="flex gap-2">
                <input className={field} inputMode="decimal" placeholder={currency === 'USD' ? '136.60' : '75000'} value={amount}
                  onChange={(e) => setAmount(e.target.value.replace(currency === 'USD' ? /[^\d.]/g : /[^\d]/g, ''))} />
                <select className="rounded-lg border border-border bg-background px-2 text-sm" value={currency} aria-label="Currency"
                  onChange={(e) => { setCurrency(e.target.value as 'USD' | 'KHR'); setAmount(''); }}>
                  <option value="USD">$</option>
                  <option value="KHR">៛ riel</option>
                </select>
              </div>
            </label>
            <div><span className={label}>Photo of the bill</span>
              <label className="inline-flex cursor-pointer items-center rounded-lg border border-border bg-background px-3 py-2 text-sm font-medium">
                {photo ? 'Change photo' : 'Add photo'}
                <input type="file" accept="image/*" className="sr-only" onChange={(e) => pick(e.target.files?.[0])} />
              </label>
            </div>
          </div>
          {photo && <img src={photo} alt="Bill" className="max-h-56 rounded-lg border border-border" />}
          {err && <p className="text-sm font-medium text-red-600">{err}</p>}
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={busy || !date || !amount || !photo}>Save bill</Button>
            <Button size="sm" variant="ghost" onClick={reset}>Cancel</Button>
          </div>
        </div>
      )}

      {bills === null ? <p className="text-sm text-muted-foreground">Loading…</p>
        : unpaid.length === 0 && paid.length === 0 ? <p className="text-sm text-muted-foreground">No bills yet.</p>
        : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-1 font-medium">Bill date</th><th className="py-1 font-medium">Bill no.</th>
                <th className="py-1 pr-4 font-medium text-right">Amount</th><th className="py-1 font-medium">Status</th><th />
              </tr>
            </thead>
            <tbody>
              {[...unpaid, ...paid].map((b) => {
                const late = !b.paid && !!b.dueDate && b.dueDate < today;
                return (
                  <tr key={b.id} className="border-t border-border align-top">
                    <td className="py-1.5">{dayText(b.billDate)}</td>
                    <td className="py-1.5">{b.billNumber || '—'}</td>
                    <td className="py-1.5 pr-4 text-right tabular-nums">{money(b)}</td>
                    <td className="py-1.5">
                      <span className={`rounded-md px-1.5 py-0.5 text-xs font-semibold ${b.paid ? 'bg-emerald-100 text-emerald-800' : late ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-900'}`}>
                        {b.paid ? 'Paid' : late ? 'Late' : 'Not paid'}
                      </span>
                    </td>
                    <td className="py-1.5 text-right">
                      {b.invoiceId && <button type="button" className="text-xs font-medium text-blue-600" onClick={() => view(b)}>{shown?.id === b.id ? 'Hide photo' : 'Photo'}</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      {shown && <img src={shown.url} alt="Bill" className="max-h-96 rounded-lg border border-border" />}
    </div>
  );
}
