'use client';

import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Office → Partners. Month by month: losses carried forward are covered
 * first, then partner loans are paid back (oldest first), then the reserve, then the split by
 * ownership. Nothing is paid until the owner approves a month. All partner money is a loan.
 */

interface Partner { id: number; name: string; sharePct: number; boughtInCents: number; boughtInNote: string | null; owedCents: number; lentCents: number; paidBackCents: number; payoutsCents: number }
interface MonthLine {
  month: string; status: 'not_ready' | 'costs_missing' | 'nothing' | 'ready' | 'paid';
  profitCents: number; lossCoveredCents: number; lossCarriedCents: number; loansBackCents: number; reserveCents: number; splitCents: number;
  shares: { partnerId: number; cents: number }[]; approvedAt?: string; approvedBy?: string | null;
}
interface Loan { id: number; partnerId: number; partner: string; amountCents: number; paidBackCents: number; lentOn: string; cameIn: string; cameInLabel: string; note: string | null; by: string | null; callId: number | null }
interface Call { id: number; amountCents: number; reason: string; askedOn: string; shares: { partnerId: number; partner: string; shareCents: number; paidInCents: number }[] }
interface Page {
  today: string; reservePct: number; partners: Partner[]; months: MonthLine[]; reserveTotalCents: number; lossCarriedCents: number;
  loans: Loan[]; calls: Call[]; cameIn: { code: string; label: string }[];
}

