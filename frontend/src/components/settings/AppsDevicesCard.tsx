'use client';

/**
 * BackStreet Settings → Apps and devices: every app's install QR in one place, and (owner) the
 * phones connected to Bank deposit and Purchasing: make a one-time QR for a person, see who is
 * connected, remove a phone. The Register iPad and staff phone cards keep their own cards below.
 */
import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Building2, Copy, ShoppingBasket, Smartphone, Receipt } from 'lucide-react';
import api from '@/lib/api';

interface InstallApp { key: string; name: string; path: string; url: string; qr: string; signIn: string; where: string }
interface Person { id: string; name: string }
interface PhoneRow { id: string; userName: string | null; label: string; createdAt: string; lastUsedAt: string | null; shared?: boolean }
interface PhonesData { people: Person[]; phones: PhoneRow[]; minutes: number }
interface Made { code: string; link: string; qr: string; expiresMs: number; name: string | null }

const errorText = (x: unknown, fallback: string) => String((x as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback);
const day = (ts: string | null) => {
  if (!ts) return 'not yet';
  const d = new Date(`${ts.replace(' ', 'T')}${ts.endsWith('Z') ? '' : 'Z'}`);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

function InstallGrid() {
  const [apps, setApps] = useState<InstallApp[] | null>(null);
  useEffect(() => {
    let live = true;
    api.get('/apps/install').then(({ data }) => { if (live) setApps(data.apps); }).catch((x) => toast.error(errorText(x, 'Could not make the QR codes')));
    return () => { live = false; };
  }, []);
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <h2 className="font-semibold text-foreground">Install the apps</h2>
      <p className="mt-1 text-sm text-muted-foreground">Scan with the phone or tablet camera, then &ldquo;Add to Home screen&rdquo;. On a person&rsquo;s phone, add <b>BackStreet Riverside</b>: one icon that holds every app this phone is connected to. Register iPads, kitchen screens and the kitchen phone keep their own single app. Signing in still needs each app&rsquo;s own check.</p>
      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {(apps ?? []).map((a) => (
          <div key={a.key} className="rounded-lg border border-border p-2 text-center">
            <img src={a.qr} alt={`QR code to install ${a.name}`} className="mx-auto aspect-square w-full max-w-[150px]" />
            <p className="mt-1 text-sm font-semibold text-foreground">{a.name}</p>
            <p className="text-xs text-muted-foreground">{a.signIn}</p>
            <p className="text-xs text-muted-foreground">{a.where}</p>
          </div>
        ))}
        {apps === null && <p className="col-span-full text-sm text-muted-foreground">Making the QR codes…</p>}
      </div>
    </div>
  );
}

function ConnectPhones({ title, icon, base, codePath, removePath, hint, shared }: {
  title: string; icon: React.ReactNode; base: string; codePath: string; removePath: (id: string) => string; hint: string; shared?: string;
}) {
  const [data, setData] = useState<PhonesData | null>(null);
  const [person, setPerson] = useState('');
  const [made, setMade] = useState<Made | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.get(base).then(({ data: d }) => { if (live) setData(d); }).catch((x) => toast.error(errorText(x, 'Could not load the phones')));
    return () => { live = false; };
  }, [base, made]);
  useEffect(() => {
    if (!made) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [made]);
  const make = () => {
    if (!person) { toast.error('Choose who the phone is for'); return; }
    setBusy(true);
    api.post(codePath, { userId: person }).then(({ data: d }) => { setNowMs(Date.now()); setMade(d); })
      .catch((x) => toast.error(errorText(x, 'Could not make the QR'))).finally(() => setBusy(false));
  };
  const remove = (p: PhoneRow) => {
    if (!window.confirm(`Disconnect ${p.userName || p.label || 'this phone'}? It stops working straight away.`)) return;
    api.post(removePath(p.id)).then(({ data: d }) => { setData(d); toast.success('Disconnected'); }).catch((x) => toast.error(errorText(x, 'Could not remove it')));
  };
  const left = made ? Math.max(0, Math.round((made.expiresMs - nowMs) / 1000)) : 0;
  const copyLink = (m: Made) => {
    const text = `${m.name ? `${m.name}: ` : ''}open this on your phone to set up the app (works once, for 10 minutes): ${m.link}`;
    navigator.clipboard.writeText(text).then(() => toast.success('Link copied. Paste it in Telegram.'))
      .catch(() => toast.error(`Could not copy. The link is: ${m.link}`));
  };
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-center gap-2">{icon}<h2 className="font-semibold text-foreground">{title}</h2></div>
      <p className="mt-1 text-sm text-muted-foreground">{hint}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select value={person} onChange={(e) => setPerson(e.target.value)} aria-label="Who the phone is for" className="h-10 rounded-lg border border-border bg-background px-3 text-sm">
          <option value="">Choose a person…</option>
          {(data?.people ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          {shared && <option value="shared">{shared}</option>}
        </select>
        <button type="button" disabled={busy} onClick={make} className="h-10 rounded-lg bg-foreground px-4 text-sm font-semibold text-background disabled:opacity-40">Make QR</button>
      </div>
      {made && left > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-4 rounded-lg bg-muted p-3">
          <img src={made.qr} alt={`QR code for ${made.name || 'the phone'}`} className="size-40 rounded bg-white p-1" />
          <div className="text-sm">
            <p className="font-semibold text-foreground">{made.name || 'Phone'}: scan with the phone</p>
            <p className="text-muted-foreground">Or type the code <span className="font-mono font-bold text-foreground">{made.code}</span></p>
            <p className="text-muted-foreground">Works for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} more, once.</p>
            <button type="button" onClick={() => copyLink(made)}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-sm font-semibold text-foreground">
              <Copy size={14} /> Copy link to send on Telegram
            </button>
            <p className="mt-1 text-xs text-muted-foreground">They tap the link on their phone. It works once, within the time above.</p>
          </div>
        </div>
      )}
      {made && left === 0 && <p className="mt-3 text-sm text-muted-foreground">That QR has run out. Make a new one.</p>}
      <ul className="mt-4 divide-y divide-border text-sm">
        {(data?.phones ?? []).map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
            <span className="w-36 font-semibold text-foreground">{p.shared ? 'Shared phone' : p.userName || '—'}</span>
            <span className="text-muted-foreground">{p.label || 'Phone'}</span>
            <span className="text-muted-foreground">connected {day(p.createdAt)}</span>
            <span className="text-muted-foreground">last used {day(p.lastUsedAt)}</span>
            <button type="button" onClick={() => remove(p)} className="ml-auto text-sm font-semibold text-muted-foreground underline">Remove</button>
          </li>
        ))}
        {data && data.phones.length === 0 && <li className="py-2 text-muted-foreground">No phones connected yet.</li>}
      </ul>
    </div>
  );
}

