'use client';

import { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';

/**
 * BackStreet Riverside — Office → Staff access (owner only). One card per staff member: switch on the
 * phone apps they may use (these are their till permissions), make a one-time setup code (lasts the
 * days chosen; one per person; a new one cancels the old), print the codes or copy each link, and
 * remove a lost phone. The phone joins with the code plus the person's own PIN (/join).
 */

type AppKey = 'purchasing' | 'payables' | 'events' | 'talentpay' | 'staffpay' | 'deposit' | 'phone' | 'register';
interface AppRow { key: AppKey; name: string; available: boolean; on: boolean; note: string | null }
interface Phone { label: string; joinedAt: string; lastUsedAt: string | null; apps: string[] }
interface Card { id: string; name: string; role: string; hasPin: boolean; apps: AppRow[]; code: { createdAt: string; expiresMs: number; createdBy: string } | null; lastJoinedAt: string | null; phones: Phone[]; device?: boolean }
interface Page { staff: Card[]; hidden: { id: string; name: string; role: string }[]; days: { min: number; max: number } }
interface Made { userId: string; name: string; apps: string[]; code: string; link: string; expiresMs: number; qr: string; device?: boolean }

const errText = (x: unknown) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || 'Could not save. Try again.');
const when = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Phnom_Penh' });
};
const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Phnom_Penh' });

function Switch({ on, disabled, label, onChange }: { on: boolean; disabled?: boolean; label: string; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onChange}
      className={`relative h-6 w-10 shrink-0 rounded-full transition-colors disabled:opacity-40 ${on ? 'bg-teal-700' : 'bg-neutral-300'}`}>
      <span className={`absolute top-[3px] h-[18px] w-[18px] rounded-full bg-white transition-all ${on ? 'left-[19px]' : 'left-[3px]'}`} />
    </button>
  );
}

