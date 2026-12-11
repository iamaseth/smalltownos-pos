'use client';

/**
 * Who we pay (needs payables.manage: owners and Ly). Full profiles for the landlord, EDC, water,
 * internet, the accountant… plus every vendor from Purchasing with its payment extras. The
 * "name on the bank statement" is how the statement upload will recognise each payee later.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Button } from '@/components/ui/button';

const COPY = {
  title: 'Who we pay',
  add: 'Add who we pay',
  search: 'Search',
  all: 'All',
  bills: 'Bills and services',
  vendors: 'Vendors',
  noQr: 'No QR yet',
  qrOk: 'QR',
  bankNames: (n: number) => (n ? `${n} bank name${n > 1 ? 's' : ''}` : 'No bank name yet'),
  fixed: (a: string, d: number) => `${a} on the ${ordinal(d)}`,
  monthly: (d: number) => `changes monthly · due the ${ordinal(d)}`,
  perBill: 'per bill',
  terms: (d: number) => `${d}-day terms`,
  empty: 'Nobody yet. Add the landlord, EDC, water, internet and the accountant.',
  newTitle: 'Add who we pay',
  editTitle: (n: string) => n,
  vendorNote: 'Name, phone and contact come from Purchasing → Vendors. Here you add how to pay them.',
  name: 'Name',
  kind: 'Type',
  contact: 'Contact person',
  phone: 'Phone',
  telegram: 'Telegram',
  address: 'Business address (optional)',
  notes: 'Notes',
  qr: 'Payment QR',
  qrAdd: 'Add QR picture',
  qrChange: 'Change QR',
  qrLabel: 'Bank and name on the QR',
  qrLabelHint: 'ABA · SOK DARA',
  theirAccount: 'Their bank account (if no QR)',
  ourAccount: 'Our customer number with them',
  ourAccountHint: 'EDC customer or meter number',
  bankNamesLabel: 'Name on the bank statement',
  bankNamesHint: 'One per line, as the bank writes it',
  howPaid: 'How we pay them',
  payKinds: { fixed: 'Same amount every month', monthly: 'Changes every month', per_bill: 'Per bill' } as Record<string, string>,
  amount: 'Monthly amount ($)',
  dueDay: 'Due day of the month',
  termsDays: 'Payment terms (days)',
  save: 'Save',
  cancel: 'Cancel',
  remove: 'Remove',
  saved: 'Saved',
  failed: 'Could not save. Try again.',
};

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}
const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function errorText(e: unknown): string {
  return (e as { response?: { data?: { error?: string } } })?.response?.data?.error || COPY.failed;
}

interface Payee {
  key: string; source: 'payee' | 'vendor'; name: string; kind: string; kindLabel: string; contactName: string | null; phone: string | null;
  telegram: string | null; address: string | null; notes: string | null; hasQr: boolean; qrLabel: string | null; theirAccount: string | null;
  ourAccountNo: string | null; statementNames: string[]; payKind: 'fixed' | 'monthly' | 'per_bill'; fixedCents: number | null;
  dueDay: number | null; termsDays: number | null;
}
interface Kind { code: string; label: string }

function useDataUrl(path: string | null, version: number): string | null {
  const [got, setGot] = useState<{ key: string; url: string | null } | null>(null);
  const key = `${path}#${version}`;
  useEffect(() => {
    if (!path) return;
    let live = true;
    api.get(path, { responseType: 'blob' })
      .then(({ data }) => {
        const reader = new FileReader();
        reader.onload = () => { if (live) setGot({ key, url: String(reader.result) }); };
        reader.readAsDataURL(data as Blob);
      })
      .catch(() => { if (live) setGot({ key, url: null }); });
    return () => { live = false; };
  }, [path, key]);
  return path && got?.key === key ? got.url : null;
}

const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm';
const label = 'block text-xs font-medium text-muted-foreground mb-1';

function summary(p: Payee): string {
  const parts: string[] = [];
  if (p.payKind === 'fixed' && p.fixedCents && p.dueDay) parts.push(COPY.fixed(usd(p.fixedCents), p.dueDay));
  else if (p.payKind === 'monthly' && p.dueDay) parts.push(COPY.monthly(p.dueDay));
  else if (p.source === 'payee') parts.push(COPY.perBill);
  if (p.termsDays) parts.push(COPY.terms(p.termsDays));
  return parts.join(' · ');
}

interface Form {
  name: string; kind: string; contactName: string; phone: string; telegram: string; address: string; notes: string; qrLabel: string;
  theirAccount: string; ourAccountNo: string; statementNames: string; payKind: string; fixedAmount: string; dueDay: string; termsDays: string;
}
function toForm(p: Payee | null): Form {
  return {
    name: p?.name ?? '', kind: p?.kind ?? 'electricity', contactName: p?.contactName ?? '', phone: p?.phone ?? '', telegram: p?.telegram ?? '',
    address: p?.address ?? '', notes: p?.notes ?? '', qrLabel: p?.qrLabel ?? '', theirAccount: p?.theirAccount ?? '', ourAccountNo: p?.ourAccountNo ?? '',
    statementNames: (p?.statementNames ?? []).join('\n'), payKind: p?.payKind ?? 'monthly', fixedAmount: p?.fixedCents ? String(p.fixedCents / 100) : '',
    dueDay: p?.dueDay ? String(p.dueDay) : '', termsDays: p?.termsDays != null ? String(p.termsDays) : '',
  };
}

function Editor({ payee, kinds, onClose, onSaved }: { payee: Payee | null; kinds: Kind[]; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<Form>(() => toForm(payee));
  const [current, setCurrent] = useState<Payee | null>(payee);
  const [qrVersion, setQrVersion] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const qrUrl = useDataUrl(current?.hasQr ? `/payees/${encodeURIComponent(current.key)}/qr` : null, qrVersion);
  const isVendor = current?.source === 'vendor';
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));

  const body = () => ({
    ...form, statementNames: form.statementNames.split('\n'),
    fixedAmount: form.fixedAmount === '' ? null : Number(form.fixedAmount), dueDay: form.dueDay === '' ? null : Number(form.dueDay),
    termsDays: form.termsDays === '' ? null : Number(form.termsDays),
  });
  const save = () => {
    setBusy(true); setErr(null);
    (current ? api.put(`/payees/${encodeURIComponent(current.key)}`, body()) : api.post('/payees', body()))
      .then(({ data }) => { setCurrent(data); setForm(toForm(data)); onSaved(); })
      .catch((e) => setErr(errorText(e)))
      .finally(() => setBusy(false));
  };
  const uploadQr = (file: File | undefined) => {
    if (!file || !current) return;
    setBusy(true); setErr(null);
    shrinkPhoto(file).then((photo) => api.put(`/payees/${encodeURIComponent(current.key)}/qr`, { photo }))
      .then(({ data }) => { setCurrent(data); setQrVersion((v) => v + 1); onSaved(); })
      .catch((e) => setErr(errorText(e)))
      .finally(() => setBusy(false));
  };
  const remove = () => {
    if (!current) return;
    api.post(`/payees/${encodeURIComponent(current.key)}/remove`).then(() => { onSaved(); onClose(); }).catch((e) => setErr(errorText(e)));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label={current ? current.name : COPY.newTitle} className="my-8 w-full max-w-2xl rounded-2xl bg-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-bold">{current ? COPY.editTitle(current.name) : COPY.newTitle}</h2>
          <Button variant="ghost" size="sm" onClick={onClose}>{COPY.cancel}</Button>
        </div>
        {isVendor && <p className="text-sm text-muted-foreground">{COPY.vendorNote}</p>}
        <div className="grid gap-4 md:grid-cols-[1fr_11rem]">
          <div className="grid gap-3 sm:grid-cols-2">
            {!isVendor && (
              <>
                <label><span className={label}>{COPY.name}</span><input className={field} value={form.name} onChange={(e) => set({ name: e.target.value })} /></label>
                <label><span className={label}>{COPY.kind}</span>
                  <select className={field} value={form.kind} onChange={(e) => set({ kind: e.target.value })}>
                    {kinds.map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
                  </select>
                </label>
                <label><span className={label}>{COPY.contact}</span><input className={field} value={form.contactName} onChange={(e) => set({ contactName: e.target.value })} /></label>
                <label><span className={label}>{COPY.phone}</span><input className={field} inputMode="tel" value={form.phone} onChange={(e) => set({ phone: e.target.value })} /></label>
                <label><span className={label}>{COPY.telegram}</span><input className={field} value={form.telegram} onChange={(e) => set({ telegram: e.target.value })} /></label>
                <label><span className={label}>{COPY.address}</span><input className={field} value={form.address} onChange={(e) => set({ address: e.target.value })} /></label>
              </>
            )}
            <label><span className={label}>{COPY.ourAccount}</span><input className={field} placeholder={COPY.ourAccountHint} value={form.ourAccountNo} onChange={(e) => set({ ourAccountNo: e.target.value })} /></label>
            <label><span className={label}>{COPY.qrLabel}</span><input className={field} placeholder={COPY.qrLabelHint} value={form.qrLabel} onChange={(e) => set({ qrLabel: e.target.value })} /></label>
            <label><span className={label}>{COPY.theirAccount}</span><input className={field} value={form.theirAccount} onChange={(e) => set({ theirAccount: e.target.value })} /></label>
            <label className="sm:col-span-2"><span className={label}>{COPY.bankNamesLabel}</span>
              <textarea className={field} rows={2} placeholder={COPY.bankNamesHint} value={form.statementNames} onChange={(e) => set({ statementNames: e.target.value })} />
            </label>
          </div>
          <div className="rounded-xl border border-border p-3 text-center">
            <p className={label}>{COPY.qr}</p>
            {qrUrl ? <img src={qrUrl} alt={COPY.qr} className="mx-auto max-h-40 rounded" /> : <p className="py-10 text-sm text-muted-foreground">{COPY.noQr}</p>}
            {current && (
              <label className="mt-2 inline-block cursor-pointer text-sm font-medium text-blue-600">
                {current.hasQr ? COPY.qrChange : COPY.qrAdd}
                <input type="file" accept="image/*" className="sr-only" onChange={(e) => uploadQr(e.target.files?.[0])} />
              </label>
            )}
          </div>
        </div>
        {!isVendor && (
          <div className="border-t border-border pt-3 grid gap-3 sm:grid-cols-4">
            <label className="sm:col-span-2"><span className={label}>{COPY.howPaid}</span>
              <select className={field} value={form.payKind} onChange={(e) => set({ payKind: e.target.value })}>
                {Object.entries(COPY.payKinds).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            {form.payKind === 'fixed' && <label><span className={label}>{COPY.amount}</span><input className={field} inputMode="decimal" value={form.fixedAmount} onChange={(e) => set({ fixedAmount: e.target.value.replace(/[^\d.]/g, '') })} /></label>}
            {form.payKind !== 'per_bill' && <label><span className={label}>{COPY.dueDay}</span><input className={field} type="number" min={1} max={28} value={form.dueDay} onChange={(e) => set({ dueDay: e.target.value })} /></label>}
            <label><span className={label}>{COPY.termsDays}</span><input className={field} type="number" min={0} max={120} value={form.termsDays} onChange={(e) => set({ termsDays: e.target.value })} /></label>
          </div>
        )}
        <label className="block"><span className={label}>{COPY.notes}</span><input className={field} value={form.notes} onChange={(e) => set({ notes: e.target.value })} /></label>
        {err && <p className="text-sm font-medium text-red-600">{err}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={save} disabled={busy}>{COPY.save}</Button>
          {current && !isVendor && <Button variant="ghost" onClick={remove}>{COPY.remove}</Button>}
          {!current && <span className="text-xs text-muted-foreground">Save first, then add the QR picture.</span>}
        </div>
      </div>
    </div>
  );
}

export function WhoWePayCard() {
  const [payees, setPayees] = useState<Payee[]>([]);
  const [kinds, setKinds] = useState<Kind[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'bills' | 'vendors'>('all');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Payee | null | 'new'>(null);
  const load = useCallback(() => api.get('/payees').then(({ data }) => { setPayees(data.payees); setKinds(data.kinds); }).catch((e) => setErr(errorText(e))), []);
  useEffect(() => { load(); }, [load]);
  const shown = useMemo(() => payees.filter((p) => (filter === 'all' || (filter === 'vendors') === (p.source === 'vendor'))
    && (!q || `${p.name} ${p.kindLabel} ${p.statementNames.join(' ')}`.toLowerCase().includes(q.toLowerCase()))), [payees, filter, q]);
  const tab = (k: typeof filter, text: string) => (
    <button type="button" onClick={() => setFilter(k)} className={`rounded-lg px-3 py-1 text-sm ${filter === k ? 'bg-foreground text-background' : 'text-muted-foreground hover:bg-muted'}`}>{text}</button>
  );

  return (
    <section className="rounded-2xl border border-border bg-card overflow-hidden" aria-label={COPY.title}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="text-lg font-bold me-2">{COPY.title}</h2>
        {tab('all', COPY.all)}{tab('bills', COPY.bills)}{tab('vendors', COPY.vendors)}
        <input aria-label={COPY.search} placeholder={COPY.search} className="ms-auto w-40 rounded-lg border border-border bg-background px-2 py-1 text-sm" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button size="sm" onClick={() => setEditing('new')}>{COPY.add}</Button>
      </div>
      {err && <p className="px-4 pt-3 text-sm font-medium text-red-600">{err}</p>}
      {shown.length === 0 && <p className="px-4 py-6 text-sm text-muted-foreground">{COPY.empty}</p>}
      <ul className="divide-y divide-border text-sm">
        {shown.map((p) => (
          <li key={p.key}>
            <button type="button" onClick={() => setEditing(p)} className="grid w-full grid-cols-[1fr_auto] items-center gap-x-3 px-4 py-2.5 text-left hover:bg-muted/50 sm:grid-cols-[1fr_12rem_8rem_9rem]">
              <span className="min-w-0">
                <span className="font-medium">{p.name}</span> <span className="text-muted-foreground">· {p.kindLabel}</span>
                <span className="block truncate text-xs text-muted-foreground">{[summary(p), p.ourAccountNo ? `our no. ${p.ourAccountNo}` : '', p.phone ?? ''].filter(Boolean).join(' · ')}</span>
              </span>
              <span className="hidden truncate text-xs text-muted-foreground sm:block">{p.qrLabel ?? ''}</span>
              <span className={`hidden text-xs sm:block ${p.hasQr ? 'text-green-700' : 'text-amber-700'}`}>{p.hasQr ? `✓ ${COPY.qrOk}` : COPY.noQr}</span>
              <span className={`text-right text-xs ${p.statementNames.length ? 'text-muted-foreground' : 'text-amber-700'}`}>{COPY.bankNames(p.statementNames.length)}</span>
            </button>
          </li>
        ))}
      </ul>
      {editing && <Editor key={editing === 'new' ? 'new' : editing.key} payee={editing === 'new' ? null : editing} kinds={kinds} onClose={() => setEditing(null)} onSaved={load} />}
    </section>
  );
}
