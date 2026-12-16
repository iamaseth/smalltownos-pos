'use client';

/**
 * BackStreet Riverside: one icon on a person's phone that holds their apps.
 *
 * No sign-in of its own. Each app keeps its own approval (the owner connects the phone to Purchasing,
 * Deposit…, then the person's PIN). This page only shows the apps this phone is connected to, read
 * from what each app remembers on the phone, and opens them. Places' devices (register iPad, KDS,
 * the kitchen's shared phone) keep opening their one app directly.
 */
import { useEffect, useState } from 'react';
import { HOME_APPS_KEY } from '@/components/apps/AppsHomeButton';

interface Tile { key: string; name: string; path: string; icon: string; connected: () => boolean }

const has = (key: string) => { try { return !!window.localStorage.getItem(key); } catch { return false; } };

const TILES: Tile[] = [
  { key: 'deposit', name: 'Deposit', path: '/deposit', icon: '/apps/deposit-192.png', connected: () => has('backstreet.depositPhone') },
  { key: 'purchasing', name: 'Purchasing', path: '/purchasing', icon: '/apps/purchasing-192.png', connected: () => has('backstreet.buyPhone') },
  { key: 'payables', name: 'Payables', path: '/payables-app', icon: '/apps/payables-192.png', connected: () => has('backstreet.payPhone') },
  // Payroll: staff wages and the acts (talent and events), one app with a switch inside.
  { key: 'payroll', name: 'Payroll', path: '/payables-app?tab=payroll', icon: '/apps/payables-192.png', connected: () => has('backstreet.payPhone') },
  { key: 'events', name: 'Events', path: '/events-app', icon: '/apps/events-192.png', connected: () => has('backstreet.payPhone') },
  { key: 'phone', name: 'Phone POS', path: '/phone', icon: '/apps/phone-192.png', connected: () => { try { return window.localStorage.getItem('flo.phoneLinked') === '1' || has('flo.phoneCard'); } catch { return false; } } },
  { key: 'office', name: 'Office', path: '/office', icon: '/apps/office-192.png', connected: () => has('owner_device') },
];

export default function RiversideHome() {
  const [tiles, setTiles] = useState<Tile[] | null>(null);
  const [installed, setInstalled] = useState(true);

  useEffect(() => {
    // Staff pay rides on the Payables phone: only shown once the till says it is switched on.
    const local = TILES.filter((t) => t.connected());
    queueMicrotask(() => setInstalled(window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true));
    // Purchasing and Payables: ask the till which ones this phone may open right now (Office → Staff
    // access switches). Offline or no answer: show what the phone remembers, as before.
    let buyTok: string | null = null;
    let payTok: string | null = null;
    let depTok: string | null = null;
    try { buyTok = window.localStorage.getItem('backstreet.buyPhone'); payTok = window.localStorage.getItem('backstreet.payPhone'); depTok = window.localStorage.getItem('backstreet.depositPhone'); } catch { /* storage off */ }
    const show = (list: Tile[]) => {
      setTiles(list);
      try { window.localStorage.setItem(HOME_APPS_KEY, String(list.length)); } catch { /* storage off */ }
      // Only one app on this phone: open it straight away.
      if (list.length === 1 && list[0].key !== 'office') window.location.replace(list[0].path);
    };
    // Payroll and Events ride on the Payables phone: only shown once the till says they are on.
    const ridesOnPayables = (t: Tile) => t.key === 'payroll' || t.key === 'events';
    if (!buyTok && !payTok) { queueMicrotask(() => show(local.filter((t) => !ridesOnPayables(t)))); return; }
    fetch('/api/staff-join/my-apps', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tokens: { purchasing: buyTok, payables: payTok, deposit: depTok } }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no answer'))))
      .then((d: { apps?: string[] }) => {
        const open = new Set(d.apps ?? []);
        if (open.has('staffpay') || open.has('talentpay')) open.add('payroll');
        // Deposit: asked too when this phone was joined from Staff access (else it shows as before).
        show(local.filter((t) => (t.key === 'purchasing' || t.key === 'payables' || ridesOnPayables(t) || t.key === 'deposit') ? open.has(t.key) || (t.key === 'deposit' && !depTok) : true));
      })
      .catch(() => show(local.filter((t) => !ridesOnPayables(t))));
  }, []);

  return (
    <main className="mx-auto max-w-md px-5 pb-10 pt-8">
      <header className="flex items-center gap-3">
        <img src="/apps/riverside-192.png" alt="" className="h-11 w-11 rounded-xl" />
        <div>
          <h1 className="text-xl font-bold leading-tight">BackStreet Riverside</h1>
          <p className="text-sm text-neutral-600">{tiles ? (tiles.length === 1 ? '1 app on this phone' : `${tiles.length} apps on this phone`) : ' '}</p>
        </div>
      </header>

      {tiles && tiles.length > 0 && (
        <nav aria-label="Apps" className="mt-8 grid grid-cols-3 gap-x-4 gap-y-6">
          {tiles.map((t) => (
            <a key={t.key} href={t.path} className="flex flex-col items-center gap-1.5 text-center">
              <img src={t.icon} alt="" className="h-16 w-16 rounded-2xl shadow-sm" />
              <span className="text-sm font-medium">{t.name}</span>
            </a>
          ))}
        </nav>
      )}

      {tiles && tiles.length === 0 && (
        <section className="mt-8 rounded-2xl bg-white p-5">
          <h2 className="font-semibold">No apps on this phone yet</h2>
          <p className="mt-1 text-sm text-neutral-600">Ask the owner for a setup code (Office → Staff access). Open its link or scan it, type your PIN, and your apps show up here.</p>
        </section>
      )}

      {tiles && tiles.length < TILES.filter((t) => t.key !== 'office' && t.key !== 'phone').length && (
        <section className="mt-10">
          <h2 className="text-sm font-semibold text-neutral-700">Got a code from the owner?</h2>
          <p className="text-sm text-neutral-600">Open the app here and type the code. It then stays in this folder.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {TILES.filter((t) => t.key !== 'office' && t.key !== 'phone' && !tiles.some((x) => x.key === t.key)).map((t) => (
              <a key={t.key} href={t.path} className="rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-medium">{t.name}</a>
            ))}
          </div>
        </section>
      )}

      {!installed && (
        <section className="mt-6 rounded-2xl bg-white p-4 text-sm text-neutral-700">
          <p className="font-semibold">Add to your home screen</p>
          <p className="mt-1">iPhone: tap Share, then &quot;Add to Home Screen&quot;. Android: tap ⋮, then &quot;Install app&quot;. You then have one BackStreet Riverside icon for all your apps.</p>
        </section>
      )}
    </main>
  );
}
