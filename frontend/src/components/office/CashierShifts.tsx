'use client';

/**
 * BackStreet Riverside — Office → Cashiers: one person's shifts, and one shift opened up.
 * Click a person on the Cashiers page → their shifts (problems marked). Click a shift → how the
 * drawer adds up, payments by method, and each thing worth a look with who did it and why.
 */
import { Fragment, useState } from 'react';
import api from '@/lib/api';

interface Count { count: number; usd: number }
export interface CashierShift {
  sessionId: number; date: string; opened: string | null; closed: string | null; hours: number | null;
  bills: number; salesUsd: number; drawerUsd: number | null; qrNotReceived: number; qrNotReceivedUsd: number;
  removed: Count; free: Count; discounts: Count; refunds: Count; others: string[]; paidOutBy?: string[]; flags: string[];
}
interface ShiftEvent { time: string; kind: string; what: string; amount: number; reason: string | null; note: string | null; by: string | null; approvedBy: string | null; table: string | null }
interface ShiftDetail {
  sessionId: number; date: string; cashier: string; opened: string | null; closed: string | null; hours: number | null;
  drawer: { float: number; cashSales: Count; movements: { time: string; kind: string; reason: string | null; by: string | null; usd: number }[]; shouldBe: number | null; counted: number | null; difference: number | null; explanation: string | null };
  payments: { method: string; count: number; usd: number }[];
  others: string[]; paidOutBy?: string[]; events: ShiftEvent[]; flags: string[];
}

