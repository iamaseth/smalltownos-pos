'use client';

/**
 * BackStreet: put back the whole database from a backup file (owner only). Used if a server move
 * or a mistake loses data. A safety backup of the current data is saved first, so it can be undone.
 */
import { useState } from 'react';
import toast from 'react-hot-toast';
import { Upload } from 'lucide-react';
import api from '@/lib/api';

type Result = { safety_backup: string; orders_in_backup: number; orders_now: number };

export function RestoreFromFileCard({ onDone }: { onDone?: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');

  const ready = !!file && pin.length >= 4 && confirm === 'RESTORE' && !busy;

  const run = async () => {
    if (!file || !ready) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const bytes = await file.arrayBuffer();
      const { data } = await api.post<Result>('/db-tools/restore-upload', bytes, {
        headers: { 'Content-Type': 'application/octet-stream', 'x-master-pin': pin, 'x-restore-confirm': confirm },
        timeout: 10 * 60 * 1000,
        maxBodyLength: Infinity,
      });
      setResult(data);
      toast.success('Database restored');
      onDone?.();
    } catch (e) {
      const message = (e as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Restore failed';
      setError(message);
      toast.error(message);
    } finally {
      setPin('');
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-red-200 bg-card p-6" data-testid="restore-from-file">
      <div className="mb-2 flex items-center gap-2">
        <Upload size={20} className="text-red-600" />
        <h2 className="font-semibold text-foreground">Restore from a backup file</h2>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        Replaces <b>all</b> current data with the backup (orders, menu, shifts). Use it only if data was lost. A safety backup of
        the current data is saved first and appears in the backup list, so this can be undone. Logins and PINs stay as they are now.
      </p>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]">
        <input type="file" accept=".db,.gz,application/gzip,application/octet-stream" aria-label="Backup file"
          onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); setError(''); }}
          className="rounded-lg border px-3 py-2 text-sm" />
        <input type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} aria-label="Master PIN"
          placeholder="Master PIN" className="w-36 rounded-lg border px-3 py-2 text-sm" />
        <input value={confirm} onChange={(e) => setConfirm(e.target.value.toUpperCase())} aria-label="Type RESTORE to confirm"
          placeholder="Type RESTORE" className="w-36 rounded-lg border px-3 py-2 text-sm" />
      </div>
      {file && <p className="mt-2 text-xs text-muted-foreground">{file.name} · {(file.size / 1024 / 1024).toFixed(1)} MB</p>}
      <button type="button" onClick={run} disabled={!ready}
        className="mt-3 rounded-lg bg-red-700 px-5 py-2 text-sm font-semibold text-white disabled:opacity-50">
        {busy ? 'Restoring… (do not close this page)' : 'Restore this backup'}
      </button>
      {result && (
        <p className="mt-3 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">
          Restored. The backup had {result.orders_in_backup} orders; the POS now has {result.orders_now}. The data from before is saved as
          <b> {result.safety_backup}</b> in the backup list.
        </p>
      )}
      {error && <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    </div>
  );
}
