'use client';

/**
 * BackStreet bank deposit (mini app). When the bank receipt comes back, Ly or Bobo (whoever the
 * owner allows) records it here with their own staff PIN: which envelopes, which bank, the amount
 * on the receipt and a photo of it. The owner checks it in Office. Mistakes are undone in Office.
 */
import { useEffect, useMemo, useState } from 'react';
import { Camera, Check } from 'lucide-react';
import { shrinkPhoto } from '@/lib/receipt-photo';
import { Btn, Card, Label, Phone, Segment, inputClass } from '@/components/purchasing/common';

interface Envelope { sessionId: number; cashier: string; date: string; part: 'morning' | 'night'; closedAt: string | null; usdCents: number; khrRiel: number }
interface Recent { id: number; bank: 'ABA' | 'ACLEDA'; on: string; usdCents: number; khrRiel: number; note: string | null; by: string; shifts: { sessionId: number }[] }
interface Page { inSafe: Envelope[]; today: string; start: string | null; rate: number; recent: Recent[] }
interface Receipt { usd: string; riel: string; photo: string | null }

const COPY = {
  title: 'Bank deposit',
  sub: 'Record it when the bank receipt comes back',
  failed: 'Something went wrong. Try again.',
  setupSub: 'Set up this phone once with the code from the owner',
  firstTime: 'First time on this phone',
  yourCode: 'Your code',
  remember: 'Write it down or remember it: you will type it in the app in step 4.',
  iosTitle: 'Put the app on your home screen first',
  ios1: 'Tap Share at the bottom of Safari (the square with an arrow up).',
  ios2: 'Scroll down and tap "Add to Home Screen", then "Add".',
  ios3: 'Close Safari and open "Deposit" from your home screen.',
  ios4: 'Type your code there, then your PIN.',
  noInstall: 'I cannot add it to the home screen — set up in this browser instead',
  androidTitle: 'Save it on your phone like an app',
  installNow: 'Install the Deposit app',
  installAndroid: 'Tap ⋮ (top right in Chrome), then "Install app" or "Add to Home screen".',
  androidThen: 'You can type the code here now; the app keeps it.',
  codeLabel: 'Code from the owner',
  phoneLabel: 'Name for this phone (optional)',
  phoneHint: "e.g. Ly's phone",
  connect: 'Set up this phone',
  enterPin: 'Enter your PIN',
  hello: (n: string) => `Hi ${n}. Enter your PIN.`,
  clear: 'Clear',
  back: '⌫',
  logOut: (n: string) => (n ? `${n} · Log out` : 'Log out'),
  pos: 'POS',
  morning: 'Morning',
  night: 'Night',
  closedBy: (name: string) => `${name}'s shift`,
  loading: 'Loading…',
  envelopes: 'Which envelopes went to the bank?',
  noEnvelopes: 'No envelopes in the safe.',
  bank: 'Bank',
  date: 'Date on the receipt',
  usd: 'Dollars on the receipt',
  riel: 'Riel on the receipt',
  photo: 'Photo of the receipt',
  takePhoto: 'Take photo',
  retake: 'Take again',
  wentBy: 'Who went to the bank? (optional)',
  wentByHint: 'e.g. driver',
  note: 'Note (optional)',
  batch: (n: number) => `${n} envelope${n === 1 ? '' : 's'} · total to deposit`,
  made: (v: string, rate: string) => `(${v}, riel at ${rate})`,
  receipts: 'Bank receipts',
  receiptN: (n: number) => `Receipt ${n}`,
  removeReceipt: 'Remove',
  addReceipt: '+ Add another receipt (the machine took it in parts)',
  recTotal: (n: number) => (n === 1 ? 'Receipt total' : `Total of ${n} receipts`),
  matches: 'Matches the envelopes.',
  differs: (v: string, more: boolean) => `${v} ${more ? 'more' : 'less'} than the envelopes. Check the receipts, or write why in the note.`,
  envShort: (v: string) => `Envelopes ${v}`,
  whereTitle: (v: string) => `${v} was not deposited. Where is it now?`,
  where: { '': '', safe: 'Brought back to the safe', person: 'Someone is keeping it', other: 'Something else' } as Record<string, string>,
  whoHint: 'Write who has it, or what happened, in the note below.',
  needWhere: 'Say where the money that was not deposited is now.',
  needWho: 'Write in the note who has the money, or what happened.',
  notDeposited: (v: string, where: string) => `Not deposited ${v}: ${where}`,
  recShort: (v: string) => `Receipts ${v}`,
  diff: (v: string) => `Receipt is ${v} different from the envelopes. Check it, or write why in the note.`,
  save: 'Save deposit',
  saving: 'Saving…',
  saved: 'Saved. The owner will see it in Office.',
  needEnvelope: 'Tick at least one envelope.',
  needAmount: 'Type the amount on the receipt.',
  needPhoto: 'Take a photo of the receipt.',
  photoFailed: 'Could not read that photo. Take it again.',
  recent: 'Last deposits',
  envelopesCount: (n: number) => `${n} envelope${n === 1 ? '' : 's'}`,
};

