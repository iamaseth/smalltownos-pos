'use client';

/**
 * Office → Staff access → Sign-ins (owner only). Who signed in, when, from which device and address.
 * Email-and-password sign-ins and phone-app PINs (right and wrong), wrong register PINs, and any register
 * unlock from an address that is not the restaurant's usual internet (a VPN, another network).
 * Passwords and PINs are never saved.
 */
import { useEffect, useMemo, useState } from 'react';
import api from '@/lib/api';
import { errorText } from '@/components/purchasing/common';

interface Row { at: string; kind: string; what: string; who: string | null; email_tried: string | null; ok: boolean; result: string; address: string | null; usual: boolean; device: string }
interface Data { days: number; rows: Row[]; totals: { signIns: number; failed: number; unusual: number } }
type Filter = 'all' | 'failed' | 'unusual';

const whenText = (at: string) => {
  const d = new Date(`${at.replace(' ', 'T')}${at.includes('Z') ? '' : 'Z'}`);
  return d.toLocaleString('en-GB', { timeZone: 'Asia/Phnom_Penh', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
};

export function SignInsView() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  useEffect(() => {
    let live = true;
    api.get('/office/signins', { params: { days } })
      .then(({ data: d }) => { if (live) { setData(d); setErr(null); } })
      .catch((e) => { if (live) setErr(errorText(e, 'Could not open the sign-ins')); });
    return () => { live = false; };
  }, [days]);
  const rows = useMemo(() => (data?.rows ?? []).filter((r) => (filter === 'failed' ? !r.ok : filter === 'unusual' ? !r.usual : true)), [data, filter]);
  const chip = (on: boolean) => `h-8 rounded-lg px-3 text-sm font-semibold ${on ? 'bg-neutral-900 text-white' : 'border border-neutral-200 bg-white text-neutral-700'}`;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {([7, 30, 90] as const).map((d) => <button key={d} type="button" className={chip(days === d)} onClick={() => setDays(d)}>Last {d} days</button>)}
        <span className="mx-1 h-6 w-px bg-neutral-200" />
        <button type="button" className={chip(filter === 'all')} onClick={() => setFilter('all')}>All</button>
        <button type="button" className={chip(filter === 'failed')} onClick={() => setFilter('failed')}>Refused {data ? `· ${data.totals.failed}` : ''}</button>
        <button type="button" className={chip(filter === 'unusual')} onClick={() => setFilter('unusual')}>Not the restaurant&apos;s internet {data ? `· ${data.totals.unusual}` : ''}</button>
      </div>
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      {data && (
        <p className="text-sm text-neutral-700">
          {data.totals.signIns} email sign-ins · <span className={data.totals.failed ? 'font-semibold text-amber-800' : ''}>{data.totals.failed} refused</span> ·{' '}
          <span className={data.totals.unusual ? 'font-semibold text-red-700' : ''}>{data.totals.unusual} from another internet (VPN, another network)</span>
        </p>
      )}
      {data && (rows.length === 0 ? <p className="rounded-xl border border-neutral-200 bg-white p-4 text-sm text-neutral-600">Nothing here.</p> : (
        <div className="overflow-x-auto rounded-xl border border-neutral-200 bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-neutral-50 text-left text-xs text-neutral-600">
              <tr><th className="px-3 py-2">When</th><th className="px-3 py-2">How</th><th className="px-3 py-2">Who</th><th className="px-3 py-2">Result</th><th className="px-3 py-2">Device</th><th className="px-3 py-2">Address</th></tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {rows.slice(0, 500).map((r, i) => (
                <tr key={`${r.at}-${i}`} className={!r.usual ? 'bg-red-50/60' : !r.ok ? 'bg-amber-50/50' : ''}>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums">{whenText(r.at)}</td>
                  <td className="px-3 py-2">{r.what}</td>
                  <td className="px-3 py-2">{r.who ?? (r.email_tried ? <span className="text-neutral-600">tried {r.email_tried}</span> : '—')}</td>
                  <td className={`px-3 py-2 font-semibold ${r.ok ? 'text-emerald-700' : 'text-amber-800'}`}>{r.result}</td>
                  <td className="px-3 py-2 text-neutral-700">{r.device || '—'}</td>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                    {r.address ?? '—'}{!r.usual && <span className="ms-2 rounded bg-red-100 px-1.5 py-0.5 text-xs font-semibold text-red-700">not usual</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      <p className="text-xs text-neutral-500">
        Saved from now on: every sign-in with an email and password (right or wrong) and every phone-app PIN. The register&apos;s own record adds wrong PINs and
        anything from an address that is not the restaurant&apos;s usual internet. Passwords and PINs are never saved. To stop a new computer using the owner
        login until you approve it, see Office → Computers.
      </p>
    </section>
  );
}