const usd = (c: number) => `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const box = 'rounded-2xl border border-neutral-200 bg-white';
const input = 'h-9 w-full rounded-lg border border-neutral-300 bg-white px-2 text-sm';

export function PartnersView() {
  const [data, setData] = useState<Page | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<null | 'money' | 'ask'>(null);
  const [money, setMoney] = useState({ partnerId: '', amount: '', cameIn: 'bank', note: '', date: '', callId: '' });
  const [ask, setAsk] = useState({ amount: '', reason: '' });
  const [reserve, setReserve] = useState('');

  const load = useCallback(() => {
    api.get('/office/partners').then(({ data: d }) => { setData(d); setErr(null); }).catch((x) => setErr(errText(x)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const post = (path: string, body: object = {}, after?: () => void) => {
    setBusy(true); setErr(null);
    api.post(path, body).then(({ data: d }) => { setData(d); after?.(); }).catch((x) => setErr(errText(x))).finally(() => setBusy(false));
  };
  const approve = (m: MonthLine) => {
    const costsChecked = m.status === 'costs_missing';
    if (costsChecked && !window.confirm(`No food and drink purchases are recorded for ${monthName(m.month)}, so the profit may be too high.\n\nApprove anyway? Only if you checked the costs.`)) return;
    if (!costsChecked && !window.confirm(`Approve ${monthName(m.month)}?\n\nLoans paid back: ${usd(m.loansBackCents)}\nPayouts: ${usd(m.splitCents)}\n\nPay the partners, then this records it as paid.`)) return;
    post(`/office/partners/months/${m.month}/approve`, { costsChecked });
  };
  const name = (id: number) => data?.partners.find((p) => p.id === id)?.name ?? '';

  if (!data) return <p className="text-neutral-500">{err ?? 'Loading partners…'}</p>;
  const openCalls = data.calls.filter((c) => c.shares.some((s) => s.paidInCents < s.shareCents));

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-neutral-600">Each month: losses first, then partner loans paid back (oldest first), then the reserve, then the split. Nothing is paid until you approve.</p>
        <span className="flex-1" />
        <button type="button" onClick={() => setForm(form === 'money' ? null : 'money')} className="h-9 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold">Add partner money</button>
        <button type="button" onClick={() => setForm(form === 'ask' ? null : 'ask')} className="h-9 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold">Ask partners for money</button>
      </div>
      {err && <p className="rounded-xl bg-red-100 p-3 text-sm font-semibold text-red-800">{err}</p>}

      {form === 'money' && (
        <form className={`${box} grid gap-2 p-3 sm:grid-cols-5`} onSubmit={(e) => {
          e.preventDefault();
          post('/office/partners/loans', { partnerId: Number(money.partnerId), amount: Number(money.amount), cameIn: money.cameIn, note: money.note, date: money.date || undefined, callId: money.callId ? Number(money.callId) : undefined },
            () => { setForm(null); setMoney({ partnerId: '', amount: '', cameIn: 'bank', note: '', date: '', callId: '' }); });
        }}>
          <label className="text-xs text-neutral-600">Whose money?
            <select required className={input} value={money.partnerId} onChange={(e) => setMoney({ ...money, partnerId: e.target.value })}>
              <option value="">Choose</option>{data.partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></label>
          <label className="text-xs text-neutral-600">How much ($)<input required inputMode="decimal" className={input} value={money.amount} onChange={(e) => setMoney({ ...money, amount: e.target.value.replace(/[^\d.]/g, '') })} /></label>
          <label className="text-xs text-neutral-600">How it came in
            <select className={input} value={money.callId ? 'call' : money.cameIn} onChange={(e) => setMoney({ ...money, cameIn: e.target.value, callId: '' })}>
              {data.cameIn.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
            </select>
            {openCalls.length > 0 && (
              <select className={`${input} mt-1`} value={money.callId} onChange={(e) => setMoney({ ...money, callId: e.target.value })} aria-label="For a request for money">
                <option value="">Not for a request</option>{openCalls.map((c) => <option key={c.id} value={c.id}>For: {c.reason}</option>)}
              </select>
            )}</label>
          <label className="text-xs text-neutral-600">What for<input required className={input} placeholder="EDC December" value={money.note} onChange={(e) => setMoney({ ...money, note: e.target.value })} /></label>
          <label className="text-xs text-neutral-600">Date<input type="date" max={data.today} className={input} value={money.date || data.today} onChange={(e) => setMoney({ ...money, date: e.target.value })} /></label>
          <p className="text-xs text-neutral-500 sm:col-span-4">Always a loan, paid back from profit before the split (oldest first).</p>
          <button type="submit" disabled={busy} className="h-9 rounded-lg bg-neutral-900 px-3 text-sm font-bold text-white disabled:opacity-40">Save</button>
        </form>
      )}
      {form === 'ask' && (
        <form className={`${box} grid gap-2 p-3 sm:grid-cols-[10rem_1fr_auto]`} onSubmit={(e) => { e.preventDefault(); post('/office/partners/calls', { amount: Number(ask.amount), reason: ask.reason }, () => { setForm(null); setAsk({ amount: '', reason: '' }); }); }}>
          <label className="text-xs text-neutral-600">How much is needed ($)<input required inputMode="decimal" className={input} value={ask.amount} onChange={(e) => setAsk({ ...ask, amount: e.target.value.replace(/[^\d.]/g, '') })} /></label>
          <label className="text-xs text-neutral-600">Why<input required className={input} placeholder="January loss: rent and salaries" value={ask.reason} onChange={(e) => setAsk({ ...ask, reason: e.target.value })} /></label>
          <button type="submit" disabled={busy} className="h-9 self-end rounded-lg bg-neutral-900 px-3 text-sm font-bold text-white disabled:opacity-40">Ask</button>
          <p className="text-xs text-neutral-500 sm:col-span-3">Shared by ownership. What each partner puts in is their loan; anyone who puts in less shows as &quot;not paid in yet&quot;.</p>
        </form>
      )}

      <div className="grid gap-2.5 sm:grid-cols-3">
        {data.partners.map((p) => (
          <div key={p.id} className={`${box} p-3`}>
            <p className="font-bold">{p.name} <span className="font-normal text-neutral-500">{p.sharePct}%</span></p>
            <p className="mt-1 text-xs text-neutral-600">The business owes {p.name}</p>
            <p className="text-2xl font-bold tabular-nums">{usd(p.owedCents)}</p>
            <p className="text-xs text-neutral-600">{p.lentCents ? `Lent ${usd(p.lentCents)} · paid back ${usd(p.paidBackCents)}` : 'No loans'}<br />Payouts so far {usd(p.payoutsCents)}{p.boughtInCents ? <><br />Bought in {usd(p.boughtInCents)} (not a loan)</> : null}</p>
          </div>
        ))}
      </div>

      {data.calls.length > 0 && (
        <div className={`${box} p-3`}>
          <p className="mb-1 font-bold">Asked for money</p>
          {data.calls.map((c) => (
            <div key={c.id} className="border-t border-neutral-100 py-2 text-sm first:border-0">
              <p><span className="font-semibold">{usd(c.amountCents)}</span> · {c.reason} <span className="text-neutral-500">· {c.askedOn}</span></p>
              <p className="text-neutral-700">{c.shares.map((s) => `${s.partner}: ${usd(s.paidInCents)} of ${usd(s.shareCents)}${s.paidInCents < s.shareCents ? ' (not paid in yet)' : s.paidInCents > s.shareCents ? ` (${usd(s.paidInCents - s.shareCents)} extra)` : ' ✓'}`).join(' · ')}</p>
            </div>
          ))}
        </div>
      )}

      <div className={`${box} overflow-x-auto`}>
        <div className="flex flex-wrap items-center gap-2 border-b border-neutral-200 px-3 py-2 text-sm">
          <span className="font-bold">Month by month</span>
          <span className="text-neutral-600">· reserve kept (approved months) {usd(data.reserveTotalCents)}{data.lossCarriedCents ? ` · loss still to cover ${usd(data.lossCarriedCents)}` : ''}</span>
          <span className="flex-1" />
          <form className="flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); post('/office/partners/reserve', { pct: Number(reserve || data.reservePct) }); }}>
            <label className="text-neutral-600" htmlFor="reserve-pct">Reserve</label>
            <input id="reserve-pct" className="h-8 w-14 rounded-lg border border-neutral-300 px-1 text-right" inputMode="decimal" value={reserve || String(data.reservePct)} onChange={(e) => setReserve(e.target.value.replace(/[^\d.]/g, ''))} />%
            <button type="submit" disabled={busy} className="h-8 rounded-lg border border-neutral-300 px-2 font-semibold">Save</button>
          </form>
        </div>
        <table className="w-full min-w-[760px] text-sm">
          <thead className="bg-neutral-50 text-left text-xs text-neutral-500"><tr>
            <th className="px-3 py-2">Month</th><th className="px-2 py-2 text-right">Profit</th><th className="px-2 py-2 text-right">Loss covered</th><th className="px-2 py-2 text-right">Loans back</th><th className="px-2 py-2 text-right">Reserve</th><th className="px-2 py-2 text-right">To split</th>
            <th className="px-2 py-2 text-right">{data.partners.map((p) => p.name).join(' · ')}</th><th className="px-3 py-2 text-right">Status</th>
          </tr></thead>
          <tbody>{data.months.map((m) => {
            const latestPaid = data.months.find((x) => x.status === 'paid')?.month === m.month;
            return (
              <tr key={m.month} className={`border-t border-neutral-100 ${m.status === 'ready' ? 'bg-amber-50' : m.status === 'costs_missing' ? 'text-neutral-400' : ''}`}>
                <td className="px-3 py-2 font-medium">{monthName(m.month)}</td>
                {m.status === 'not_ready' ? <td colSpan={6} className="px-2 py-2 text-neutral-500">Month not over yet</td> : (
                  <>
                    <td className={`px-2 py-2 text-right tabular-nums ${m.profitCents < 0 ? 'text-red-700' : ''}`}>{usd(m.profitCents)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{m.profitCents < 0 ? `carry ${usd(m.lossCarriedCents)}` : m.lossCoveredCents ? usd(m.lossCoveredCents) : '—'}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{m.loansBackCents ? usd(m.loansBackCents) : '—'}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{m.reserveCents ? usd(m.reserveCents) : '—'}</td>
                    <td className="px-2 py-2 text-right font-semibold tabular-nums">{usd(m.splitCents)}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-neutral-700">{m.shares.length ? m.shares.map((s) => usd(s.cents)).join(' · ') : '—'}</td>
                  </>
                )}
                <td className="px-3 py-2 text-right">
                  {m.status === 'paid' && <span className="text-green-700">Paid{m.approvedBy ? ` · ${m.approvedBy}` : ''}{latestPaid && <button type="button" disabled={busy} onClick={() => { if (window.confirm(`Undo ${monthName(m.month)}? Its payouts and loan paybacks are taken off again.`)) post(`/office/partners/months/${m.month}/undo`); }} className="ml-2 text-xs text-neutral-500 underline">Undo</button>}</span>}
                  {m.status === 'nothing' && <span className="text-neutral-500">Nothing to pay</span>}
                  {m.status === 'not_ready' && <span className="text-neutral-500">Not ready</span>}
                  {m.status === 'costs_missing' && <button type="button" disabled={busy} onClick={() => approve(m)} className="rounded-lg border border-amber-400 bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-900">Costs missing · check</button>}
                  {m.status === 'ready' && <button type="button" disabled={busy} onClick={() => approve(m)} className="rounded-lg bg-neutral-900 px-2 py-1 text-xs font-bold text-white">Approve and pay</button>}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>

      {data.loans.length > 0 && (
        <div className={`${box} overflow-x-auto`}>
          <p className="border-b border-neutral-200 px-3 py-2 text-sm font-bold">Partner loans</p>
          <table className="w-full min-w-[640px] text-sm"><tbody>
            {data.loans.map((l) => (
              <tr key={l.id} className="border-t border-neutral-100 first:border-0">
                <td className="px-3 py-1.5 text-neutral-600">{l.lentOn}</td>
                <td className="px-2 py-1.5 font-medium">{name(l.partnerId)}</td>
                <td className="px-2 py-1.5">{l.note}<span className="text-xs text-neutral-500"> · {l.cameInLabel}</span></td>
                <td className="px-2 py-1.5 text-right tabular-nums">{usd(l.amountCents)}</td>
                <td className="px-2 py-1.5 text-right text-xs text-neutral-600">{l.paidBackCents >= l.amountCents ? 'Paid back' : l.paidBackCents ? `${usd(l.paidBackCents)} paid back` : 'Not paid back yet'}</td>
                <td className="px-3 py-1.5 text-right">{l.paidBackCents === 0 && <button type="button" disabled={busy} onClick={() => { if (window.confirm('Remove this loan? Only if it was a mistake.')) post(`/office/partners/loans/${l.id}/remove`); }} className="text-xs text-neutral-500 underline">Remove</button>}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}
      <p className="text-xs text-neutral-500">Profit comes from Reports → Profit and loss. Not legal or tax advice: these rules should match your partner agreement.</p>
    </section>
  );
}
