'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';

/**
 * BackStreet: when the owner signs in with email and password on a computer that is not approved
 * yet, the server answers "device_pending". This screen asks for approval and waits; it checks
 * every few seconds and opens the app once the owner approves the computer from Office.
 */
export function OwnerDeviceGate() {
  const [state, setState] = useState<null | 'pending' | 'refused'>(null);
  const [code, setCode] = useState('');
  const [codeErr, setCodeErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  useEffect(() => {
    const onDevice = (e: Event) => {
      const code = (e as CustomEvent<string>).detail;
      if (code === 'device_refused') { setState('refused'); return; }
      setState((s) => s ?? 'pending');
    };
    window.addEventListener('flo:owner-device', onDevice);
    return () => window.removeEventListener('flo:owner-device', onDevice);
  }, []);

  useEffect(() => {
    if (state !== 'pending') return;
    let live = true;
    api.post('/owner-device/hello')
      .then(({ data }) => { try { localStorage.setItem('owner_device', data.token); } catch { /* ignore */ } })
      .catch(() => undefined);
    const t = setInterval(() => {
      api.get('/owner-device/status').then(({ data }) => {
        if (!live) return;
        if (data.state === 'approved' || data.approvalOn === false) window.location.reload();
        if (data.state === 'refused') setState('refused');
      }).catch(() => undefined);
    }, 8000);
    return () => { live = false; clearInterval(t); };
  }, [state]);

  if (!state) return null;
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-neutral-50 p-6 text-neutral-900" role="dialog" aria-modal="true" aria-labelledby="owner-device-title">
      <div className="max-w-md text-center">
        <h1 id="owner-device-title" className="text-xl font-bold">
          {state === 'refused' ? 'This computer was refused' : 'This computer is waiting for approval'}
        </h1>
        <p className="mt-2 text-neutral-700">
          {state === 'refused'
            ? 'The owner refused this computer for the owner login. Ask the owner if this is a mistake.'
            : 'For safety, a new computer can\'t use the owner login until it is approved. On an approved computer, open Office → Computers and tap Approve. This page opens by itself once it is approved.'}
        </p>
        {state === 'pending' && (
          <form className="mx-auto mt-5 max-w-xs space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!code.trim()) { setCodeErr('Type a code first.'); return; }
              setBusy(true);
              setCodeErr(null);
              api.post('/owner-device/recover', { code })
                .then(() => window.location.reload())
                .catch((x) => setCodeErr(String(x?.response?.data?.error || 'That code does not work.')))
                .finally(() => setBusy(false));
            }}>
            <label htmlFor="owner-recovery" className="block text-sm font-semibold text-neutral-700">Have a recovery code?</label>
            <div className="flex gap-2">
              <input id="owner-recovery" value={code} onChange={(e) => { setCode(e.target.value); setCodeErr(null); }} placeholder="7KQ4-M2XD" autoComplete="off" maxLength={12}
                className="h-11 min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-3 text-center font-mono text-lg uppercase tracking-wider" />
              <button type="submit" disabled={busy} className="h-11 rounded-lg bg-neutral-900 px-4 text-sm font-semibold text-white disabled:opacity-40">Use code</button>
            </div>
            {codeErr && <p className="text-sm text-red-700">{codeErr}</p>}
          </form>
        )}
        <button type="button" onClick={() => { useAuthStore.getState().logout(); setState(null); router.push('/auth/login'); }}
          className="mt-5 h-11 rounded-lg border border-neutral-300 bg-white px-5 text-sm font-semibold">Log out</button>
      </div>
    </div>
  );
}
