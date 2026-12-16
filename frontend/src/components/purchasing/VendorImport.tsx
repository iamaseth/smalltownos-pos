'use client';

/**
 * Purchasing → Vendors → Import vendors. Choose a CSV, see the preview, then confirm.
 * Vendors already there are skipped (never changed); one bad row stops the whole import.
 */
import { useState } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { parseCsv } from '@/lib/csv-table';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

interface Preview {
  to_create: { row: number; name: string; contact_name: string | null; phone: string | null; payment_terms_days: number | null; bank_names: string[]; our_account_no: string | null; bank_account?: string | null }[];
  already_there: { row: number; name: string }[];
  errors: { row: number; name: string; error: string }[];
  payables_skipped: boolean;
  created?: number;
}

const errorText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not read the file';

export function VendorImport({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = () => { setRows([]); setPreview(null); };
  const choose = async (file: File | undefined) => {
    if (!file) return;
    try {
      const table = parseCsv(await file.text());
      const header = (table[0] || []).map((h) => h.trim().toLowerCase());
      const list = table.slice(1).filter((cells) => cells.some((c) => c.trim())).map((cells) => {
        const r: Record<string, string> = {};
        header.forEach((h, i) => { r[h] = (cells[i] ?? '').trim(); });
        return r;
      });
      setRows(list);
      const { data } = await api.post('/vendors/import', { rows: list, dry_run: true });
      setPreview(data);
    } catch (e) { reset(); toast.error(errorText(e)); }
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const { data } = await api.post('/vendors/import', { rows, dry_run: false });
      toast.success(`${data.created} vendor${data.created === 1 ? '' : 's'} added`);
      reset(); onDone(); onClose();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { reset(); onClose(); } }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader><DialogTitle>Import vendors</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">
          A CSV with the columns name, contact_name, phone, phone_2, telegram, address, notes, payment_terms_days, bank_names, bank_account, our_account_no.
          Vendors already in the list are skipped and never changed. Bank names, their bank account and our account number go to How we pay them.
        </p>
        <input type="file" accept=".csv,text/csv" onChange={(e) => void choose(e.target.files?.[0])} className="w-full text-sm" />
        {preview && (
          <div className="max-h-96 space-y-3 overflow-y-auto text-sm">
            <p className="font-medium">{preview.to_create.length} new vendor{preview.to_create.length === 1 ? '' : 's'}</p>
            <ul className="divide-y rounded-lg border">
              {preview.to_create.map((v) => (
                <li key={v.row} className="px-3 py-1.5">
                  <span className="font-medium">{v.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {[v.contact_name, v.phone, v.payment_terms_days != null ? `${v.payment_terms_days}-day terms` : 'terms not set',
                      v.bank_names.length ? `bank name: ${v.bank_names.join(', ')}` : '', v.bank_account ? `account ${v.bank_account}` : '', v.our_account_no ? `our no. ${v.our_account_no}` : ''].filter(Boolean).join(' · ')}
                  </span>
                </li>
              ))}
            </ul>
            {preview.already_there.length > 0 && <p className="text-muted-foreground">Already there, skipped: {preview.already_there.map((v) => v.name).join(', ')}</p>}
            {preview.payables_skipped && <p className="text-amber-700">You don&apos;t have Payables, so the bank names and account numbers will not be added. The vendors still will.</p>}
            {preview.errors.length > 0 && (
              <div className="text-red-600">
                <p className="font-medium">{preview.errors.length} row(s) to fix first:</p>
                {preview.errors.map((e) => <p key={e.row}>Row {e.row}: {e.name || '-'} ({e.error})</p>)}
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => { reset(); onClose(); }}>Cancel</Button>
          <Button onClick={() => void confirm()} disabled={busy || !preview || preview.errors.length > 0 || preview.to_create.length === 0}>
            {busy ? 'Adding…' : `Add ${preview?.to_create.length ?? 0} vendors`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
