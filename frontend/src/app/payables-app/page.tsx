'use client';

/**
 * BackStreet Riverside Payables on a phone (Ly's). The owner connects the phone once for one person
 * (Settings → Apps and devices), then just their PIN. The server lets this phone reach Payables only.
 * Signed in the normal way (owner on a computer)? It opens straight away.
 * Three tabs: Bills (who we pay), Talent pay (the acts, with their invoice) and Staff pay (wages owed,
 * part payments, advances). Each is checked on the server against its own switch (payables · manage /
 * events · pay / staff · pay).
 */
import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { StaffPayOwed } from '@/components/staff/StaffPayOwed';
import { PAYABLES_GATE, PhoneGate } from '@/components/purchasing/PhoneGate';
import { WhoWePayCard } from '@/components/payables/WhoWePay';
import { TalentPay } from '@/components/payables/TalentPay';

export default function PayablesApp() {
  const [tab, setTab] = useState<'bills' | 'talent' | 'staff'>('bills');
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get('tab');
    if (want === 'staff' || want === 'talent') queueMicrotask(() => setTab(want));
  }, []);
  const tabBtn = (on: boolean) => `h-10 flex-1 rounded-xl text-sm font-semibold ${on ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white'}`;
  return (
    <PhoneGate app={PAYABLES_GATE}>
      {(phone) => (
        <main className="mx-auto max-w-2xl space-y-3 p-3 text-neutral-900">
          <header className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <img src="/apps/payables-192.png" alt="" className="h-9 w-9 rounded-xl" />
              <h1 className="text-xl font-bold">{tab === 'staff' ? 'Staff pay' : tab === 'talent' ? 'Talent pay' : 'Payables'}</h1>
            </div>
            {phone && (
              <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold">
                <Lock size={16} /> Lock
              </button>
            )}
          </header>
          <div className="flex gap-2">
            <button type="button" className={tabBtn(tab === 'bills')} onClick={() => setTab('bills')}>Bills</button>
            <button type="button" className={tabBtn(tab === 'talent')} onClick={() => setTab('talent')}>Talent pay</button>
            <button type="button" className={tabBtn(tab === 'staff')} onClick={() => setTab('staff')}>Staff pay</button>
          </div>
          {tab === 'bills' ? (
            <div className="bg-white rounded-2xl">
              <WhoWePayCard />
            </div>
          ) : tab === 'talent' ? <TalentPay /> : <StaffPayOwed />}
        </main>
      )}
    </PhoneGate>
  );
}
