'use client';

/**
 * BackStreet Purchasing on a phone. Approved once by the owner (QR, link or typed code), then:
 * own phone → their PIN; shared phone → tap your name, then your PIN. The PIN gives a staff PIN session
 * that the server limits to Purchasing. Lock (or idle) asks for a PIN again.
 * Signed in the normal way (owner/manager on the POS)? The app opens straight away, as before.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { setRegisterSessionToken } from '@/lib/api';
import { Btn, Card, Phone, inputClass } from './common';

const TOKEN_KEY = 'backstreet.buyPhone';
const SESSION_FLAG = 'backstreet.buySession';

type Stage = 'loading' | 'login' | 'setup' | 'who' | 'pin' | 'open';
type Person = { id: string; name: string };
export interface PhoneMode { shared: boolean; onLock: () => void }

class GateError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

async function call<T>(path: string, body: unknown, auth?: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = auth;
  const res = await fetch(`/api/purchasing-app${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new GateError(String(data.code || ''), String(data.error || 'Something went wrong. Try again.'));
  return data as T;
}

const device = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };

export function PhoneGate({ children }: { children: (phone: PhoneMode | null) => React.ReactNode }) {
  const [stage, setStage] = useState<Stage>('loading');
  const [shared, setShared] = useState(false);
  const [people, setPeople] = useState<Person[]>([]);
  const [who, setWho] = useState<Person | null>(null);
  const [pin, setPin] = useState('');
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);
  const [ios, setIos] = useState(false);
  const [browserAnyway, setBrowserAnyway] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<{ prompt: () => void } | null>(null);

  const fail = useCallback((x: unknown) => {
    const e = x instanceof GateError ? x : new GateError('', 'Something went wrong. Try again.');
    if (e.code === 'buy_phone_unknown' || e.code === 'buy_phone_removed') {
      try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
      setStage('setup');
    }
    setMsg(e.message);
  }, []);

  const toPin = useCallback(() => {
    const token = device();
    if (!token) { setStage('setup'); return; }
    setPin(''); setWho(null);
    call<{ shared: boolean; people: Person[] }>('/people', {}, `Device ${token}`)
      .then((d) => {
        setShared(d.shared); setPeople(d.people);
        if (!d.shared) { setWho(d.people[0] ?? null); setStage('pin'); } else setStage('who');
      })
      .catch(fail);
  }, [fail]);

  useEffect(() => {
    const onPrompt = (e: Event) => { e.preventDefault(); setInstallPrompt(e as unknown as { prompt: () => void }); };
    window.addEventListener('beforeinstallprompt', onPrompt);
    const onExpired = () => { if (sessionStorage.getItem(SESSION_FLAG)) { sessionStorage.removeItem(SESSION_FLAG); toPin(); } };
    window.addEventListener('flo:register-session-expired', onExpired);
    queueMicrotask(() => {
      setInstalled(window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
      setIos(/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
      const fromLink = /(?:^#|&)p=([A-Za-z0-9-]+)/.exec(window.location.hash)?.[1] ?? '';
      if (fromLink) { setCode(fromLink.toUpperCase()); setStage('setup'); return; }
      if (device()) {
        let open = false;
        try { open = sessionStorage.getItem(SESSION_FLAG) === '1' && !!sessionStorage.getItem('flo.registerSession'); } catch { /* ignore */ }
        if (open) setStage('open'); else toPin();
        return;
      }
      let loggedIn = false;
      try { loggedIn = !!localStorage.getItem('token'); } catch { /* ignore */ }
      setStage(loggedIn ? 'open' : 'login');
    });
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('flo:register-session-expired', onExpired);
    };
  }, [toPin]);

  const connect = () => {
    setBusy(true); setMsg(null);
    call<{ token: string; name: string | null; shared: boolean }>('/enroll', { code, label })
      .then((d) => {
        localStorage.setItem(TOKEN_KEY, d.token);
        setCode('');
        if (window.location.hash) history.replaceState(null, '', window.location.pathname);
        toPin();
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };

  const unlockWith = (value: string) => {
    const token = device();
    if (!token || !who) return;
    setBusy(true); setMsg(null);
    call<{ access_token: string; name: string }>('/unlock', { pin: value, userId: who.id }, `Device ${token}`)
      .then((d) => {
        setRegisterSessionToken(d.access_token, null);
        sessionStorage.setItem(SESSION_FLAG, '1');
        setPin(''); setStage('open');
      })
      .catch((x) => { setPin(''); fail(x); })
      .finally(() => setBusy(false));
  };

  const lockNow = useCallback(() => {
    let token: string | null = null;
    try { token = JSON.parse(sessionStorage.getItem('flo.registerSession') || 'null')?.token ?? null; } catch { /* ignore */ }
    if (token) void fetch('/api/purchasing-app/lock', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
    setRegisterSessionToken(null);
    sessionStorage.removeItem(SESSION_FLAG);
    toPin();
  }, [toPin]);

  if (stage === 'open') return <>{children(device() ? { shared, onLock: lockNow } : null)}</>;
  if (stage === 'loading') return <Phone title="Purchasing"><p className="text-neutral-500">…</p></Phone>;

  if (stage === 'login') {
    return (
      <Phone title="Purchasing" sub="ទិញ · this phone is not set up">
        <Card className="space-y-2">
          <p className="text-lg font-bold">Ask the owner to approve this phone</p>
          <p className="text-base">They show you a QR code. Scan it with the camera and follow the steps.</p>
        </Card>
        <Btn className="w-full" onClick={() => setStage('setup')}>I have a code</Btn>
        <Link href="/auth/login" className="block py-3 text-center text-sm underline">Owner or manager: sign in</Link>
      </Phone>
    );
  }

  if (stage === 'setup') {
    const form = (
      <>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">Code from the owner</span>
          <input value={code} onChange={(x) => setCode(x.target.value.toUpperCase())} placeholder="ABCD-EFGH" autoCapitalize="characters" className={`${inputClass} text-center text-2xl font-bold tracking-widest`} />
        </label>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">Name for this phone (optional)</span>
          <input value={label} maxLength={40} onChange={(x) => setLabel(x.target.value)} placeholder="e.g. Kitchen phone" className={inputClass} />
        </label>
        <Btn tone="green" className="w-full" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length !== 8} onClick={connect}>{busy ? 'Saving…' : 'Set up this phone'}</Btn>
      </>
    );
    // iPhone: the home-screen app does not share Safari's storage: install first, type the code inside it.
    if (!installed && ios && !browserAnyway) {
      return (
        <Phone title="Purchasing" sub="First time on this phone">
          {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
          {code && (
            <Card tone="green">
              <p className="text-sm font-semibold">Your code</p>
              <p className="text-3xl font-black tracking-widest">{code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code}</p>
              <p className="text-sm">Remember it: you type it in the app in step 4.</p>
            </Card>
          )}
          <Card>
            <p className="text-lg font-bold">Put the app on your home screen first</p>
            <ol className="mt-2 list-decimal space-y-2 pl-5 text-base">
              <li>Tap Share at the bottom of Safari (the square with an arrow up).</li>
              <li>Scroll down and tap “Add to Home Screen”, then “Add”.</li>
              <li>Close Safari and open “Purchasing” from your home screen.</li>
              <li>Type your code there, then your PIN.</li>
            </ol>
          </Card>
          <button type="button" onClick={() => setBrowserAnyway(true)} className="block w-full text-center text-sm text-neutral-600 underline">I cannot add it to the home screen — set up in this browser</button>
        </Phone>
      );
    }
    return (
      <Phone title="Purchasing" sub={installed ? 'Set up this phone once' : 'First time on this phone'}>
        {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
        {!installed && !ios && (
          <Card>
            <p className="text-lg font-bold">Save it on your phone like an app</p>
            {installPrompt
              ? <Btn tone="black" className="mt-2 w-full" onClick={() => { installPrompt.prompt(); setInstallPrompt(null); }}>Install the Purchasing app</Btn>
              : <p className="mt-1 text-sm">Tap ⋮ (top right in Chrome), then “Install app” or “Add to Home screen”.</p>}
            <p className="mt-2 text-sm">You can type the code here now; the app keeps it.</p>
          </Card>
        )}
        {form}
      </Phone>
    );
  }

  if (stage === 'who') {
    return (
      <Phone title="ទិញ · Purchasing" sub="ចុចឈ្មោះរបស់អ្នក · tap your name">
        {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
        {people.length === 0 && <Card><p>Nobody has Purchasing turned on yet. Ask the owner.</p></Card>}
        <div className="grid grid-cols-2 gap-2">
          {people.map((p) => (
            <button key={p.id} type="button" onClick={() => { setWho(p); setPin(''); setMsg(null); setStage('pin'); }}
              className="min-h-20 rounded-2xl bg-white px-3 text-xl font-bold active:scale-[0.99]">{p.name}</button>
          ))}
        </div>
      </Phone>
    );
  }

  const press = (d: string) => {
    if (busy) return;
    const next = (pin + d).slice(0, 4);
    setPin(next);
    if (next.length === 4) unlockWith(next);
  };
  return (
    <Phone title="ទិញ · Purchasing" sub={who ? `${who.name} · លេខសម្ងាត់ · PIN` : 'PIN'} onBack={shared ? () => { setMsg(null); setStage('who'); } : undefined}>
      {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
      <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
      <div className="grid grid-cols-3 gap-2">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl bg-white text-2xl font-bold">{d}</button>
        ))}
        <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl bg-white text-base font-semibold">Clear</button>
        <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl bg-white text-2xl font-bold">0</button>
        <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl bg-white text-base font-semibold">⌫</button>
      </div>
    </Phone>
  );
}
