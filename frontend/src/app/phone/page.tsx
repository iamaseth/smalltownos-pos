'use client';

/**
 * BackStreet staff phone: the page the QR card opens. No email or password:
 * 1. the card is checked (shift open, same Wi-Fi as the till);
 * 2. the cashier types their PIN on this phone;
 * 3. the POS opens and the waiter unlocks it with their own PIN.
 */
import { useCallback, useEffect, useState } from 'react';
import { Delete, Smartphone, Wifi } from 'lucide-react';
import { forgetCardKey, isPhoneLinked, rememberPhone, savedCardKey } from '@/lib/phone-mode';
import { setRegisterSessionToken } from '@/lib/api';

type Step = 'checking' | 'problem' | 'cashier' | 'opening';
type Reply = { error?: string; code?: string; access_token?: string; tenant?: unknown; approved_by?: string };

async function post(path: string, body: unknown): Promise<{ status: number; data: Reply }> {
  const res = await fetch(`/api/phone-access/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let data: Reply = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
}

function PhoneStart() {
  const [step, setStep] = useState<Step>('checking');
  const [problem, setProblem] = useState<{ code: string; message: string } | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [busy, setBusy] = useState(false);

  const check = useCallback(async (cardKey: string | null) => {
    setStep('checking');
    setProblem(null);
    // Already in for this shift? Go straight back to the POS.
    const token = window.localStorage.getItem('token');
    if (token && isPhoneLinked()) {
      const res = await fetch('/api/phone-access/status', { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) { window.location.replace('/pos'); return; }
      let data: Reply = {};
      try { data = await res.json(); } catch { /* empty */ }
      if (data.code === 'phone_wrong_network') {
        setProblem({ code: 'wrong_network', message: data.error || 'Connect this phone to the same Wi-Fi as the till.' });
        setStep('problem');
        return;
      }
      window.localStorage.removeItem('token');
      setRegisterSessionToken(null);
    }
    if (!cardKey) {
      setProblem({ code: 'no_card', message: 'Scan the BackStreet staff card with this phone’s camera.' });
      setStep('problem');
      return;
    }
    const { status, data } = await post('check', { key: cardKey });
    if (status === 200) { setStep('cashier'); return; }
    if (data.code === 'card_invalid') forgetCardKey();
    setProblem({ code: data.code || 'error', message: data.error || 'Something went wrong. Try again.' });
    setStep('problem');
  }, []);

  // Once, on opening: read the card key from the address, then take it out of the address bar
  // (and history), so it isn't left on the screen or in the browser history.
  useEffect(() => {
    const fromCard = new URLSearchParams(window.location.hash.slice(1)).get('k');
    const cardKey = fromCard || savedCardKey();
    if (fromCard) window.history.replaceState(null, '', '/phone/');
    queueMicrotask(() => { setKey(cardKey); void check(cardKey); });
  }, [check]);

  const submit = useCallback(async (value: string) => {
    if (!key || busy) return;
    setBusy(true);
    setPinError('');
    try {
      const { status, data } = await post('approve', { key, pin: value });
      if (status !== 200) {
        setPin('');
        if (['card_invalid', 'no_shift', 'wrong_network'].includes(String(data.code))) {
          if (data.code === 'card_invalid') forgetCardKey();
          setProblem({ code: data.code || 'error', message: data.error || 'Something went wrong. Try again.' });
          setStep('problem');
        } else {
          setPinError(data.error || 'Wrong PIN');
        }
        return;
      }
      setStep('opening');
      setRegisterSessionToken(null);
      window.localStorage.setItem('token', String(data.access_token));
      if (data.tenant) window.localStorage.setItem('tenant', JSON.stringify(data.tenant));
      rememberPhone(key);
      window.location.replace('/pos');
    } finally {
      setBusy(false);
    }
  }, [busy, key]);

  const press = (digit: string) => {
    if (busy) return;
    setPinError('');
    const next = `${pin}${digit}`.slice(0, 4);
    setPin(next);
    if (next.length === 4) void submit(next);
  };

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-background px-6 py-8 text-center">
      <img src="/logo.svg" alt="" width={64} height={64} />
      {step === 'checking' && <p className="text-lg text-muted-foreground">Checking…</p>}
      {step === 'opening' && <p className="text-lg font-semibold">Opening the POS…</p>}

      {step === 'problem' && problem && (
        <div className="flex max-w-sm flex-col items-center gap-5">
          {problem.code === 'wrong_network' ? <Wifi size={48} className="text-amber-600" /> : <Smartphone size={48} className="text-muted-foreground" />}
          <p className="text-xl font-semibold" data-testid="phone-problem">{problem.message}</p>
          {problem.code !== 'no_card' && problem.code !== 'card_invalid' && (
            <button type="button" onClick={() => void check(key)}
              className="h-14 w-full rounded-xl bg-foreground text-lg font-semibold text-background">
              Try again
            </button>
          )}
        </div>
      )}

      {step === 'cashier' && (
        <div className="flex w-full max-w-xs flex-col items-center gap-4">
          <div>
            <p className="text-2xl font-bold">Ask the cashier</p>
            <p className="mt-1 text-base text-muted-foreground">Cashier or manager: enter your PIN to let this phone in.</p>
          </div>
          <div className="flex gap-3" aria-label={`${pin.length} of 4 digits entered`}>
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className={`size-4 rounded-full border-2 border-foreground ${i < pin.length ? 'bg-foreground' : ''}`} />
            ))}
          </div>
          <p className="min-h-6 text-base font-medium text-red-600" role="alert">{pinError}</p>
          <div className="grid w-full grid-cols-3 gap-3">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
              <button key={d} type="button" onClick={() => press(d)} disabled={busy}
                className="h-16 rounded-xl border text-2xl font-semibold active:bg-muted">{d}</button>
            ))}
            <span />
            <button type="button" onClick={() => press('0')} disabled={busy}
              className="h-16 rounded-xl border text-2xl font-semibold active:bg-muted">0</button>
            <button type="button" onClick={() => setPin((p) => p.slice(0, -1))} disabled={busy} aria-label="Delete"
              className="flex h-16 items-center justify-center rounded-xl border active:bg-muted"><Delete size={26} /></button>
          </div>
        </div>
      )}
    </main>
  );
}

export default function PhonePage() {
  return <PhoneStart />;
}
