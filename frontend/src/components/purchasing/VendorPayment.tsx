'use client';

/**
 * Vendors → Edit vendor → "How we pay them": their bank account, the name the bank writes on our
 * statement, their payment QR and our customer number. The same record Payables → Who we pay shows,
 * so it is kept once and both pages match. Payment details stay behind Payables (owner PIN): the
 * section opens on a tap, so editing a phone number never asks for the PIN.
 */
import { MutableRefObject, useEffect, useState } from 'react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';

interface Payee {
  key: string; notes: string | null; hasQr: boolean; qrLabel: string | null; theirAccount: string | null;
  ourAccountNo: string | null; statementNames: string[];
}
interface Form { theirAccount: string; statementNames: string; qrLabel: string; ourAccountNo: string }

const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm';
const label = 'block text-xs font-medium text-muted-foreground mb-1';
const errorText = (e: unknown, fallback: string) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
const toForm = (p: Payee): Form => ({
  theirAccount: p.theirAccount ?? '', statementNames: (p.statementNames ?? []).join('\n'), qrLabel: p.qrLabel ?? '', ourAccountNo: p.ourAccountNo ?? '',
});

export function VendorPayment({ vendorId, saveRef }: { vendorId: string; saveRef: MutableRefObject<(() => Promise<void>) | null> }) {
  const key = `v:${vendorId}`;
  const base = `/payees/${encodeURIComponent(key)}`;
  const [open, setOpen] = useState(false);
  const [payee, setPayee] = useState<Payee | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => {
    setOpen(true); setBlocked(null);
    api.get(base)
      .then(({ data }) => { setPayee(data); setForm(toForm(data)); })
      .catch((e) => {
        const code = (e as { response?: { data?: { code?: string } } })?.response?.data?.code;
        setBlocked(code === 'office_pin' ? 'Enter the owner PIN, then tap again.' : 'Only people who manage Payables can see how we pay a vendor.');
      });
  };

  useEffect(() => {
    if (!payee?.hasQr) return;
    let live = true;
    api.get(`${base}/qr`, { responseType: 'blob' }).then(({ data }) => {
      const r = new FileReader();
      r.onload = () => { if (live) setQr(String(r.result)); };
      r.readAsDataURL(data as Blob);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [base, payee?.hasQr]);

  // The dialog's Save also saves this section, only when something here changed.
  useEffect(() => {
    saveRef.current = async () => {
      if (!payee || !form) return;
      const before = toForm(payee);
      if (JSON.stringify(before) === JSON.stringify(form)) return;
      const { data } = await api.put(base, {
        notes: payee.notes, qrLabel: form.qrLabel, theirAccount: form.theirAccount, ourAccountNo: form.ourAccountNo,
        statementNames: form.statementNames.split('\n'),
      });
      setPayee(data); setForm(toForm(data));
    };
    return () => { saveRef.current = null; };
  }, [base, form, payee, saveRef]);

  const uploadQr = (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    shrinkPhoto(file).then((photo) => api.put(`${base}/qr`, { photo }))
      .then(({ data }) => { setPayee((p) => (p ? { ...p, hasQr: data.hasQr } : p)); setQr(null); })
      .catch((e) => setBlocked(errorText(e, 'Could not save the QR picture')))
      .finally(() => setBusy(false));
  };

  if (!open) {
    return (
      <button type="button" onClick={load} className="w-full rounded-lg border border-dashed border-border px-3 py-2 text-left text-sm font-medium">
        How we pay them <span className="text-muted-foreground font-normal">(bank account, name on the bank statement, QR) ▸</span>
      </button>
    );
  }
  return (
    <div className="rounded-xl border border-border p-3 space-y-3">
      <p className="text-sm font-semibold">How we pay them</p>
      {blocked && <p className="text-sm text-amber-800">{blocked}</p>}
      {!blocked && !form && <p className="text-sm text-muted-foreground">Loading…</p>}
      {form && (
        <div className="grid gap-3 md:grid-cols-[1fr_9rem]">
          <div className="grid gap-3 sm:grid-cols-2">
            <label><span className={label}>Their bank account</span>
              <input className={field} placeholder="ABA 012 226 602" value={form.theirAccount} onChange={(e) => setForm({ ...form, theirAccount: e.target.value })} />
            </label>
            <label><span className={label}>Our customer number with them</span>
              <input className={field} value={form.ourAccountNo} onChange={(e) => setForm({ ...form, ourAccountNo: e.target.value })} />
            </label>
            <label><span className={label}>Bank and name on the QR</span>
              <input className={field} placeholder="ABA · SOK DARA" value={form.qrLabel} onChange={(e) => setForm({ ...form, qrLabel: e.target.value })} />
            </label>
            <label><span className={label}>Name on the bank statement</span>
              <textarea className={field} rows={2} placeholder="One per line, as the bank writes it" value={form.statementNames} onChange={(e) => setForm({ ...form, statementNames: e.target.value })} />
            </label>
          </div>
          <div className="rounded-lg border border-border p-2 text-center">
            <p className={label}>Payment QR</p>
            {qr ? <img src={qr} alt="Payment QR" className="mx-auto max-h-28 rounded" /> : <p className="py-6 text-xs text-muted-foreground">{payee?.hasQr ? 'Loading…' : 'No QR yet'}</p>}
            <label className="mt-1 inline-block cursor-pointer text-xs font-medium text-blue-600">
              {busy ? 'Saving…' : payee?.hasQr ? 'Change QR' : 'Add QR picture'}
              <input type="file" accept="image/*" className="sr-only" disabled={busy} onChange={(e) => uploadQr(e.target.files?.[0])} />
            </label>
          </div>
        </div>
      )}
      {form && <p className="text-xs text-muted-foreground">Saved with the vendor when you press Save. The same details show in Payables → Who we pay.</p>}
    </div>
  );
}
