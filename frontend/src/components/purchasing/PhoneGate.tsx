'use client';

/**
 * BackStreet Purchasing on a phone. Approved once by the owner (QR, link or typed code), then:
 * own phone → their PIN; shared phone → just your PIN (it says who you are, like the till). The PIN gives a staff PIN session
 * that the server limits to Purchasing. Lock (or idle) asks for a PIN again.
 * Signed in the normal way (owner/manager on the POS)? The app opens straight away, as before.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { setRegisterSessionToken } from '@/lib/api';
import { Btn, Card, Phone, Two, inputClass } from './common';

/** Which app this gate opens. Purchasing is the default; Payables uses the same steps (one person only). */
export interface GateApp { api: string; tokenKey: string; sessionFlag: string; title: string; name: string; gone: string[] }
export const PURCHASING_GATE: GateApp = {
  api: '/api/purchasing-app', tokenKey: 'backstreet.buyPhone', sessionFlag: 'backstreet.buySession',
  title: 'ទិញ · Purchasing', name: 'Purchasing', gone: ['buy_phone_unknown', 'buy_phone_removed'],
};
export const PAYABLES_GATE: GateApp = {
  api: '/api/payables-app', tokenKey: 'backstreet.payPhone', sessionFlag: 'backstreet.paySession',
  title: 'ការបង់ប្រាក់ · Payables', name: 'Payables', gone: ['pay_phone_unknown', 'pay_phone_removed'],
};

/** Events (the event coordinator's app) uses the Payables phone approval, with its own switch. */
export const EVENTS_GATE: GateApp = { ...PAYABLES_GATE, title: 'ព្រឹត្តិការណ៍ · Events', name: 'Events' };

type Stage = 'loading' | 'login' | 'setup' | 'pin' | 'open';
type Person = { id: string; name: string };
export interface PhoneMode { shared: boolean; onLock: () => void }

class GateError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

async function call<T>(base: string, path: string, body: unknown, auth?: string): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = auth;
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new GateError(String(data.code || ''), String(data.error || 'Something went wrong. Try again.'));
  return data as T;
}

