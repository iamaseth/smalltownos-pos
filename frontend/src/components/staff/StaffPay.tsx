'use client';

/**
 * Staff pay (needs the staff.pay permission: owners, Ly and Bobo).
 * - StaffPayCard: one person's salary, pay day, phone, Telegram, payment QR, permit expiry,
 *   papers on file, and advances (always taken off the next salary in full).
 * - SalariesCard: the salary list for a month: salary − advances = to pay, Show QR, Paid.
 * Never asks for ID numbers or home addresses: those papers stay in the private Drive folder.
 */
import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Button } from '@/components/ui/button';

const COPY = {
  payTitle: 'Pay',
  pick: 'Choose a person',
  salary: 'Salary per month ($)',
  payDay: 'Pay day',
  payDayHint: 'Day of the month',
  phone: 'Phone',
  telegram: 'Telegram',
  qrLabel: 'Bank and name on the QR',
  qrLabelHint: 'ABA · LY S.',
  qr: 'Payment QR',
  qrAdd: 'Add QR picture',
  qrChange: 'Change QR',
  noQr: 'No QR yet',
  foreign: 'Foreign staff',
  permit: 'Work permit expires',
  papers: 'Papers on file',
  contract: 'Contract',
  id: 'ID',
  workPermit: 'Work permit',
  papersNote: 'Keep the papers in the "staff documents" Drive folder, not here.',
  save: 'Save',
  saved: 'Saved',
  advances: 'Borrowed money',
  advancesNote: 'Staff borrowed from the company. Taken off the next pay in full.',
  noAdvances: 'Nothing borrowed.',
  give: 'Staff borrows money',
  amount: 'Amount ($)',
  from: 'From',
  sources: { drawer: 'Cash drawer (shift pay-out)', aba: 'ABA', acleda: 'ACLEDA', cash: 'Owner cash' } as Record<string, string>,
  note: 'Why (optional)',
  remove: 'Remove',
  open: 'not taken off yet',
  takenOff: (m: string) => `taken off ${monthLabel(m)} salary`,
  by: (n: string) => `given by ${n}`,
  salaries: 'Salaries',
  due: (d: string) => `due ${dayLabel(d)}`,
  total: 'Salaries',
  advanceOff: 'Already paid (parts and borrowed)',
  toPay: 'To pay',
  left: 'Still to pay',
  who: 'Who',
  advance: 'Borrowed',
  showQr: 'Show QR',
  paidCash: 'Paid in cash',
  paid: (via: string, at: string) => `Paid ${dayLabel(at.slice(0, 10))} · ${via === 'cash' ? 'cash' : via === 'parts' ? 'in parts' : 'QR'}`,
  undo: 'Undo',
  owes: (a: string) => `Borrowed money is ${a} more than the pay`,
  permitSoon: (d: string) => `Work permit ends ${dayLabel(d)}`,
  none: 'No salaries yet. Add a salary on a person under Staff → Pay.',
  payWho: (n: string, m: string) => `Pay ${n} · ${monthLabel(m)} salary`,
  scan: 'Scan with your bank app, pay, then press Paid.',
  shot: 'Add the bank screenshot (optional)',
  cancel: 'Cancel',
  markPaid: 'Paid',
  failed: 'Could not save. Try again.',
};

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
function monthLabel(m: string): string {
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function dayLabel(d: string): string {
  const [y, mo, da] = d.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, da)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function errorText(e: unknown): string {
  const data = (e as { response?: { data?: { error?: string } } })?.response?.data;
  return data?.error || COPY.failed;
}
function thisMonth(offset = 0): string {
  const d = new Date();
  const t = new Date(d.getFullYear(), d.getMonth() + offset, 1);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`;
}

interface Pay {
  userId: string; name: string; role: string; salaryCents: number; payDay: number; startDate: string | null; phone: string | null; telegram: string | null;
  hasQr: boolean; qrLabel: string | null; isForeign: boolean; permitExpires: string | null;
  papers: { contract: boolean; id: boolean; permit: boolean }; openAdvancesCents: number;
}
interface Advance { id: number; userId: string; amountCents: number; givenOn: string; source: string; note: string | null; givenBy: string | null; takenOffMonth: string | null }
interface SalaryLine {
  userId: string; name: string; salaryCents: number; advancesCents: number; toPayCents: number; hasQr: boolean; qrLabel: string | null;
  owesCents: number; permitExpires: string | null; paid: null | { cents: number; via: string; at: string; by: string | null; hasProof: boolean };
}
interface SalaryMonth { month: string; dueOn: string; lines: SalaryLine[]; totals: { salaryCents: number; advancesCents: number; toPayCents: number; paidCents: number; leftCents: number } }

function useBlobUrl(path: string | null, version: number): string | null {
  const [got, setGot] = useState<{ key: string; url: string | null } | null>(null);
  const key = `${path}#${version}`;
  useEffect(() => {
    if (!path) return;
    // A data URL, not a blob: URL: the page's security rules only allow data: pictures.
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

export function StaffPayCard() {
  const [people, setPeople] = useState<Pay[]>([]);
  const [userId, setUserId] = useState('');
  const [form, setForm] = useState<Pay | null>(null);
  const [salary, setSalary] = useState('');
  const [advances, setAdvances] = useState<Advance[]>([]);
  const [qrVersion, setQrVersion] = useState(0);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [adv, setAdv] = useState({ amount: '', source: 'aba', note: '' });
  const qrUrl = useBlobUrl(form?.hasQr ? `/staff-pay/people/${form.userId}/qr` : null, qrVersion);

  const loadPeople = useCallback(() => api.get('/staff-pay/people').then(({ data }) => setPeople(data)).catch(() => setPeople([])), []);
  useEffect(() => { loadPeople(); }, [loadPeople]);
  useEffect(() => {
    if (!userId) return;
    api.get(`/staff-pay/people/${userId}`).then(({ data }) => {
      setForm(data.pay); setSalary(data.pay.salaryCents ? String(data.pay.salaryCents / 100) : ''); setAdvances(data.advances);
    }).catch((e) => setMsg({ ok: false, text: errorText(e) }));
  }, [userId]);

  const save = () => {
    if (!form) return;
    setBusy(true); setMsg(null);
    api.put(`/staff-pay/people/${form.userId}`, {
      salary: salary === '' ? 0 : Number(salary), payDay: form.payDay, startDate: form.startDate ?? '', phone: form.phone, telegram: form.telegram, qrLabel: form.qrLabel,
      isForeign: form.isForeign, permitExpires: form.permitExpires, papers: form.papers,
    }).then(({ data }) => { setForm(data); setMsg({ ok: true, text: COPY.saved }); loadPeople(); })
      .catch((e) => setMsg({ ok: false, text: errorText(e) }))
      .finally(() => setBusy(false));
  };
  const uploadQr = (file: File | undefined) => {
    if (!file || !form) return;
    setBusy(true); setMsg(null);
    shrinkPhoto(file).then((photo) => api.put(`/staff-pay/people/${form.userId}/qr`, { photo }))
      .then(({ data }) => { setForm((f) => (f ? { ...f, hasQr: data.hasQr } : f)); setQrVersion((v) => v + 1); loadPeople(); })
      .catch((e) => setMsg({ ok: false, text: errorText(e) }))
      .finally(() => setBusy(false));
  };
  const give = () => {
    if (!form) return;
    setBusy(true); setMsg(null);
    api.post('/staff-pay/advances', { userId: form.userId, amount: Number(adv.amount), source: adv.source, note: adv.note })
      .then(({ data }) => { setAdvances(data.advances); setForm((f) => (f ? { ...f, openAdvancesCents: data.pay.openAdvancesCents } : f)); setAdv({ amount: '', source: adv.source, note: '' }); loadPeople(); })
      .catch((e) => setMsg({ ok: false, text: errorText(e) }))
      .finally(() => setBusy(false));
  };
  const remove = (id: number) => {
    if (!form) return;
    api.post(`/staff-pay/advances/${id}/remove`)
      .then(() => api.get(`/staff-pay/people/${form.userId}`))
      .then(({ data }) => { setAdvances(data.advances); setForm(data.pay); loadPeople(); })
      .catch((e) => setMsg({ ok: false, text: errorText(e) }));
  };
  const set = (patch: Partial<Pay>) => setForm((f) => (f ? { ...f, ...patch } : f));

  return (
    <section className="rounded-2xl border border-border bg-card p-4 space-y-4" aria-label={COPY.payTitle}>
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-bold">{COPY.payTitle}</h2>
        <select aria-label={COPY.pick} className={`${field} max-w-xs`} value={userId} onChange={(e) => { setMsg(null); setForm(null); setAdvances([]); setUserId(e.target.value); }}>
          <option value="">{COPY.pick}</option>
          {people.map((p) => <option key={p.userId} value={p.userId}>{p.name}{p.salaryCents ? ` · ${usd(p.salaryCents)}` : ''}</option>)}
        </select>
      </div>
      {msg && <p className={`text-sm font-medium ${msg.ok ? 'text-green-600' : 'text-red-600'}`}>{msg.text}</p>}
      {form && (
        <>
          <div className="grid gap-4 md:grid-cols-[1fr_11rem]">
            <div className="grid gap-3 sm:grid-cols-2">
              <label><span className={label}>{COPY.salary}</span><input className={field} inputMode="decimal" value={salary} onChange={(e) => setSalary(e.target.value.replace(/[^\d.]/g, ''))} /></label>
              <label><span className={label}>{COPY.payDay}</span><input className={field} type="number" min={1} max={28} value={form.payDay} onChange={(e) => set({ payDay: Number(e.target.value) || 1 })} /></label>
              <label className="sm:col-span-2"><span className={label}>Started work on</span><input className={field} type="date" value={form.startDate ?? ''} onChange={(e) => set({ startDate: e.target.value || null })} />
                <span className="mt-1 block text-xs text-neutral-500">No wages are owed before this day. The first month is paid by the days worked.</span></label>
              <label><span className={label}>{COPY.phone}</span><input className={field} inputMode="tel" value={form.phone ?? ''} onChange={(e) => set({ phone: e.target.value })} /></label>
              <label><span className={label}>{COPY.telegram}</span><input className={field} value={form.telegram ?? ''} onChange={(e) => set({ telegram: e.target.value })} /></label>
              <label className="sm:col-span-2"><span className={label}>{COPY.qrLabel}</span><input className={field} placeholder={COPY.qrLabelHint} value={form.qrLabel ?? ''} onChange={(e) => set({ qrLabel: e.target.value })} /></label>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.isForeign} onChange={(e) => set({ isForeign: e.target.checked })} /> {COPY.foreign}</label>
              {form.isForeign && <label><span className={label}>{COPY.permit}</span><input className={field} type="date" value={form.permitExpires ?? ''} onChange={(e) => set({ permitExpires: e.target.value || null })} /></label>}
            </div>
            <div className="rounded-xl border border-border p-3 text-center">
              <p className={label}>{COPY.qr}</p>
              {qrUrl ? <img src={qrUrl} alt={COPY.qr} className="mx-auto max-h-40 rounded" /> : <p className="py-10 text-sm text-muted-foreground">{COPY.noQr}</p>}
              <label className="mt-2 inline-block cursor-pointer text-sm font-medium text-blue-600">
                {form.hasQr ? COPY.qrChange : COPY.qrAdd}
                <input type="file" accept="image/*" className="sr-only" onChange={(e) => uploadQr(e.target.files?.[0])} />
              </label>
            </div>
          </div>
          <div className="border-t border-border pt-3">
            <p className="text-sm font-semibold">{COPY.papers}</p>
            <div className="mt-1 flex flex-wrap gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" checked={form.papers.contract} onChange={(e) => set({ papers: { ...form.papers, contract: e.target.checked } })} /> {COPY.contract}</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={form.papers.id} onChange={(e) => set({ papers: { ...form.papers, id: e.target.checked } })} /> {COPY.id}</label>
              {form.isForeign && <label className="flex items-center gap-2"><input type="checkbox" checked={form.papers.permit} onChange={(e) => set({ papers: { ...form.papers, permit: e.target.checked } })} /> {COPY.workPermit}</label>}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{COPY.papersNote}</p>
          </div>
          <Button onClick={save} disabled={busy}>{COPY.save}</Button>

          <div className="border-t border-border pt-3 space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-sm font-semibold">{COPY.advances} <span className="font-normal text-muted-foreground">{COPY.advancesNote}</span></p>
              {form.openAdvancesCents > 0 && <span className="text-sm font-semibold text-red-600">−{usd(form.openAdvancesCents)}</span>}
            </div>
            {advances.length === 0 && <p className="text-sm text-muted-foreground">{COPY.noAdvances}</p>}
            <ul className="divide-y divide-border text-sm">
              {advances.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span>
                    {dayLabel(a.givenOn)} · {usd(a.amountCents)} · {COPY.sources[a.source] ?? a.source}{a.givenBy ? ` · ${COPY.by(a.givenBy)}` : ''}
                    <span className="block text-xs text-muted-foreground">{a.note ? `${a.note} · ` : ''}{a.takenOffMonth ? COPY.takenOff(a.takenOffMonth) : COPY.open}</span>
                  </span>
                  {!a.takenOffMonth && a.source !== 'drawer' && <Button variant="ghost" size="sm" onClick={() => remove(a.id)}>{COPY.remove}</Button>}
                </li>
              ))}
            </ul>
            <div className="grid gap-2 sm:grid-cols-[7rem_1fr_1fr_auto] sm:items-end">
              <label><span className={label}>{COPY.amount}</span><input className={field} inputMode="decimal" value={adv.amount} onChange={(e) => setAdv({ ...adv, amount: e.target.value.replace(/[^\d.]/g, '') })} /></label>
              <label><span className={label}>{COPY.from}</span>
                <select className={field} value={adv.source} onChange={(e) => setAdv({ ...adv, source: e.target.value })}>
                  {Object.entries(COPY.sources).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
              <label><span className={label}>{COPY.note}</span><input className={field} value={adv.note} onChange={(e) => setAdv({ ...adv, note: e.target.value })} /></label>
              <Button variant="outline" onClick={give} disabled={busy || !Number(adv.amount)}>{COPY.give}</Button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function PayDialog({ line, month, onClose, onDone }: { line: SalaryLine; month: string; onClose: () => void; onDone: (m: SalaryMonth) => void }) {
  const qrUrl = useBlobUrl(line.hasQr ? `/staff-pay/people/${line.userId}/qr` : null, 0);
  const [shot, setShot] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const paid = () => {
    setBusy(true); setErr(null);
    api.post('/staff-pay/salaries/paid', { userId: line.userId, month, via: 'qr', proof: shot })
      .then(({ data }) => onDone(data)).catch((e) => setErr(errorText(e))).finally(() => setBusy(false));
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div role="dialog" aria-modal="true" aria-label={COPY.payWho(line.name, month)} className="w-full max-w-sm rounded-2xl bg-card p-5 text-center space-y-3">
        <p className="text-sm text-muted-foreground">{COPY.payWho(line.name, month)}</p>
        <p className="text-3xl font-bold tabular-nums">{usd(line.toPayCents)}</p>
        {qrUrl && <img src={qrUrl} alt={COPY.qr} className="mx-auto max-h-64 rounded" />}
        {line.qrLabel && <p className="text-sm">{line.qrLabel}</p>}
        <p className="text-xs text-muted-foreground">{COPY.scan}</p>
        <label className="block text-sm font-medium text-blue-600 cursor-pointer">
          {shot ? '✓ ' : ''}{COPY.shot}
          <input type="file" accept="image/*" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; if (f) shrinkPhoto(f).then(setShot).catch(() => setShot(null)); }} />
        </label>
        {err && <p className="text-sm font-medium text-red-600">{err}</p>}
        <div className="flex justify-center gap-2">
          <Button variant="outline" onClick={onClose}>{COPY.cancel}</Button>
          <Button onClick={paid} disabled={busy}>{COPY.markPaid}</Button>
        </div>
      </div>
    </div>
  );
}

export function SalariesCard() {
  const [month, setMonth] = useState(() => thisMonth(new Date().getDate() <= 10 ? -1 : 0));
  const [data, setData] = useState<SalaryMonth | null>(null);
  const [paying, setPaying] = useState<SalaryLine | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api.get('/staff-pay/salaries', { params: { month } }).then(({ data }) => setData(data)).catch((e) => setErr(errorText(e))), [month]);
  useEffect(() => { load(); }, [load]);
  const cash = (l: SalaryLine) => api.post('/staff-pay/salaries/paid', { userId: l.userId, month, via: 'cash' }).then(({ data }) => setData(data)).catch((e) => setErr(errorText(e)));
  const undo = (l: SalaryLine) => api.post('/staff-pay/salaries/undo', { userId: l.userId, month }).then(({ data }) => setData(data)).catch((e) => setErr(errorText(e)));
  const box = 'rounded-xl bg-muted px-3 py-2';
  const [nowMs] = useState(() => Date.now());
  const soon = (d: string | null) => !!d && (new Date(d).getTime() - nowMs) < 75 * 86_400_000;

  return (
    <section className="rounded-2xl border border-border bg-card overflow-hidden" aria-label={COPY.salaries}>
      <div className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <h2 className="text-lg font-bold">{COPY.salaries}</h2>
        <input type="month" aria-label={COPY.salaries} className="rounded-lg border border-border bg-background px-2 py-1 text-sm" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        {data && <span className="text-sm text-muted-foreground">{monthLabel(data.month)} · {COPY.due(data.dueOn)}</span>}
      </div>
      {err && <p className="px-4 pt-3 text-sm font-medium text-red-600">{err}</p>}
      {data && (
        <div className="p-4 space-y-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className={box}><p className="text-xs text-muted-foreground">{COPY.total}</p><p className="text-lg font-bold tabular-nums">{usd(data.totals.salaryCents)}</p></div>
            <div className={box}><p className="text-xs text-muted-foreground">{COPY.advanceOff}</p><p className="text-lg font-bold tabular-nums">−{usd(data.totals.advancesCents)}</p></div>
            <div className={box}><p className="text-xs text-muted-foreground">{COPY.toPay}</p><p className="text-lg font-bold tabular-nums">{usd(data.totals.toPayCents)}</p></div>
            <div className={`${box} ${data.totals.leftCents > 0 ? 'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100' : ''}`}><p className="text-xs opacity-80">{COPY.left}</p><p className="text-lg font-bold tabular-nums">{usd(data.totals.leftCents)}</p></div>
          </div>
          {data.lines.length === 0 && <p className="text-sm text-muted-foreground">{COPY.none}</p>}
          <ul className="divide-y divide-border text-sm">
            {data.lines.map((l) => (
              <li key={l.userId} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 py-2 sm:grid-cols-[1fr_6rem_6rem_6rem_12rem]">
                <span className="min-w-0">
                  <span className="font-medium">{l.name}</span>
                  {!l.paid && !l.hasQr && <span className="block text-xs text-amber-700">{COPY.noQr}</span>}
                  {soon(l.permitExpires) && <span className="block text-xs text-amber-700">{COPY.permitSoon(l.permitExpires as string)}</span>}
                  {l.owesCents > 0 && <span className="block text-xs text-red-600">{COPY.owes(usd(l.owesCents))}</span>}
                </span>
                <span className="hidden text-right tabular-nums sm:block">{usd(l.salaryCents)}</span>
                <span className={`hidden text-right tabular-nums sm:block ${l.advancesCents ? 'text-red-600' : 'text-muted-foreground'}`}>{l.advancesCents ? `−${usd(l.advancesCents)}` : '—'}</span>
                <span className="text-right font-semibold tabular-nums">{usd(l.toPayCents)}</span>
                <span className="col-span-2 flex justify-end gap-2 sm:col-span-1">
                  {l.paid ? (
                    <>
                      <span className="rounded-md bg-green-50 px-2 py-1 text-xs font-medium text-green-800 dark:bg-green-950 dark:text-green-100">{COPY.paid(l.paid.via, l.paid.at)}</span>
                      <Button variant="ghost" size="sm" onClick={() => undo(l)}>{COPY.undo}</Button>
                    </>
                  ) : (
                    <>
                      {l.hasQr && <Button variant="outline" size="sm" disabled={l.owesCents > 0} onClick={() => setPaying(l)}>{COPY.showQr}</Button>}
                      <Button variant="ghost" size="sm" disabled={l.owesCents > 0} onClick={() => cash(l)}>{COPY.paidCash}</Button>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {paying && <PayDialog line={paying} month={month} onClose={() => setPaying(null)} onDone={(m) => { setData(m); setPaying(null); }} />}
    </section>
  );
}
