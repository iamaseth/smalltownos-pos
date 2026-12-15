'use client';

/**
 * Payables → Who we pay → Import from a sheet. Choose the "Who we pay" sheet (Excel or CSV) or paste
 * its rows, see where each one goes (vendor, Who we pay, act in Events) and what is already on the
 * till, then press Import. Names already on the till are never made twice or changed.
 */
import { useState } from 'react';
import api from '@/lib/api';
import { parseCsv } from '@/lib/csv-table';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

type Target = 'vendor' | 'payee' | 'act';
interface Line { row: number; name: string; target: Target; kind: string; phone: string | null; bankName: string | null; bankAccount: string | null; usualCents: number | null }
interface Result {
  to_create: Line[];
  already_there: { row: number; name: string; target: Target; differences: string[] }[];
  skipped: { row: number; name: string; why: string }[];
  errors: { row: number; name: string; error: string }[];
  created: number;
}
type Source = { table: string[][] } | { xlsx: string };

const WHERE: Record<Target, string> = { vendor: 'Vendor (Purchasing)', payee: 'Who we pay', act: 'Act (Events)' };
const errorText = (e: unknown) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not read the sheet';

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsDataURL(file);
  });
}

/** Rows copied from a sheet arrive as tab-separated lines. */
function parsePasted(text: string): string[][] {
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split('\t'));
}

export function WhoWePayImport({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [source, setSource] = useState<Source | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pasted, setPasted] = useState('');

  const reset = () => { setSource(null); setResult(null); setErr(null); setPasted(''); };
  const close = () => { reset(); onClose(); };

  const preview = async (s: Source) => {
    setBusy(true); setErr(null); setResult(null);
    try {
      const { data } = await api.post('/payees/import', { ...s, dry_run: true });
      setSource(s); setResult(data);
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  };

  const choose = async (file: File | undefined) => {
    if (!file) return;
    if (/\.xlsx$/i.test(file.name)) await preview({ xlsx: await readAsBase64(file) });
    else await preview({ table: parseCsv(await file.text()) });
  };

  const confirm = async () => {
    if (!source) return;
    setBusy(true); setErr(null);
    try {
      const { data } = await api.post('/payees/import', { ...source, dry_run: false });
      setResult(data);
      onDone();
    } catch (e) { setErr(errorText(e)); }
    finally { setBusy(false); }
  };

  const done = result && result.created > 0;
  const counts = (t: Target) => result?.to_create.filter((l) => l.target === t).length ?? 0;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader><DialogTitle>Import from a sheet</DialogTitle></DialogHeader>
        {!result && (
          <div className="space-y-3 text-sm">
            <p>Choose the <b>Who we pay</b> sheet (Excel or CSV), or copy its rows with the column names and paste them below. You see everything before anything is saved.</p>
            <input type="file" accept=".xlsx,.csv,text/csv" disabled={busy} onChange={(e) => void choose(e.target.files?.[0])} className="block w-full text-sm" />
            <textarea value={pasted} onChange={(e) => setPasted(e.target.value)} rows={4} placeholder="Or paste the rows here (first row: Name, Type, …)" className="w-full rounded-lg border border-border bg-background p-2 text-sm" />
            <Button size="sm" variant="outline" disabled={busy || !pasted.trim()} onClick={() => void preview({ table: parsePasted(pasted) })}>Show what will be imported</Button>
          </div>
        )}
        {err && <p className="text-sm font-medium text-red-600">{err}</p>}
        {result && (
          <div className="space-y-3 text-sm">
            {done ? (
              <p className="rounded-lg bg-emerald-50 px-3 py-2 font-medium text-emerald-900">Imported {result.created}: {counts('vendor')} vendors, {counts('payee')} in Who we pay, {counts('act')} acts.</p>
            ) : (
              <p>Ready to add <b>{result.to_create.length}</b>: {counts('vendor')} vendors, {counts('payee')} in Who we pay, {counts('act')} acts in Events.</p>
            )}
            {result.errors.length > 0 && (
              <div className="rounded-lg bg-red-50 px-3 py-2 text-red-900">
                <p className="font-semibold">Fix these rows in the sheet first (nothing is imported while there are problems):</p>
                <ul className="mt-1 list-disc ps-5">{result.errors.map((e) => <li key={e.row}>Row {e.row} · {e.name}: {e.error}</li>)}</ul>
              </div>
            )}
            {result.to_create.length > 0 && (
              <div>
                <p className="font-semibold">{done ? 'Added' : 'New'}</p>
                <table className="mt-1 w-full text-xs">
                  <thead><tr className="text-left text-muted-foreground"><th className="py-1">Name</th><th>Goes to</th><th>Phone</th><th>Bank</th></tr></thead>
                  <tbody>{result.to_create.map((l) => (
                    <tr key={l.row} className="border-t border-border"><td className="py-1 font-medium">{l.name}</td><td>{WHERE[l.target]}</td><td>{l.phone ?? ''}</td><td>{[l.bankName, l.bankAccount].filter(Boolean).join(' · ')}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            )}
            {result.already_there.length > 0 && (
              <div>
                <p className="font-semibold">Already on the till (not changed)</p>
                <ul className="mt-1 list-disc ps-5 text-xs">{result.already_there.map((a) => <li key={a.row}>{a.name} · {WHERE[a.target]}{a.differences.length ? ` · check: ${a.differences.join(', ')}` : ''}</li>)}</ul>
              </div>
            )}
            {result.skipped.length > 0 && (
              <div>
                <p className="font-semibold">Left out</p>
                <ul className="mt-1 list-disc ps-5 text-xs">{result.skipped.map((s) => <li key={s.row}>{s.name}: {s.why}</li>)}</ul>
              </div>
            )}
            <p className="text-xs text-muted-foreground">Bank and phone numbers come from invoice photos: check them on each profile before paying. Nothing is linked to ingredients.</p>
          </div>
        )}
        <DialogFooter>
          {result && !done && <Button variant="outline" onClick={reset} disabled={busy}>Choose another sheet</Button>}
          {result && !done && <Button onClick={() => void confirm()} disabled={busy || result.errors.length > 0 || result.to_create.length === 0}>Import {result.to_create.length}</Button>}
          {(!result || done) && <Button variant="outline" onClick={close}>{done ? 'Done' : 'Cancel'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