export function PhoneGate({ children, app = PURCHASING_GATE }: { children: (phone: PhoneMode | null) => React.ReactNode; app?: GateApp }) {
  const TOKEN_KEY = app.tokenKey;
  const SESSION_FLAG = app.sessionFlag;
  const device = useCallback(() => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } }, [TOKEN_KEY]);
  const [stage, setStage] = useState<Stage>('loading');
  const [shared, setShared] = useState(false);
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
    if (app.gone.includes(e.code)) {
      try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
      setStage('setup');
    }
    setMsg(e.message);
  }, [TOKEN_KEY, app.gone]);

  const toPin = useCallback(() => {
    const token = device();
    if (!token) { setStage('setup'); return; }
    setPin(''); setWho(null);
    call<{ shared: boolean; people: Person[] }>(app.api, '/people', {}, `Device ${token}`)
      .then((d) => {
        setShared(d.shared); setWho(d.shared ? null : d.people[0] ?? null); setStage('pin');
      })
      .catch(fail);
  }, [fail, app.api, device]);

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
  }, [toPin, SESSION_FLAG, device]);

  const connect = () => {
    setBusy(true); setMsg(null);
    call<{ token: string; name: string | null; shared: boolean }>(app.api, '/enroll', { code, label })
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
    if (!token) return;
    setBusy(true); setMsg(null);
    call<{ access_token: string; name: string }>(app.api, '/unlock', { pin: value }, `Device ${token}`)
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
    if (token) void fetch(`${app.api}/lock`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => undefined);
    setRegisterSessionToken(null);
    sessionStorage.removeItem(SESSION_FLAG);
    toPin();
  }, [toPin, SESSION_FLAG, app.api]);

  if (stage === 'open') return <>{children(device() ? { shared, onLock: lockNow } : null)}</>;
  if (stage === 'loading') return <Phone title={app.title}><p className="text-neutral-500">…</p></Phone>;

  if (stage === 'login') {
    return (
      <Phone title={app.title} sub="ទូរស័ព្ទនេះមិនទាន់រៀបចំ · this phone is not set up">
        <Card className="space-y-2">
          <p className="text-lg font-bold"><Two km="សុំម្ចាស់ឱ្យអនុញ្ញាតទូរស័ព្ទនេះ" en="Ask the owner to approve this phone" /></p>
          <p className="text-base"><Two km="គាត់បង្ហាញកូដ QR។ ស្កេនវាដោយកាមេរ៉ា ហើយធ្វើតាមជំហាន។" en="They show you a QR code. Scan it with the camera and follow the steps." /></p>
        </Card>
        <Btn className="w-full" onClick={() => setStage('setup')}>ខ្ញុំមានកូដ · I have a code</Btn>
        <Link href="/auth/login" className="block py-3 text-center text-sm underline">ម្ចាស់ ឬអ្នកគ្រប់គ្រង៖ ចូល · Owner or manager: sign in</Link>
      </Phone>
    );
  }

  if (stage === 'setup') {
    const form = (
      <>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">កូដពីម្ចាស់ · Code from the owner</span>
          <input value={code} onChange={(x) => setCode(x.target.value.toUpperCase())} placeholder="ABCD-EFGH" autoCapitalize="characters" className={`${inputClass} text-center text-2xl font-bold tracking-widest`} />
        </label>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">ឈ្មោះទូរស័ព្ទនេះ (បើចង់) · Name for this phone (optional)</span>
          <input value={label} maxLength={40} onChange={(x) => setLabel(x.target.value)} placeholder="e.g. Kitchen phone" className={inputClass} />
        </label>
        <Btn tone="green" className="w-full" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length !== 8} onClick={connect}>{busy ? 'កំពុងរក្សាទុក… · Saving…' : 'រៀបចំទូរស័ព្ទនេះ · Set up this phone'}</Btn>
      </>
    );
    // iPhone: the home-screen app does not share Safari's storage: install first, type the code inside it.
    if (!installed && ios && !browserAnyway) {
      return (
        <Phone title={app.title} sub="លើកដំបូងលើទូរស័ព្ទនេះ · First time on this phone">
          {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
          {code && (
            <Card tone="green">
              <p className="text-sm font-semibold">កូដរបស់អ្នក · Your code</p>
              <p className="text-3xl font-black tracking-widest">{code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code}</p>
              <p className="text-sm"><Two km="ចាំវា៖ អ្នកវាយវាក្នុងកម្មវិធីនៅជំហានទី៤។" en="Remember it: you type it in the app in step 4." /></p>
            </Card>
          )}
          <Card>
            <p className="text-lg font-bold"><Two km="ដាក់កម្មវិធីលើអេក្រង់ដើមជាមុន" en="Put the app on your home screen first" /></p>
            <ol className="mt-2 list-decimal space-y-2 pl-5 text-base">
              <li><Two km="ចុច Share នៅខាងក្រោម Safari (ការ៉េមានព្រួញឡើងលើ)។" en="Tap Share at the bottom of Safari (the square with an arrow up)." /></li>
              <li><Two km="រំកិលចុះក្រោម ហើយចុច “Add to Home Screen” បន្ទាប់មក “Add”។" en="Scroll down and tap “Add to Home Screen”, then “Add”." /></li>
              <li><Two km={`បិទ Safari ហើយបើក “${app.name}” ពីអេក្រង់ដើម។`} en={`Close Safari and open “${app.name}” from your home screen.`} /></li>
              <li><Two km="វាយកូដរបស់អ្នកនៅទីនោះ បន្ទាប់មកលេខសម្ងាត់។" en="Type your code there, then your PIN." /></li>
            </ol>
          </Card>
          <button type="button" onClick={() => setBrowserAnyway(true)} className="block w-full text-center text-sm text-neutral-600 underline">ដាក់លើអេក្រង់ដើមមិនបាន · I cannot add it to the home screen — set up in this browser</button>
        </Phone>
      );
    }
    return (
      <Phone title={app.title} sub={installed ? 'រៀបចំទូរស័ព្ទនេះម្តង · Set up this phone once' : 'លើកដំបូងលើទូរស័ព្ទនេះ · First time on this phone'}>
        {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
        {!installed && !ios && (
          <Card>
            <p className="text-lg font-bold"><Two km="រក្សាទុកលើទូរស័ព្ទដូចកម្មវិធី" en="Save it on your phone like an app" /></p>
            {installPrompt
              ? <Btn tone="black" className="mt-2 w-full" onClick={() => { installPrompt.prompt(); setInstallPrompt(null); }}>ដំឡើងកម្មវិធី · Install the {app.name} app</Btn>
              : <p className="mt-1 text-sm"><Two km="ចុច ⋮ (ខាងលើស្តាំក្នុង Chrome) បន្ទាប់មក “Install app” ឬ “Add to Home screen”។" en="Tap ⋮ (top right in Chrome), then “Install app” or “Add to Home screen”." /></p>}
            <p className="mt-2 text-sm"><Two km="អ្នកអាចវាយកូដនៅទីនេះឥឡូវ កម្មវិធីនឹងចាំវា។" en="You can type the code here now; the app keeps it." /></p>
          </Card>
        )}
        {form}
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
    <Phone title={app.title} sub={who ? `${who.name} · លេខសម្ងាត់ · your PIN` : 'លេខសម្ងាត់ · type your PIN'}>
      {msg && <Card tone="red"><p className="font-semibold">{msg}</p></Card>}
      <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
      <div className="grid grid-cols-3 gap-2">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">{d}</button>
        ))}
        <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">លុប</button>
        <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-2xl font-bold">0</button>
        <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl border border-[#C1C8C2] bg-white text-base font-semibold">⌫</button>
      </div>
    </Phone>
  );
}