export function StaffAccessView() {
  const [data, setData] = useState<Page | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [days, setDays] = useState(3);
  const [made, setMade] = useState<Made[] | null>(null);
  const [skipped, setSkipped] = useState<{ name: string; reason: string }[]>([]);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(() => {
    api.get<Page>('/office/staff-access').then(({ data: d }) => { setData(d); setErr(null); }).catch((x) => setErr(errText(x)));
  }, []);
  useEffect(() => { load(); }, [load]);

  const post = (path: string, body: unknown) => {
    setBusy(true);
    return api.post(`/office/staff-access${path}`, body)
      .then(({ data: d }) => { setErr(null); return d; })
      .catch((x) => { setErr(errText(x)); return null; })
      .finally(() => setBusy(false));
  };
  const flip = (c: Card, a: AppRow) => post('/app', { userId: c.id, app: a.key, on: !a.on }).then((d) => { if (d) setData(d); });
  const removePhones = (c: Card) => {
    if (!window.confirm(c.device ? 'Remove every Register iPad? Each one will need a new setup code.' : `Remove ${c.name}'s phone from every app? They will need a new setup code.`)) return;
    post('/remove-phones', { userId: c.id }).then((d) => { if (d) setData(d); });
  };
  const hide = (c: { id: string; name: string }, h: boolean) => {
    if (h && !window.confirm(`Hide ${c.name} from Staff access? Use this for a shared login that is not a person. Its setup code and phones are removed. It stays on the Staff page, so you can still change its PIN there.`)) return;
    post('/hide', { userId: c.id, hide: h }).then((d) => { if (d) setData(d); });
  };
  const cancel = (c: Card) => post('/cancel-code', { userId: c.id }).then((d) => { if (d) setData(d); });
  const makeFor = (ids: string[]) => post('/codes', { userIds: ids, days }).then((d) => {
    if (!d) return;
    setData(d.page);
    setMade(d.made);
    setSkipped(d.skipped);
    setPicked(new Set());
  });
  const copy = (m: Made) => {
    const text = m.device
      ? `BackStreet Riverside: add the Register iPad\n${m.link}\nOpen on the iPad. A manager types their PIN. Works once, until ${day(m.expiresMs)}.`
      : `BackStreet Riverside: set up your phone\n${m.link}\nType your own till PIN. Works once, until ${day(m.expiresMs)}.`;
    navigator.clipboard?.writeText(text).then(() => { setCopied(m.userId); setTimeout(() => setCopied(null), 2000); }).catch(() => setErr('Could not copy. Select the link and copy it.'));
  };

  if (!data) return <p className="text-sm text-neutral-600">{err ?? 'Loading…'}</p>;
  const canCode = (c: Card) => c.hasPin && c.apps.some((a) => a.available && a.on);

  return (
    <section className="space-y-4" aria-label="Staff access">
      <style>{`@media print { body * { visibility: hidden !important; } #setup-codes, #setup-codes * { visibility: visible !important; } #setup-codes { position: absolute; left: 0; top: 0; width: 100%; } .no-print { display: none !important; } }`}</style>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-neutral-600">Switch on the phone apps each person may use. Make a one-time setup code; they join when it suits them with their own PIN.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm font-semibold">Codes last
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-10 rounded-lg border border-neutral-300 bg-white px-2">
              {Array.from({ length: data.days.max - data.days.min + 1 }, (_, i) => data.days.min + i).map((n) => <option key={n} value={n}>{n} {n === 1 ? 'day' : 'days'}</option>)}
            </select>
          </label>
          <button type="button" disabled={busy || picked.size === 0} onClick={() => makeFor([...picked])}
            className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">Make codes for ticked ({picked.size})</button>
        </div>
      </div>
      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{err}</p>}

      {made && (
        <div className="rounded-2xl border-2 border-teal-700 bg-white p-4">
          <div className="no-print flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">{made.length === 0 ? 'No codes made.' : `${made.length} setup ${made.length === 1 ? 'code' : 'codes'} ready. They are shown once: print them or copy each link now.`}</p>
            <div className="flex gap-2">
              {made.length > 0 && <button type="button" onClick={() => window.print()} className="h-10 rounded-lg bg-teal-700 px-4 text-sm font-semibold text-white">Print codes</button>}
              <button type="button" onClick={() => { setMade(null); setSkipped([]); }} className="h-10 rounded-lg border border-neutral-300 px-4 text-sm font-semibold">Done</button>
            </div>
          </div>
          {skipped.length > 0 && <p className="no-print mt-2 text-sm text-amber-800">Not made: {skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.</p>}
          <div id="setup-codes" className="mt-3 grid gap-3 md:grid-cols-2">
            {made.map((m) => (
              <div key={m.userId} className="flex gap-4 rounded-xl border-2 border-dashed border-neutral-400 bg-white p-4 text-neutral-900" style={{ breakInside: 'avoid' }}>
                <div className="flex shrink-0 flex-col items-center gap-1">
                  <img src={m.qr} alt={`Setup QR code for ${m.name}`} className="h-36 w-36" />
                  <p className="text-xs font-bold">Code: {m.code}</p>
                </div>
                <div className="min-w-0 space-y-1 text-sm">
                  <p className="text-lg font-bold">{m.name}</p>
                  <p>Apps: <b>{m.apps.join(', ')}</b></p>
                  <p className="font-semibold text-amber-800">Use before {day(m.expiresMs)} · one time only</p>
                  {m.device ? (
                    <ol className="list-decimal pl-4">
                      <li>Scan the QR code with the iPad camera.</li>
                      <li>A manager or the owner types their PIN.</li>
                      <li>Add to home screen: Share → Add to Home Screen.</li>
                    </ol>
                  ) : (
                    <ol className="list-decimal pl-4">
                      <li>Scan the QR code with your phone camera.</li>
                      <li>Type your own till PIN.</li>
                      <li>Add to home screen. iPhone (Safari): Share → Add to Home Screen. Android (Chrome): ⋮ → Install app.</li>
                    </ol>
                  )}
                  <p className="text-xs text-neutral-600">Keep this card private. Throw it away after you join.</p>
                  <button type="button" onClick={() => copy(m)} className="no-print mt-1 h-9 rounded-lg border border-neutral-300 px-3 text-xs font-semibold">{copied === m.userId ? 'Copied ✓' : 'Copy link for Telegram'}</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {data.staff.map((c) => {
          const able = canCode(c);
          return (
            <article key={c.id} className="flex flex-col gap-2 rounded-2xl border border-neutral-200 bg-white p-4">
              <div className="flex items-center gap-3">
                <input type="checkbox" aria-label={`Choose ${c.name}`} disabled={!able} checked={picked.has(c.id)}
                  onChange={() => setPicked((s) => { const n = new Set(s); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} className="h-5 w-5" />
                <div className="min-w-0"><p className="truncate text-base font-bold">{c.name}</p><p className={`text-xs text-neutral-600 ${c.device ? '' : 'capitalize'}`}>{c.device ? 'Shop device · at the counter' : c.role}</p></div>
              </div>
              <div className="border-t border-neutral-100 pt-1">
                {c.apps.map((a) => (
                  <div key={a.key} className={`flex min-h-9 items-center justify-between gap-2 text-sm ${a.available ? (a.on ? 'font-semibold' : 'text-neutral-600') : 'text-neutral-400'}`}>
                    <span>{a.name}{(!a.available || c.device) && a.note && <span className="block text-[11px] font-normal leading-tight text-neutral-500">{a.note}</span>}</span>
                    <Switch on={a.on} disabled={!a.available || busy} label={`${a.name} for ${c.name}`} onChange={() => flip(c, a)} />
                  </div>
                ))}
              </div>
              <div className="mt-auto space-y-1 border-t border-neutral-100 pt-2 text-xs">
                {!c.hasPin && <p className="font-semibold text-neutral-700">Needs a till PIN first (Staff).</p>}
                {c.code && <p className="font-semibold text-amber-800">Code made · not used yet · until {day(c.code.expiresMs)}</p>}
                {c.phones.map((p) => (
                  <p key={`${p.label}${p.joinedAt}`} className="text-emerald-800"><b>{p.label}</b> · joined {when(p.joinedAt)}{p.lastUsedAt ? ` · last used ${when(p.lastUsedAt)}` : ''}</p>
                ))}
                {c.device && <p className="text-neutral-600">A manager types their PIN on the iPad once. Its bills and tickets print on the cashier computer.</p>}
                {c.hasPin && !c.code && c.phones.length === 0 && <p className="text-neutral-600">{able ? (c.device ? 'No iPad yet.' : 'No phone yet.') : 'Switch on an app to make a code.'}</p>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <button type="button" disabled={!able || busy} onClick={() => makeFor([c.id])} className="h-9 rounded-lg bg-teal-700 px-3 font-semibold text-white disabled:opacity-40">{c.code ? 'New code' : 'Make setup code'}</button>
                  {c.code && <button type="button" disabled={busy} onClick={() => cancel(c)} className="h-9 rounded-lg border border-neutral-300 px-3 font-semibold">Cancel code</button>}
                  {c.phones.length > 0 && <button type="button" disabled={busy} onClick={() => removePhones(c)} className="h-9 rounded-lg border border-red-200 px-3 font-semibold text-red-700">{c.device ? 'Remove device' : 'Remove phone'}</button>}
                </div>
                {!c.device && <button type="button" disabled={busy} onClick={() => hide(c, true)} className="pt-1 text-xs text-neutral-500 underline">Hide (shared login, not a person)</button>}
              </div>
            </article>
          );
        })}
      </div>
      {data.hidden.length > 0 && (
        <div className="rounded-2xl border border-neutral-200 bg-white p-4 text-sm">
          <p className="font-semibold">Hidden shared logins</p>
          <p className="text-xs text-neutral-600">No setup codes or phones. Change their PIN on the Staff page.</p>
          <ul className="mt-2 space-y-1">
            {data.hidden.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-2">
                <span>{h.name} <span className="text-xs capitalize text-neutral-500">· {h.role}</span></span>
                <button type="button" disabled={busy} onClick={() => hide(h, false)} className="h-8 rounded-lg border border-neutral-300 px-3 text-xs font-semibold">Show again</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-xs text-neutral-600">The Office is never on this list: owner only, with the owner PIN. A setup code works once, for that person only, and still needs their own PIN. Switching Purchasing or Payables on or off also changes what they can do on the main till, and takes effect on their phone straight away. Events, Staff pay and POS on phone come later.</p>
    </section>
  );
}
