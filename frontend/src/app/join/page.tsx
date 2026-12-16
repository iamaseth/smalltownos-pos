'use client';

/**
 * BackStreet Riverside: join a phone with a one-time setup code from the owner (Office → Staff access).
 * The link holds the code after # (never sent to the server's logs). The person types THEIR OWN PIN;
 * the phone then joins the phone apps for them and opens the BackStreet Riverside folder (/home).
 */
import { useEffect, useState } from 'react';
import { PAYABLES_GATE, PURCHASING_GATE } from '@/components/purchasing/PhoneGate';
import { setRegisterSessionToken } from '@/lib/api';

const KEYS = { purchasing: 'backstreet.buyPhone', payables: 'backstreet.payPhone', deposit: 'backstreet.depositPhone', phone: 'flo.phoneCard', register: 'bs_register_device_token' } as const;
const GATES = { purchasing: { gate: PURCHASING_GATE, path: '/purchasing' }, payables: { gate: PAYABLES_GATE, path: '/payables-app' } } as const;

async function call<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/staff-join${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data.error || 'Something went wrong. Try again.'));
  return data as T;
}

const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

export default function JoinPage() {
  const [code, setCode] = useState('');
  const [who, setWho] = useState<{ name: string; apps: string[]; expiresMs: number; device?: boolean } | null>(null);
  const [pin, setPin] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const look = (c: string) => {
    setBusy(true);
    call<{ name: string; apps: string[]; expiresMs: number; device?: boolean }>('/peek', { code: c })
      .then((w) => { setWho(w); setMsg(null); })
      .catch((e: Error) => { setWho(null); setMsg(e.message); })
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    const m = /join=([A-Za-z0-9-]+)/.exec(window.location.hash || '');
    if (m) {
      const c = m[1];
      // Take the code out of the address bar, so it is not left in the history.
      history.replaceState(null, '', window.location.pathname);
      queueMicrotask(() => { setCode(c); look(c); });
    }
  }, []);

  const press = (k: string) => {
    if (busy || !who) return;
    if (k === 'del') { setPin((p) => p.slice(0, -1)); return; }
    const next = (pin + k).slice(0, 6);
    setPin(next);
    if (next.length >= 4) setMsg(null);
  };

  const join = () => {
    if (pin.length < 4) { setMsg(who?.device ? 'A manager types their PIN.' : 'Type your PIN.'); return; }
    setBusy(true);
    call<{ name: string; tokens: Partial<Record<keyof typeof KEYS, string>>; apps: string[] }>('/redeem', { code, pin })
      .then(async (r) => {
        try {
          for (const [app, key] of Object.entries(KEYS)) {
            const t = r.tokens[app as keyof typeof KEYS];
            if (t) window.localStorage.setItem(key, t);
          }
          // The Deposit app greets the person by name before the PIN.
          if (r.tokens.deposit) window.localStorage.setItem('backstreet.depositName', r.name);
        } catch { /* storage off: the apps will ask for a code */ }
        setDone(true);
        // The Register iPad: open it straight away (no PIN on the iPad after this).
        if (r.tokens.register) { window.location.replace('/mini.html'); return; }
        // Only one app: open it already unlocked with the PIN just typed, so they don't type it twice.
        const only = r.apps.length === 1 ? GATES[r.apps[0] as keyof typeof GATES] : undefined;
        const tok = only ? r.tokens[r.apps[0] as keyof typeof KEYS] : undefined;
        if (only && tok) {
          try {
            const res = await fetch(`${only.gate.api}/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Device ${tok}` }, body: JSON.stringify({ pin }) });
            if (res.ok) {
              const d = await res.json() as { access_token: string };
              setRegisterSessionToken(d.access_token, null);
              sessionStorage.setItem(only.gate.sessionFlag, '1');
            }
          } catch { /* the app will ask for the PIN */ }
          window.location.replace(only.path);
          return;
        }
        setTimeout(() => window.location.replace('/home'), 1200);
      })
      .catch((e: Error) => { setPin(''); setMsg(e.message); })
      .finally(() => setBusy(false));
  };

  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-md flex-col gap-5 px-5 pb-8 pt-10">
      <p className="font-bold text-[#0c4a5e]">BackStreet Riverside</p>
      {done ? (
        <section className="rounded-2xl bg-white p-6">
          <h1 className="text-2xl font-bold">{who?.device ? 'iPad approved ✓' : <>You&apos;re in ✓</>}</h1>
          <p className="mt-2 text-neutral-700">{who?.device ? 'Opening the Register iPad…' : 'Opening your apps…'}</p>
        </section>
      ) : !who ? (
        <section className="space-y-3">
          <h1 className="text-2xl font-bold">Set up this phone</h1>
          <p className="text-neutral-700">Type the code from your card.</p>
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD-2345" autoCapitalize="characters" autoComplete="off" inputMode="text"
            aria-label="Setup code" className="h-14 w-full rounded-xl border border-neutral-300 bg-white px-4 text-center text-2xl font-bold tracking-widest" />
          <button type="button" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length < 8} onClick={() => look(code)}
            className="h-12 w-full rounded-xl bg-[#0c4a5e] font-semibold text-white disabled:opacity-40">Next</button>
          {msg && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{msg}</p>}
        </section>
      ) : (
        <section className="space-y-4">
          <div>
            {who.device ? (<>
              <h1 className="text-3xl font-bold">Add this Register iPad</h1>
              <p className="mt-1 text-neutral-700">A manager or the owner types their PIN to approve this iPad. After that it stays connected; nobody types a PIN on it.</p>
            </>) : (<>
              <h1 className="text-3xl font-bold">Hi {who.name}</h1>
              <p className="mt-1 text-neutral-700">Type your till PIN to set up this phone for {who.apps.join(' and ')}. You only do this once.</p>
            </>)}
          </div>
          <div className="flex justify-center gap-3 py-1" aria-label={`${pin.length} digits typed`}>
            {[0, 1, 2, 3].map((i) => <span key={i} className={`h-4 w-4 rounded-full ${i < pin.length ? 'bg-neutral-900' : 'border-2 border-neutral-400'}`} />)}
            {pin.length > 4 && [4, 5].slice(0, pin.length - 4).map((i) => <span key={i} className="h-4 w-4 rounded-full bg-neutral-900" />)}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((k) => (
              <button key={k} type="button" onClick={() => press(k)} className="h-16 rounded-2xl border border-neutral-200 bg-white text-2xl font-bold">{k}</button>
            ))}
            <button type="button" onClick={() => press('del')} aria-label="Delete" className="h-16 rounded-2xl border border-neutral-200 bg-white text-xl">⌫</button>
            <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-neutral-200 bg-white text-2xl font-bold">0</button>
            <button type="button" disabled={busy || pin.length < 4} onClick={join} className="h-16 rounded-2xl bg-[#0c4a5e] text-lg font-bold text-white disabled:opacity-40">OK</button>
          </div>
          {msg && <p role="alert" className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800">{msg}</p>}
          <p className="text-center text-xs text-neutral-600">Code for {who.name} · works once · until {day(who.expiresMs)}{who.device ? ' · manager PIN' : ''}</p>
        </section>
      )}
    </main>
  );
}