const usd = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(n).toFixed(2)}`;
const signed = (n: number) => (n > 0 ? `+${usd(n)}` : usd(n));
const FLAG: Record<string, { label: string; tone: string }> = {
  short: { label: 'Short', tone: 'bg-red-100 text-red-800' },
  over: { label: 'Over', tone: 'bg-amber-100 text-amber-800' },
  long: { label: 'Over 12 hours', tone: 'bg-amber-100 text-amber-800' },
  others: { label: 'Shared drawer', tone: 'bg-sky-100 text-sky-800' },
  qr: { label: 'QR missing', tone: 'bg-red-100 text-red-800' },
};
const KIND: Record<string, string> = { removed: 'Removed', free: 'Free', discount: 'Discount', refund: 'Refund', qr_no_money: 'QR missing', payment_changed: 'Payment changed' };
const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const hourOf = (t: string | null) => (t ? t.slice(-5) : '—');
const cnt = (c: Count) => (c.count ? `${c.count} · ${usd(c.usd)}` : '—');

function Flags({ flags }: { flags: string[] }) {
  if (!flags.length) return <span className="rounded-md bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800">OK</span>;
  return <span className="flex flex-wrap justify-end gap-1">{flags.map((f) => <span key={f} className={`rounded-md px-2 py-0.5 text-xs ${FLAG[f]?.tone ?? 'bg-neutral-100'}`}>{FLAG[f]?.label ?? f}</span>)}</span>;
}

export function PersonShifts({ shifts }: { shifts: CashierShift[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [detail, setDetail] = useState<ShiftDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const toggle = (s: CashierShift) => {
    if (open === s.sessionId) { setOpen(null); return; }
    setOpen(s.sessionId); setDetail(null); setErr(null);
    api.get(`/office/cashiers/shift/${s.sessionId}`, { params: { date: s.date } })
      .then(({ data }) => setDetail(data))
      .catch(() => setErr('Could not open this shift. Try again.'));
  };
  if (!shifts.length) return <p className="px-3 py-3 text-sm text-neutral-500">No shifts opened by this person this month.</p>;
  return (
    <div className="overflow-x-auto px-2 py-2">
      <table className="w-full text-xs">
        <thead className="text-left text-neutral-500">
          <tr>
            <th className="px-2 py-1.5">Shift</th><th className="px-2 py-1.5">Hours</th><th className="px-2 py-1.5 text-right">Bills</th><th className="px-2 py-1.5 text-right">Sales</th>
            <th className="px-2 py-1.5 text-right">Drawer</th><th className="px-2 py-1.5 text-right">Removed</th><th className="px-2 py-1.5 text-right">Free</th><th className="px-2 py-1.5 text-right">Discounts</th>
            <th className="px-2 py-1.5 text-right">Refunds</th><th className="whitespace-nowrap px-2 py-1.5 text-right">QR missing</th><th className="px-2 py-1.5 text-right" />
          </tr>
        </thead>
        <tbody>
          {shifts.map((s) => {
            const bad = s.flags.includes('short') || s.flags.includes('qr');
            return (
              <Fragment key={s.sessionId}>
                <tr onClick={() => toggle(s)} className={`cursor-pointer border-t border-neutral-100 hover:bg-white ${bad ? 'bg-red-50' : ''}`}>
                  <td className="whitespace-nowrap px-2 py-1.5 font-semibold">{open === s.sessionId ? '▾' : '▸'} {weekday(s.date)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">{hourOf(s.opened)}–{hourOf(s.closed)}{s.hours != null && <span className="text-neutral-500"> ({s.hours} h)</span>}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{s.bills}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{usd(s.salesUsd)}</td>
                  <td className={`whitespace-nowrap px-2 py-1.5 text-right tabular-nums ${s.drawerUsd != null && s.drawerUsd <= -0.5 ? 'font-semibold text-red-700' : ''}`}>{s.drawerUsd == null ? 'not counted' : signed(s.drawerUsd)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{cnt(s.removed)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{cnt(s.free)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{cnt(s.discounts)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right tabular-nums">{cnt(s.refunds)}</td>
                  <td className={`whitespace-nowrap px-2 py-1.5 text-right tabular-nums ${s.qrNotReceived ? 'text-red-700' : ''}`}>{s.qrNotReceived ? `${s.qrNotReceived} · ${usd(s.qrNotReceivedUsd)}` : '—'}</td>
                  <td className="px-2 py-1.5 text-right"><Flags flags={s.flags} /></td>
                </tr>
                {open === s.sessionId && (
                  <tr><td colSpan={11} className="bg-white p-3">
                    {err && <p className="rounded-lg bg-red-100 p-2 text-red-800">{err}</p>}
                    {!err && !detail && <p className="text-neutral-500">Opening the shift…</p>}
                    {detail && <ShiftPanel d={detail} />}
                  </td></tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ShiftPanel({ d }: { d: ShiftDetail }) {
  const dr = d.drawer;
  return (
    <div className="space-y-3 text-sm">
      <p className="font-semibold">{weekday(d.date)} · opened by {d.cashier} {hourOf(d.opened)} · closed {d.closed ?? 'still open'}{d.hours != null ? ` · ${d.hours} hours` : ''}</p>
      {d.flags.includes('long') && <p className="rounded-lg bg-amber-50 p-2 text-amber-900">This shift was open over 12 hours. Close the shift at every handover, so each person counts their own drawer.</p>}
      {(d.paidOutBy ?? []).length > 0 && <p className="rounded-lg bg-sky-50 p-2 text-sky-900">Someone else paid cash out of this drawer: {(d.paidOutBy ?? []).join(', ')}. A short drawer can&apos;t be put on one person.</p>}
      {d.others.length > 0 && <p className="text-xs text-neutral-500">Also took payments on this shift: {d.others.join(', ')}.</p>}
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <p className="mb-1 text-xs text-neutral-500">Cash drawer</p>
          <table className="w-full">
            <tbody>
              <tr className="border-t border-neutral-100"><td className="py-1">Float at start</td><td className="py-1 text-right tabular-nums">{usd(dr.float)}</td></tr>
              <tr className="border-t border-neutral-100"><td className="py-1">Cash sales ({dr.cashSales.count} bills)</td><td className="py-1 text-right tabular-nums">+{usd(dr.cashSales.usd)}</td></tr>
              {dr.movements.map((m, i) => (
                <tr key={i} className="border-t border-neutral-100"><td className="py-1">{m.kind}{m.reason ? ` · ${m.reason}` : ''}<span className="text-neutral-500"> · {m.by ?? '—'} {m.time}</span></td><td className="py-1 text-right tabular-nums">{signed(m.usd)}</td></tr>
              ))}
              <tr className="border-t border-neutral-200 font-semibold"><td className="py-1">Should be in the drawer</td><td className="py-1 text-right tabular-nums">{dr.shouldBe == null ? '—' : usd(dr.shouldBe)}</td></tr>
              <tr className="border-t border-neutral-100"><td className="py-1">Counted</td><td className="py-1 text-right tabular-nums">{dr.counted == null ? 'not counted' : usd(dr.counted)}</td></tr>
              {dr.difference != null && (
                <tr className={`border-t border-neutral-100 font-semibold ${dr.difference <= -0.5 ? 'text-red-700' : ''}`}><td className="py-1">{dr.difference < 0 ? 'Short' : dr.difference > 0 ? 'Over' : 'Difference'}</td><td className="py-1 text-right tabular-nums">{signed(dr.difference)}</td></tr>
              )}
            </tbody>
          </table>
          {dr.explanation && <p className="mt-1 text-xs text-neutral-600">Explained: {dr.explanation}</p>}
          <p className="mt-2 text-xs text-neutral-500">Paid: {d.payments.map((p) => `${p.method} ${p.count} bills ${usd(p.usd)}`).join(' · ') || 'nothing'}</p>
        </div>
        <div>
          <p className="mb-1 text-xs text-neutral-500">Things to look at ({d.events.length})</p>
          {d.events.length === 0 && <p className="text-neutral-500">Nothing removed, free, discounted or refunded on this shift.</p>}
          <table className="w-full">
            <tbody>
              {d.events.map((e, i) => (
                <tr key={i} className="border-t border-neutral-100 align-top">
                  <td className="py-1 pr-2 tabular-nums text-neutral-500">{e.time}</td>
                  <td className="py-1">
                    <span className="font-medium">{KIND[e.kind] ?? e.kind}</span> · {e.what}{e.table ? <span className="text-neutral-500"> · {e.table}</span> : ''}
                    <span className="block text-xs text-neutral-500">{[e.reason, e.note && `"${e.note}"`, e.by && `by ${e.by}`, e.approvedBy && `OK by ${e.approvedBy}`].filter(Boolean).join(' · ')}</span>
                  </td>
                  <td className="py-1 text-right tabular-nums">{usd(e.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