const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const riel = (n: number) => `${Math.round(n).toLocaleString('en-US')}៛`;
const both = (c: number, k: number) => [c || !k ? usd(c) : '', k ? riel(k) : ''].filter(Boolean).join(' + ');
const dayText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

function toCents(text: string): number | null {
  const t = text.trim().split(',').join('');
  if (!t) return 0;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}
function toRiel(text: string): number | null {
  const t = text.trim().split(',').join('');
  if (!t) return 0;
  const n = Number(t);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

const TOKEN_KEY = 'backstreet.depositPhone';
const NAME_KEY = 'backstreet.depositName';
const SESSION_KEY = 'backstreet.depositSession';

class AppError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** The deposit app talks only to /api/deposit-app, with this phone's token and the PIN session. */
async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = localStorage.getItem(TOKEN_KEY);
  const session = sessionStorage.getItem(SESSION_KEY);
  if (token) headers.Authorization = `Device ${token}`;
  if (session) headers['X-Deposit-Session'] = session;
  const res = await fetch(`/api/deposit-app${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AppError(res.status, String(data.code || ''), String(data.error || COPY.failed));
  return data as T;
}

type Stage = 'loading' | 'setup' | 'pin' | 'app';

export default function DepositApp() {
  const [stage, setStage] = useState<Stage>('loading');
  const [name, setName] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [bank, setBank] = useState<'ABA' | 'ACLEDA'>('ABA');
  const [on, setOn] = useState('');
  const [receipts, setReceipts] = useState<Receipt[]>([{ usd: '', riel: '', photo: null }]);
  const [leftWhere, setLeftWhere] = useState<'' | 'safe' | 'person' | 'other'>('');
  const [wentBy, setWentBy] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [pin, setPin] = useState('');
  const [installed, setInstalled] = useState(false);
  const [ios, setIos] = useState(false);
  const [browserAnyway, setBrowserAnyway] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<{ prompt: () => void } | null>(null);
  useEffect(() => {
    // Android Chrome offers "Install"; keep the offer to show our own button.
    const onPrompt = (e: Event) => { e.preventDefault(); setInstallPrompt(e as unknown as { prompt: () => void }); };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  const handle = (x: unknown) => {
    const e = x instanceof AppError ? x : new AppError(0, '', COPY.failed);
    if (e.code === 'phone_unknown' || e.code === 'phone_removed' || e.code === 'not_allowed') {
      localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(SESSION_KEY);
      setStage('setup');
    } else if (e.code === 'pin_first') {
      sessionStorage.removeItem(SESSION_KEY);
      setStage('pin');
    }
    setMsg({ ok: false, text: e.message });
  };

  const load = () => {
    call<Page & { name: string }>('GET', '/deposits')
      .then((data) => { setPage(data); setOn((v) => v || data.today); setName(data.name); setStage('app'); })
      .catch(handle);
  };

  useEffect(() => {
    queueMicrotask(() => {
      const fromLink = /(?:^#|&)e=([A-Za-z0-9-]+)/.exec(window.location.hash)?.[1] ?? '';
      if (fromLink) setCode(fromLink.toUpperCase());
      setInstalled(window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
      setIos(/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
      setName(localStorage.getItem(NAME_KEY) || '');
      if (!localStorage.getItem(TOKEN_KEY)) { setStage('setup'); return; }
      if (!sessionStorage.getItem(SESSION_KEY)) { setStage('pin'); return; }
      load();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  const connect = () => {
    setBusy(true); setMsg(null);
    call<{ token: string; name: string }>('POST', '/enroll', { code, label })
      .then((data) => {
        localStorage.setItem(TOKEN_KEY, data.token); localStorage.setItem(NAME_KEY, data.name);
        setName(data.name); setCode('');
        if (window.location.hash) history.replaceState(null, '', window.location.pathname);
        setStage('pin');
      })
      .catch(handle)
      .finally(() => setBusy(false));
  };

  const unlockWith = (value: string) => {
    setBusy(true); setMsg(null);
    call<{ session: string; name: string }>('POST', '/unlock', { pin: value })
      .then((data) => { sessionStorage.setItem(SESSION_KEY, data.session); setName(data.name); setPin(''); load(); })
      .catch((x) => { setPin(''); handle(x); })
      .finally(() => setBusy(false));
  };

  const lockNow = () => {
    call('POST', '/lock').catch(() => undefined);
    sessionStorage.removeItem(SESSION_KEY);
    setPage(null); setStage('pin');
  };

  const expected = useMemo(() => {
    const list = page?.inSafe.filter((e) => picked.has(e.sessionId)) ?? [];
    return { usd: list.reduce((a, e) => a + e.usdCents, 0), khr: list.reduce((a, e) => a + e.khrRiel, 0) };
  }, [page, picked]);

  if (stage === 'loading') return <Phone title={COPY.title}><p className="text-neutral-500">{COPY.loading}</p></Phone>;

  if (stage === 'setup') {
    const form = (
      <>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.codeLabel}</span>
          <input value={code} onChange={(x) => setCode(x.target.value.toUpperCase())} placeholder="ABCD-EFGH" autoCapitalize="characters" className={`${inputClass} text-center text-2xl font-bold tracking-widest`} />
        </label>
        <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.phoneLabel}</span>
          <input value={label} maxLength={40} onChange={(x) => setLabel(x.target.value)} placeholder={COPY.phoneHint} className={inputClass} />
        </label>
        <Btn tone="green" className="w-full" disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length !== 8} onClick={connect}>{busy ? COPY.saving : COPY.connect}</Btn>
      </>
    );
    // iPhone: the home-screen app does not share the browser's storage, so install FIRST and type the
    // code inside the app; setting up in Safari would be lost (and the code used up).
    if (!installed && ios && !browserAnyway) {
      return (
        <Phone title={COPY.title} sub={COPY.firstTime}>
          {msg && <Card tone="red"><p className="font-semibold">{msg.text}</p></Card>}
          {code && (
            <Card tone="green">
              <p className="text-sm font-semibold">{COPY.yourCode}</p>
              <p className="text-3xl font-black tracking-widest">{code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code}</p>
              <p className="text-sm">{COPY.remember}</p>
            </Card>
          )}
          <Card>
            <p className="text-lg font-bold">{COPY.iosTitle}</p>
            <ol className="mt-2 list-decimal space-y-2 pl-5 text-base">
              <li>{COPY.ios1}</li>
              <li>{COPY.ios2}</li>
              <li>{COPY.ios3}</li>
              <li>{COPY.ios4}</li>
            </ol>
          </Card>
          <button type="button" onClick={() => setBrowserAnyway(true)} className="block w-full text-center text-sm text-neutral-600 underline">{COPY.noInstall}</button>
        </Phone>
      );
    }
    return (
      <Phone title={COPY.title} sub={installed ? COPY.setupSub : COPY.firstTime}>
        {msg && <Card tone="red"><p className="font-semibold">{msg.text}</p></Card>}
        {!installed && !ios && (
          <Card>
            <p className="text-lg font-bold">{COPY.androidTitle}</p>
            {installPrompt
              ? <Btn tone="black" className="mt-2 w-full" onClick={() => { installPrompt.prompt(); setInstallPrompt(null); }}>{COPY.installNow}</Btn>
              : <p className="mt-1 text-sm">{COPY.installAndroid}</p>}
            <p className="mt-2 text-sm">{COPY.androidThen}</p>
          </Card>
        )}
        {form}
      </Phone>
    );
  }

  if (stage === 'pin') {
    const press = (d: string) => {
      if (busy) return;
      const next = (pin + d).slice(0, 4);
      setPin(next);
      if (next.length === 4) unlockWith(next);
    };
    return (
      <Phone title={COPY.title} sub={name ? COPY.hello(name) : COPY.enterPin}>
        {msg && <Card tone="red"><p className="font-semibold">{msg.text}</p></Card>}
        <p className="py-2 text-center text-3xl font-bold tracking-[0.5em]">{'•'.repeat(pin.length).padEnd(4, '·')}</p>
        <div className="grid grid-cols-3 gap-2">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
            <button key={d} type="button" onClick={() => press(d)} className="h-16 rounded-2xl bg-white text-2xl font-bold">{d}</button>
          ))}
          <button type="button" onClick={() => setPin('')} className="h-16 rounded-2xl bg-white text-base font-semibold">{COPY.clear}</button>
          <button type="button" onClick={() => press('0')} className="h-16 rounded-2xl bg-white text-2xl font-bold">0</button>
          <button type="button" onClick={() => setPin(pin.slice(0, -1))} className="h-16 rounded-2xl bg-white text-base font-semibold">{COPY.back}</button>
        </div>
      </Phone>
    );
  }

  if (!page) return <Phone title={COPY.title}><p className="text-neutral-500">{COPY.loading}</p></Phone>;

  const rate = page.rate || 4000;
  const asUsd = (cents: number, riel: number) => cents / 100 + riel / rate;
  const envTotal = asUsd(expected.usd, expected.khr);
  const parsed = receipts.map((r) => ({ cents: toCents(r.usd), riel: toRiel(r.riel), photo: r.photo }));
  const recValid = parsed.every((r) => r.cents !== null && r.riel !== null && (r.cents as number) + (r.riel as number) > 0);
  const recCents = parsed.reduce((a, r) => a + (r.cents ?? 0), 0);
  const recRiel = parsed.reduce((a, r) => a + (r.riel ?? 0), 0);
  const recTotal = asUsd(recCents, recRiel);
  const anyTyped = parsed.some((r) => (r.cents ?? 0) + (r.riel ?? 0) > 0);
  const diff = Math.round((recTotal - envTotal) * 100) / 100;
  const matches = Math.abs(diff) < 0.5;
  const short = picked.size > 0 && anyTyped && diff <= -0.5;
  const dollars = (v: number) => `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const setReceipt = (i: number, patch: Partial<Receipt>) => setReceipts((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const toggle = (id: number) => setPicked((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const save = () => {
    if (picked.size === 0) { setMsg({ ok: false, text: COPY.needEnvelope }); return; }
    if (!recValid) { setMsg({ ok: false, text: COPY.needAmount }); return; }
    if (receipts.some((r) => !r.photo)) { setMsg({ ok: false, text: COPY.needPhoto }); return; }
    if (short && !leftWhere) { setMsg({ ok: false, text: COPY.needWhere }); return; }
    if (short && leftWhere !== 'safe' && !note.trim()) { setMsg({ ok: false, text: COPY.needWho }); return; }
    setBusy(true); setMsg(null);
    const fullNote = short ? [COPY.notDeposited(dollars(-diff), COPY.where[leftWhere]), note.trim()].filter(Boolean).join(' — ') : note;
    const body = { bank, on, sessionIds: [...picked], wentBy, note: fullNote, receipts: parsed.map((r) => ({ usdCents: r.cents, khrRiel: r.riel, photo: r.photo })) };
    call<Page & { name: string }>('POST', '/deposits', body)
      .then((data) => {
        setPage(data); setPicked(new Set()); setReceipts([{ usd: '', riel: '', photo: null }]); setLeftWhere(''); setWentBy(''); setNote('');
        setMsg({ ok: true, text: COPY.saved });
        window.scrollTo(0, 0);
      })
      .catch(handle)
      .finally(() => setBusy(false));
  };

  return (
    <Phone title={COPY.title} sub={COPY.sub}
      right={<button type="button" onClick={lockNow} className="rounded-full border px-3 py-1.5 text-xs font-semibold">{COPY.logOut(name)}</button>}
      footer={(
        <div className="space-y-2">
          {picked.size > 0 && (
            <p className="flex justify-between px-1 text-sm font-bold">
              <span>{COPY.envShort(dollars(envTotal))}</span>
              <span className={anyTyped ? (matches ? 'text-emerald-700' : 'text-amber-700') : 'text-neutral-500'}>{COPY.recShort(anyTyped ? dollars(recTotal) : '—')}</span>
            </p>
          )}
          <Btn tone="green" className="w-full" disabled={busy} onClick={save}>{busy ? COPY.saving : COPY.save}</Btn>
        </div>
      )}>
      {msg && <Card tone={msg.ok ? 'green' : 'red'}><p className="font-semibold">{msg.text}</p></Card>}

      <Label>{COPY.envelopes}</Label>
      {page.inSafe.length === 0 && <Card><p className="text-neutral-600">{COPY.noEnvelopes}</p></Card>}
      {page.inSafe.map((e) => {
        const on2 = picked.has(e.sessionId);
        return (
          <button key={e.sessionId} type="button" onClick={() => toggle(e.sessionId)} aria-pressed={on2}
            className={`flex w-full items-center gap-3 rounded-2xl border-2 px-3 py-3 text-left ${on2 ? 'border-emerald-600 bg-emerald-50' : 'border-transparent bg-white'}`}>
            <span className={`flex size-7 shrink-0 items-center justify-center rounded-md border-2 ${on2 ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-neutral-300'}`}>{on2 && <Check className="size-5" />}</span>
            <span className="min-w-0 flex-1"><b>{dayText(e.date)} · {e.part === 'morning' ? COPY.morning : COPY.night}</b><span className="block text-sm capitalize text-neutral-600">{COPY.closedBy(e.cashier)}</span></span>
            <span className="font-bold tabular-nums">{both(e.usdCents, e.khrRiel)}</span>
          </button>
        );
      })}
      {picked.size > 0 && (
        <Card tone="green">
          <p className="text-sm font-semibold">{COPY.batch(picked.size)}</p>
          <p className="text-3xl font-black tabular-nums">{dollars(envTotal)}</p>
          {expected.khr > 0 && <p className="text-sm">{COPY.made(both(expected.usd, expected.khr), rate.toLocaleString('en-US'))}</p>}
        </Card>
      )}

      <Label>{COPY.bank}</Label>
      <Segment value={bank} onChange={setBank} options={[{ value: 'ABA', label: 'ABA' }, { value: 'ACLEDA', label: 'ACLEDA' }]} />

      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.date}</span>
        <input type="date" value={on} max={page.today} onChange={(x) => setOn(x.target.value)} className={inputClass} />
      </label>
      <Label>{COPY.receipts}</Label>
      {receipts.map((r, i) => (
        <Card key={i} className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="font-bold">{COPY.receiptN(i + 1)}</p>
            {receipts.length > 1 && <button type="button" onClick={() => setReceipts((list) => list.filter((_, j) => j !== i))} className="text-sm font-semibold text-red-700 underline">{COPY.removeReceipt}</button>}
          </div>
          <div className="flex gap-2">
            <label className="block flex-1 space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.usd}</span>
              <input inputMode="decimal" value={r.usd} onChange={(x) => setReceipt(i, { usd: x.target.value })} placeholder="0.00" className={inputClass} />
            </label>
            <label className="block flex-1 space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.riel}</span>
              <input inputMode="numeric" value={r.riel} onChange={(x) => setReceipt(i, { riel: x.target.value })} placeholder="0" className={inputClass} />
            </label>
          </div>
          <label className="flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-xl border-2 border-dashed border-neutral-300 bg-white font-semibold">
            <Camera className="size-6" />{r.photo ? COPY.retake : COPY.takePhoto}
            <input type="file" accept="image/*" capture="environment" className="sr-only"
              onChange={(x) => { const f = x.target.files?.[0]; if (f) shrinkPhoto(f).then((ph) => setReceipt(i, { photo: ph })).catch(() => setMsg({ ok: false, text: COPY.photoFailed })); }} />
          </label>
          {r.photo && <img src={r.photo} alt={COPY.photo} className="max-h-56 w-full rounded-xl object-contain" />}
        </Card>
      ))}
      {receipts.length < 6 && (
        <button type="button" onClick={() => setReceipts((list) => [...list, { usd: '', riel: '', photo: null }])}
          className="w-full rounded-xl border-2 border-dashed border-neutral-400 py-3 font-semibold text-neutral-700">{COPY.addReceipt}</button>
      )}
      {anyTyped && (
        <Card tone={matches ? 'green' : 'yellow'}>
          <p className="text-sm font-semibold">{COPY.recTotal(receipts.length)}</p>
          <p className="text-2xl font-black tabular-nums">{dollars(recTotal)}</p>
          {recRiel > 0 && <p className="text-sm">{COPY.made(both(recCents, recRiel), rate.toLocaleString('en-US'))}</p>}
          {picked.size > 0 && <p className="mt-1 text-sm font-semibold">{matches ? COPY.matches : COPY.differs(dollars(Math.abs(diff)), diff > 0)}</p>}
        </Card>
      )}
      {short && (
        <Card tone="yellow" className="space-y-2">
          <p className="font-bold">{COPY.whereTitle(dollars(-diff))}</p>
          {(['safe', 'person', 'other'] as const).map((w) => (
            <button key={w} type="button" onClick={() => setLeftWhere(w)}
              className={`block w-full rounded-xl border-2 px-3 py-2 text-left font-semibold ${leftWhere === w ? 'border-neutral-900 bg-white' : 'border-transparent bg-white/60'}`}>{COPY.where[w]}</button>
          ))}
          {leftWhere && leftWhere !== 'safe' && <p className="text-sm">{COPY.whoHint}</p>}
        </Card>
      )}

      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.wentBy}</span>
        <input value={wentBy} maxLength={40} onChange={(x) => setWentBy(x.target.value)} placeholder={COPY.wentByHint} className={inputClass} />
      </label>
      <label className="block space-y-1"><span className="px-1 text-sm font-semibold text-neutral-700">{COPY.note}</span>
        <input value={note} maxLength={300} onChange={(x) => setNote(x.target.value)} className={inputClass} />
      </label>

      {page.recent.length > 0 && <Label>{COPY.recent}</Label>}
      {page.recent.map((d) => (
        <Card key={d.id} className="text-sm">
          <p className="flex justify-between gap-2"><b>{dayText(d.on)} · {d.bank}</b><span className="font-bold tabular-nums">{both(d.usdCents, d.khrRiel)}</span></p>
          <p className="text-neutral-600">{COPY.envelopesCount(d.shifts.length)} · {d.by}{d.note ? ` · ${d.note}` : ''}</p>
        </Card>
      ))}
    </Phone>
  );
}
