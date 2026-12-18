'use client';

/**
 * Office → Computers: computers that use a staff login (the register login thida/open).
 * Every such computer is listed as soon as it is used (browser, address, who, last use), even before
 * approval is on. Turning approval on approves the ticked ones; anything else waits for the owner.
 */
import { useEffect, useState } from 'react';
import api from '@/lib/api';
import { errorText } from '@/components/purchasing/common';

interface Dev { id: number; label: string; device: string; lastIp: string | null; usual: boolean; lastUser: string | null; createdAt: string; lastUsedAt: string | null; state: 'approved' | 'pending' | 'refused' }
interface Data { approvalOn: boolean; envOff: boolean; devices: Dev[] }

const when = (utc: string | null) => (utc ? new Date(`${utc.replace(' ', 'T')}Z`).toLocaleString('en-GB', { timeZone: 'Asia/Phnom_Penh', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : 'not yet');

export function RegisterComputers() {
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [labels, setLabels] = useState<Record<number, string>>({});
  const [ticked, setTicked] = useState<Set<number>>(() => new Set());
  const load = () => api.get('/register-device/manage/list').then(({ data: d }) => setData(d)).catch((x) => setErr(errorText(x, 'Could not open the list')));
  useEffect(() => { void load(); const t = setInterval(() => { void load(); }, 15000); return () => clearInterval(t); }, []);
  const post = (path: string, body: Record<string, unknown> = {}) => {
    setBusy(true); setErr(null);
    api.post(path, body).then(({ data: d }) => setData(d)).catch((x) => setErr(errorText(x, 'Could not save'))).finally(() => setBusy(false));
  };
  const toggle = (id: number) => setTicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const nameBox = (d: Dev) => (
    <input value={labels[d.id] ?? d.label} onChange={(x) => setLabels((l) => ({ ...l, [d.id]: x.target.value }))} placeholder="Name (Counter PC, iPad…)" aria-label="Name for this computer" maxLength={40}
      className="h-9 w-48 rounded-md border border-neutral-300 bg-white px-2 text-sm" />
  );
  const info = (d: Dev) => (
    <span className="min-w-0 flex-1 text-sm">
      <span className="font-semibold">{d.label || d.device || 'Unknown device'}</span>
      <span className="block text-xs text-neutral-600">
        {[d.label ? d.device : null, d.lastUser ? `used by ${d.lastUser}` : null, `last used ${when(d.lastUsedAt)}`].filter(Boolean).join(' · ')}
        {d.lastIp && <> · {d.lastIp}{!d.usual && <span className="ms-1 rounded bg-red-100 px-1 font-semibold text-red-700">not the restaurant&apos;s internet</span>}</>}
      </span>
    </span>
  );
  const waiting = data?.devices.filter((d) => d.state === 'pending') ?? [];
  const approved = data?.devices.filter((d) => d.state === 'approved') ?? [];
  const refused = data?.devices.filter((d) => d.state === 'refused') ?? [];

  return (
    <section className="space-y-3 rounded-2xl border border-neutral-200 bg-white p-4">
      <div>
        <h2 className="font-bold">Computers that can use the register login</h2>
        <p className="mt-1 text-sm text-neutral-700">
          The register login (and any other staff email login) works on any computer that knows the password. With approval on, only the computers
          you approve here can use it, with the staff PINs on them. Staff phones, the Register iPad pairing and the kitchen screens are not affected.
        </p>
      </div>
      {err && <p className="rounded-xl bg-red-100 p-3 font-semibold text-red-800">{err}</p>}
      {data?.envOff && <p className="rounded-lg bg-amber-50 p-2 text-sm text-amber-900">Switched off on Railway (REGISTER_DEVICE_APPROVAL = off). Remove that variable first.</p>}

      {data && !data.approvalOn && (
        <div className="space-y-2">
          <p className="text-sm font-semibold text-neutral-800">Approval is off: the register login works on any computer.</p>
          {data.devices.length === 0
            ? <p className="text-sm text-neutral-600">No computer has used the register login since this update. Open the counter screen once, then come back.</p>
            : (
              <>
                <p className="text-sm text-neutral-700">Computers that used it lately. Tick the ones to keep (the counter computer, the iPad), give them a name, then turn approval on.</p>
                <ul className="divide-y divide-neutral-100 rounded-xl border border-neutral-200">
                  {data.devices.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                      <input type="checkbox" className="size-5" checked={ticked.has(d.id)} onChange={() => toggle(d.id)} aria-label={`Keep ${d.label || d.device}`} />
                      {info(d)}
                      {nameBox(d)}
                    </li>
                  ))}
                </ul>
              </>
            )}
          <button type="button" disabled={busy || data.envOff || ticked.size === 0}
            onClick={() => post('/register-device/manage/turn-on', { ids: [...ticked], labels: Object.fromEntries([...ticked].map((id) => [String(id), labels[id] ?? ''])) })}
            className="h-10 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">
            Turn on approval{ticked.size ? ` · keep ${ticked.size}` : ''}
          </button>
          <p className="text-xs text-neutral-600">Do it after closing. A computer you did not tick will show &quot;waiting for approval&quot; until you approve it here.</p>
        </div>
      )}

      {data?.approvalOn && (
        <>
          <p className="text-sm font-semibold text-emerald-700">Approval is on. New computers wait for you.</p>
          {waiting.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-amber-300 bg-amber-50">
              <h3 className="px-3 py-2 font-bold text-amber-900">Waiting for approval</h3>
              <ul className="divide-y divide-amber-200">
                {waiting.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                    {info(d)}
                    {nameBox(d)}
                    <button type="button" disabled={busy} onClick={() => post(`/register-device/manage/${d.id}/refuse`)} className="h-9 rounded-md border border-neutral-300 bg-white px-3 text-sm font-semibold disabled:opacity-40">Refuse</button>
                    <button type="button" disabled={busy} onClick={() => post(`/register-device/manage/${d.id}/approve`, { label: labels[d.id] ?? '' })} className="h-9 rounded-md bg-neutral-900 px-3 text-sm font-semibold text-white disabled:opacity-40">Approve</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="overflow-hidden rounded-xl border border-neutral-200">
            <h3 className="border-b border-neutral-100 px-3 py-2 font-bold">Approved</h3>
            <ul className="divide-y divide-neutral-100">
              {approved.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                  {info(d)}
                  <button type="button" disabled={busy} onClick={() => post(`/register-device/manage/${d.id}/refuse`)} className="text-sm font-semibold text-neutral-600 underline disabled:opacity-40">Block</button>
                </li>
              ))}
            </ul>
          </div>
          {refused.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-neutral-200 bg-neutral-50">
              <h3 className="border-b border-neutral-100 px-3 py-2 text-sm font-bold text-neutral-700">Refused or blocked</h3>
              <ul className="divide-y divide-neutral-100">
                {refused.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 opacity-80">
                    {info(d)}
                    <button type="button" disabled={busy} onClick={() => post(`/register-device/manage/${d.id}/approve`, { label: labels[d.id] ?? '' })} className="text-sm font-semibold underline disabled:opacity-40">Approve after all</button>
                    <button type="button" disabled={busy} onClick={() => post(`/register-device/manage/${d.id}/remove`)} className="text-sm font-semibold text-neutral-600 underline disabled:opacity-40">Remove from the list</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-neutral-600">Lost the counter computer? Approve the new one here from your laptop. Emergency: in Railway add REGISTER_DEVICE_APPROVAL = off.</p>
            <button type="button" disabled={busy} onClick={() => post('/register-device/manage/turn-off')} className="text-sm font-semibold text-neutral-600 underline disabled:opacity-40">Turn approval off</button>
          </div>
        </>
      )}
    </section>
  );
}
