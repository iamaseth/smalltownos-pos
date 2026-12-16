'use client';

/**
 * Who we pay (needs payables.manage: owners and Ly). Full profiles for the landlord, EDC, water,
 * internet, the accountant… plus every vendor from Purchasing with its payment extras. The
 * "name on the bank statement" is how the statement upload will recognise each payee later.
 */
import { TalentPay } from '@/components/payables/TalentPay';
import { WhoWePayImport } from '@/components/payables/WhoWePayImport';
import { VendorBills } from '@/components/payables/VendorBills';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import api from '@/lib/api';
import toast from 'react-hot-toast';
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
  empty: 'Nobody here yet. Add the landlord, EDC, water, internet, the accountant, and the owner fee.',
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
      .then(({ data }) => {
        onSaved();
        // An existing card closes with "Saved"; a new one stays open so the QR picture can be added.
        if (current) { toast.success(COPY.saved); onClose(); return; }
        setCurrent(data); setForm(toForm(data)); toast.success(COPY.saved);
      })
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
        {current && isVendor && <VendorBills payeeKey={current.key} onChanged={onSaved} />}
      </div>
    </div>
  );
}

interface OverviewRow {
  key: string; group: 'bill' | 'vendor' | 'staff' | 'owner' | 'talent'; name: string; kindLabel: string; howMuch: string; due: string;
  status: { text: string; tone: 'ok' | 'warn' | 'neutral' }; dueCents: number; paidCents: number; lateCents: number;
  open: { payee?: string; staff?: string; act?: string };
}
interface Overview {
  month: string; totals: { dueCents: number; paidCents: number; lateCount: number; lateCents: number };
  counts: Record<'all' | 'bill' | 'vendor' | 'staff' | 'owner' | 'talent', number>; rows: OverviewRow[]; salariesHidden: boolean;
}
type Filter = 'all' | 'bill' | 'vendor' | 'staff' | 'owner' | 'talent';
const SECTIONS_KEY = 'backstreet.whoWePay.sections';
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const SECTIONS: { group: Exclude<Filter, 'all'>; label: string; head: string; empty: string; summary: (rows: OverviewRow[]) => string }[] = [
  { group: 'staff', label: 'Staff', head: 'bg-emerald-50', empty: 'No salaries yet: add them on Staff → Pay.', summary: (r) => plural(r.length, 'person', 'people') },
  { group: 'talent', label: 'Talent and events', head: 'bg-emerald-50', empty: 'No act nights this month.', summary: (r) => `${plural(new Set(r.map((x) => x.name)).size, 'act', 'acts')}, ${plural(r.length, 'night', 'nights')}` },
  { group: 'vendor', label: 'Vendors', head: 'bg-emerald-50', empty: 'No vendors yet: add them in Purchasing → Vendors or Import from a sheet.', summary: (r) => `${r.length}${r.some(owing) ? ` · ${plural(r.filter(owing).length, 'to pay', 'to pay')}` : ''}` },
  { group: 'bill', label: 'Bills and services', head: 'bg-emerald-50', empty: 'Water, garbage, WiFi, rent, EDC: add them or Import from a sheet.', summary: (r) => String(r.length) },
  { group: 'owner', label: 'Owners and partners', head: 'bg-emerald-50', empty: 'Nothing for owners or partners this month.', summary: (r) => String(r.length) },
];
/** Something still to pay (or late) this month. */
function owing(r: OverviewRow): boolean { return r.dueCents > 0 || r.lateCents > 0; }
type PillTone = 'late' | 'due' | 'paid' | 'missing' | 'none';
const PILL: Record<PillTone, string> = {
  late: 'rounded-md bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-800',
  due: 'rounded-md bg-muted px-2 py-0.5 text-xs text-foreground',
  paid: 'rounded-md bg-green-100 px-2 py-0.5 text-xs text-green-800',
  missing: 'rounded-md bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900',
  none: 'text-xs text-muted-foreground',
};
const ROW = 'grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 px-4 py-2.5 text-left hover:bg-muted/60 sm:grid-cols-[minmax(0,1fr)_7rem_5.5rem_7rem]';
function pillOf(r: OverviewRow): { text: string; tone: PillTone } {
  if (r.lateCents > 0) return { text: 'Late', tone: 'late' };
  if (r.group === 'talent' && r.howMuch === 'price?' && r.paidCents === 0) return { text: 'Price missing', tone: 'missing' };
  if (r.dueCents > 0) return { text: r.status.text.startsWith('Pay later') ? r.status.text : 'To pay', tone: r.status.tone === 'warn' ? 'late' : 'due' };
  if (r.paidCents > 0) return { text: 'Paid', tone: 'paid' };
  return { text: r.status.text, tone: 'none' };
}
/** Talent rows of the same act together: one line per act, its nights inside. */
function actGroups(rows: OverviewRow[]) {
  const by = new Map<string, OverviewRow[]>();
  for (const r of rows) by.set(r.name, [...(by.get(r.name) ?? []), r]);
  return [...by.entries()].map(([name, list]) => {
    const days = list.map((r) => r.kindLabel.replace(/^Act · /, ''));
    const dueCents = list.reduce((a, r) => a + r.dueCents, 0);
    const noPrice = list.filter((r) => r.howMuch === 'price?' && r.paidCents === 0).length;
    const late = list.some((r) => r.lateCents > 0);
    const pill: { text: string; tone: PillTone } = late ? { text: 'Late', tone: 'late' } : noPrice ? { text: 'Price missing', tone: 'missing' }
      : dueCents > 0 ? { text: 'To pay', tone: 'due' } : { text: 'Paid', tone: 'paid' };
    return { name, rows: list, dueCents, noPrice, pill, dates: days[0] === days[days.length - 1] ? days[0] : `${days[0]} – ${days[days.length - 1]}` };
  }).sort((a, b) => Number(b.pill.tone === 'late') - Number(a.pill.tone === 'late') || b.dueCents - a.dueCents);
}
const monthName = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m: string, n: number) => { const d = new Date(`${m}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };

/**
 * Everyone we pay on one page: bills, vendors, staff salaries (only for people allowed to see
 * them) and owners/partners, with what is due, paid and late this month. Tap a bill, vendor or
 * owner line for its full card; tap a staff line to open Staff (salary, advances, Paid).
 */
export function WhoWePayCard() {
  const [payees, setPayees] = useState<Payee[]>([]);
  const [kinds, setKinds] = useState<Kind[]>([]);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [openState, setOpenState] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(SECTIONS_KEY) || '{}') as Record<string, boolean>; } catch { return {}; }
  });
  const [openActs, setOpenActs] = useState<Record<string, boolean>>({});
  const [moreVendors, setMoreVendors] = useState(false);
  const [editing, setEditing] = useState<Payee | null | 'new'>(null);
  const [importing, setImporting] = useState(false);
  const router = useRouter();
  const pathname = usePathname() || '';
  const load = useCallback(() => Promise.all([
    api.get('/payees').then(({ data }) => { setPayees(data.payees); setKinds(data.kinds); }),
    api.get('/payees/overview', { params: { month } }).then(({ data }) => setOverview(data)),
  ]).catch((e) => setErr(errorText(e))), [month]);
  useEffect(() => { load(); }, [load]);
  const byKey = useMemo(() => new Map(payees.map((p) => [p.key, p])), [payees]);
  const shown = useMemo(() => (overview?.rows ?? []).filter((r) => !q
    || `${r.name} ${r.kindLabel} ${(byKey.get(r.key)?.statementNames ?? []).join(' ')}`.toLowerCase().includes(q.toLowerCase())), [overview, q, byKey]);
  const sections = useMemo(() => SECTIONS.filter((sec) => sec.group !== 'staff' || (overview && !overview.salariesHidden)).map((sec) => {
    const rows = shown.filter((r) => r.group === sec.group);
    return { ...sec, rows, count: rows.length, dueCents: rows.reduce((a, r) => a + r.dueCents, 0), lateCents: rows.reduce((a, r) => a + r.lateCents, 0) };
  }), [shown, overview]);
  const isOpen = (sec: { group: string; dueCents: number; lateCents: number }) => (q ? true : openState[sec.group] ?? (sec.dueCents > 0 || sec.lateCents > 0));
  const toggle = (group: string, now: boolean) => setOpenState((old) => {
    const next = { ...old, [group]: !now };
    try { localStorage.setItem(SECTIONS_KEY, JSON.stringify(next)); } catch { /* private mode: not remembered */ }
    return next;
  });
  const [payAct, setPayAct] = useState<string | null>(null);
  const openRow = (r: OverviewRow) => {
    // An act (Events → Talent pay): open its Pay window right here.
    if (r.open.act) { if (r.status.tone !== 'ok') setPayAct(r.open.act); return; }
    if (r.open.payee) { const p = byKey.get(r.open.payee); if (p) setEditing(p); return; }
    // Salaries and advances live on the Staff page (not on the Payables phone app).
    if (r.open.staff && !pathname.startsWith('/payables-app')) router.push('/staff');
  };
  const rowButton = (r: OverviewRow, nested: boolean) => {
    const p = r.open.payee ? byKey.get(r.open.payee) : undefined;
    const extra = p ? [p.qrLabel ? `QR ${p.qrLabel}` : p.hasQr ? 'QR' : 'No QR yet', p.ourAccountNo ? `our no. ${p.ourAccountNo}` : '', p.phone ?? ''].filter(Boolean).join(' · ') : '';
    const pill = pillOf(r);
    return (
      <button type="button" onClick={() => openRow(r)} className={`${ROW} ${nested ? 'ps-8' : ''}`}>
        <span className="min-w-0">
          <span className="font-medium">{nested ? r.kindLabel.replace(/^Act · /, '') : r.name}</span>
          <span className="block truncate text-xs text-muted-foreground">{nested ? (r.howMuch === 'price?' && r.paidCents === 0 ? 'no price yet' : '') : [r.group === 'talent' ? r.kindLabel.replace(/^Act · /, '') : r.kindLabel, extra].filter(Boolean).join(' · ')}</span>
        </span>
        <span className="hidden text-xs text-muted-foreground sm:block">{r.due === '—' ? '' : `Due ${r.due}`}</span>
        <span className="text-right tabular-nums">{r.dueCents ? usd(r.dueCents) : r.paidCents ? usd(r.paidCents) : ''}</span>
        <span className={`justify-self-end ${PILL[pill.tone]}`}>{pill.text}</span>
      </button>
    );
  };

  return (
    <section className="rounded-2xl border border-border bg-card overflow-hidden" aria-label={COPY.title}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="text-lg font-bold me-2">{COPY.title}</h2>
        <input aria-label={COPY.search} placeholder="Find a name" className="ms-auto w-40 rounded-lg border border-border bg-background px-2 py-1 text-sm" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button size="sm" variant="outline" onClick={() => setImporting(true)}>Import from a sheet</Button>
        <Button size="sm" onClick={() => setEditing('new')}>{COPY.add}</Button>
      </div>
      {overview && (
        <div className="border-b border-border"><div className="grid max-w-3xl grid-cols-1 gap-2 px-4 py-3 sm:grid-cols-[auto_1fr_1fr_1fr] sm:items-center">
          <div className="flex items-center gap-1 text-sm font-semibold">
            <button type="button" aria-label="Previous month" onClick={() => setMonth((m) => shiftMonth(m, -1))} className="rounded px-2 py-1 hover:bg-muted">‹</button>
            <span className="min-w-28 text-center">{monthName(month)}</span>
            <button type="button" aria-label="Next month" onClick={() => setMonth((m) => shiftMonth(m, 1))} className="rounded px-2 py-1 hover:bg-muted">›</button>
          </div>
          <div className="rounded-lg border border-slate-200 bg-white px-3 py-2"><p className="text-xs text-slate-500">Still to pay</p><p className="text-xl font-bold tabular-nums">{usd(overview.totals.dueCents)}</p></div>
          <div className="rounded-lg border border-slate-200 bg-white px-3 py-2"><p className="text-xs text-slate-500">Paid this month</p><p className="text-xl font-bold tabular-nums text-green-700">{usd(overview.totals.paidCents)}</p></div>
          <div className={`rounded-lg border px-3 py-2 ${overview.totals.lateCount ? 'border-red-200 bg-red-50 text-red-700' : 'border-slate-200 bg-white'}`}><p className="text-xs text-slate-500">Late</p><p className="text-xl font-bold tabular-nums">{overview.totals.lateCount ? `${overview.totals.lateCount} · ${usd(overview.totals.lateCents)}` : 'None'}</p></div>
        </div></div>
      )}
      {err && <p className="px-4 pt-3 text-sm font-medium text-red-600">{err}</p>}
      {overview && q && shown.length === 0 && <p className="px-4 py-6 text-sm text-muted-foreground">Nobody called &quot;{q}&quot;.</p>}
      {overview && (overview.rows.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">{COPY.empty}</p> : (
        <div className="max-w-3xl space-y-3 px-3 py-3 sm:px-4">
          {sections.filter((sec) => !q || sec.count > 0).map((sec) => {
            const open = isOpen(sec);
            const late = sec.lateCents > 0;
            return (
              <div key={sec.group} className="overflow-hidden rounded-xl border border-emerald-200">
                <button type="button" aria-expanded={open} onClick={() => toggle(sec.group, open)}
                  className={`grid w-full grid-cols-[1fr_auto_auto] items-center gap-3 border-b border-emerald-200 px-4 py-2.5 text-left text-emerald-950 hover:bg-emerald-100 ${sec.head}`}>
                  <span className="min-w-0"><span className="text-base font-bold">{sec.label}</span> <span className="text-sm text-emerald-800/70">· {sec.summary(sec.rows)}</span></span>
                  <span className="text-right">
                    <span className="block text-base font-bold tabular-nums">{usd(sec.dueCents)}</span>
                    {late ? <span className="mt-0.5 inline-block rounded bg-red-50 px-1.5 text-xs font-semibold text-red-700">late {usd(sec.lateCents)}</span>
                      : <span className="block text-xs text-emerald-800/70">to pay</span>}
                  </span>
                  <span aria-hidden className="w-5 text-center text-emerald-700">{open ? '▾' : '▸'}</span>
                </button>
                {open && (
                  sec.count === 0 ? <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">{sec.empty}</p>
                  : sec.group === 'talent' ? (
                    <ul className="divide-y divide-border border-t border-border text-sm [&>li:nth-child(even)]:bg-muted/40">
                      {actGroups(sec.rows).map((g) => {
                        const gOpen = !!openActs[g.name] || g.rows.length === 1;
                        return (
                          <li key={g.name}>
                            {g.rows.length > 1 && (
                              <button type="button" aria-expanded={gOpen} onClick={() => setOpenActs((o) => ({ ...o, [g.name]: !gOpen }))} className={ROW}>
                                <span className="min-w-0"><span className="font-medium">{g.name}</span>
                                  <span className="block truncate text-xs text-muted-foreground">{g.rows.length} nights · {g.dates}{g.noPrice ? ` · ${g.noPrice} with no price` : ''}</span></span>
                                <span className="hidden text-xs text-muted-foreground sm:block">{gOpen ? 'tap to close' : 'tap to see nights'}</span>
                                <span className="text-right tabular-nums">{usd(g.dueCents)}</span>
                                <span className={`justify-self-end ${PILL[g.pill.tone]}`}>{g.pill.text}</span>
                              </button>
                            )}
                            {gOpen && (
                              <ul className={g.rows.length > 1 ? 'divide-y divide-border bg-muted/20' : ''}>
                                {g.rows.map((r) => <li key={r.key}>{rowButton(r, g.rows.length > 1)}</li>)}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <ul className="divide-y divide-border border-t border-border text-sm [&>li:nth-child(even)]:bg-muted/40">
                      {(sec.group === 'vendor' && !moreVendors && !q ? sec.rows.filter(owing) : sec.rows).map((r) => <li key={r.key}>{rowButton(r, false)}</li>)}
                      {sec.group === 'vendor' && !q && sec.rows.some((r) => !owing(r)) && (
                        <li>
                          <button type="button" onClick={() => setMoreVendors((v) => !v)} className="w-full px-4 py-2.5 text-left text-sm text-muted-foreground hover:bg-muted/50">
                            {moreVendors ? 'Hide vendors with nothing to pay' : `${sec.rows.filter((r) => !owing(r)).length} more vendors with nothing to pay this month · Show`}
                          </button>
                        </li>
                      )}
                    </ul>
                  )
                )}
              </div>
            );
          })}
        </div>
      ))}
      <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">Rent, EDC and other bills show &quot;paid&quot; and &quot;late&quot; once their payments are recorded (bill upload or bank statements). Vendor bills, salaries and acts (Talent) are already counted.</p>
      <WhoWePayImport open={importing} onClose={() => setImporting(false)} onDone={() => { void load(); }} />
      {payAct && <TalentPay key={payAct} payId={payAct} onDone={() => { setPayAct(null); void load(); }} />}
      {editing && <Editor key={editing === 'new' ? 'new' : editing.key} payee={editing === 'new' ? null : editing} kinds={kinds} onClose={() => setEditing(null)} onSaved={load} />}
    </section>
  );
}
