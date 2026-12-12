'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Delete, Lock } from 'lucide-react';
import api, { setRegisterSessionToken } from '@/lib/api';

/**
 * BackStreet Riverside: the Office, salaries and who we pay need the owner PIN, so a locked till
 * (signed in with the owner login) can't open them. The server answers "office_pin"; this asks for
 * the PIN and keeps the PIN session for this tab only (it ends after a few idle minutes).
 */
export function OfficePinGate() {
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();

  useEffect(() => {
    // Behind the till's own PIN lock: no second PIN pad. After the staff PIN, reload so the page
    // asks again with that PIN session (an owner PIN opens it; staff see their normal limits).
    let waiting = false;
    const tillLocked = () => !!document.querySelector('[role="dialog"][aria-label="Register locked"]');
    const onPin = () => {
      if (tillLocked()) { waiting = true; return; }
      setOpen(true); setPin(''); setErr(null);
    };
    const onUnlocked = () => { if (waiting) window.location.reload(); };
    window.addEventListener('flo:office-pin', onPin);
    window.addEventListener('flo:register-unlocked', onUnlocked);
    return () => { window.removeEventListener('flo:office-pin', onPin); window.removeEventListener('flo:register-unlocked', onUnlocked); };
  }, []);

  const check = async (value: string) => {
    setBusy(true);
    setErr(null);
    try {
      const { data } = await api.post('/register-access/unlock', { pin: value });
      const perms: string[] = data.operator?.permissions || [];
      if (!perms.includes('office.manage')) {
        // Someone else's PIN: end that PIN session at once, never keep it here.
        await api.post('/register-access/lock', {}, { headers: { Authorization: `Bearer ${data.access_token}` } }).catch(() => undefined);
        setErr('That PIN can’t open the Office. Owner PIN only.');
        setPin('');
        return;
      }
      setRegisterSessionToken(data.access_token, data.operator);
      window.location.reload();
    } catch (x) {
      const status = (x as { response?: { status?: number } })?.response?.status;
      setErr(status === 429 ? 'Too many tries. Wait a minute.' : 'Wrong PIN.');
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  const press = (d: string) => {
    if (busy) return;
    setErr(null);
    const next = (pin + d).slice(0, 4);
    setPin(next);
    if (next.length === 4) void check(next);
  };

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-neutral-50 p-6 text-neutral-900" role="dialog" aria-modal="true" aria-labelledby="office-pin-title">
      <div className="w-full max-w-xs text-center">
        <Lock className="mx-auto size-7" aria-hidden="true" />
        <h1 id="office-pin-title" className="mt-2 text-xl font-bold">Owner PIN</h1>
        <p className="mt-1 text-sm text-neutral-600">The Office, salaries and who we pay need the owner PIN.</p>
        <div className="my-4 flex justify-center gap-3" aria-label={`${pin.length} of 4 digits entered`}>
          {[0, 1, 2, 3].map((i) => <span key={i} className={`size-4 rounded-full border-2 border-neutral-900 ${i < pin.length ? 'bg-neutral-900' : ''}`} />)}
        </div>
        <p className="min-h-5 text-sm font-semibold text-red-700" role="alert">{err}</p>
        <div className="mt-2 grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
            <button key={d} type="button" onClick={() => press(d)} disabled={busy} className="h-14 rounded-xl border border-neutral-300 bg-white text-xl font-semibold active:bg-neutral-100">{d}</button>
          ))}
          <span />
          <button type="button" onClick={() => press('0')} disabled={busy} className="h-14 rounded-xl border border-neutral-300 bg-white text-xl font-semibold active:bg-neutral-100">0</button>
          <button type="button" onClick={() => setPin((p) => p.slice(0, -1))} disabled={busy} aria-label="Delete" className="flex h-14 items-center justify-center rounded-xl border border-neutral-300 bg-white active:bg-neutral-100"><Delete size={22} /></button>
        </div>
        <button type="button" onClick={() => { setOpen(false); router.push('/pos'); }} className="mt-4 h-11 w-full rounded-xl border border-neutral-300 bg-white text-sm font-semibold">Back to the POS</button>
      </div>
    </div>
  );
}