export function AppsDevicesCard({ isOwner }: { isOwner: boolean }) {
  return (
    <div className="space-y-4">
      <InstallGrid />
      {isOwner && (
        <ConnectPhones title="Bank deposit phones" icon={<Building2 size={20} className="text-muted-foreground" />}
          base="/office/deposit-phones" codePath="/office/deposit-phones/code" removePath={(id) => `/office/deposit-phones/${id}/remove`}
          hint="Each person who takes cash to the bank gets their own phone and PIN. Every deposit shows who made it. A new phone for the same person disconnects the old one. Only staff with a PIN and the bank deposits permission (Staff → permissions) are in the list." />
      )}
      {isOwner && (
        <ConnectPhones title="Purchasing phones" icon={<ShoppingBasket size={20} className="text-muted-foreground" />}
          base="/purchasing/phones" codePath="/purchasing/phones/code" removePath={(id) => `/purchasing/phones/${id}/remove`}
          hint="Approve a phone once for a person; they sign in with their PIN, at the market or anywhere." shared="Shared phone (kitchen)" />
      )}
      {isOwner && (
        <ConnectPhones title="Payables phones" icon={<Receipt size={20} className="text-muted-foreground" />}
          base="/payables-app/phones" codePath="/payables-app/phones/code" removePath={(id) => `/payables-app/phones/${id}/remove`}
          hint="For the person who pays the bills (now Ly). One phone per person, never shared. Only staff with a PIN and the payables permission (Staff → permissions) are in the list. The phone can only open Payables." />
      )}
      {isOwner && (
        <div className="flex items-start gap-2 rounded-xl border border-border bg-card p-5 text-sm">
          <Smartphone size={20} className="mt-0.5 text-muted-foreground" />
          <p className="text-muted-foreground"><span className="font-semibold text-foreground">Computers for the owner login</span> are approved in Office → Computers.</p>
        </div>
      )}
    </div>
  );
}
