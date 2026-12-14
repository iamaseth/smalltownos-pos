'use client';

/**
 * BackStreet Riverside Payables on a phone (Ly's). The owner connects the phone once for one person
 * (Settings → Apps and devices), then just their PIN. The server lets this phone reach Payables only.
 * Signed in the normal way (owner on a computer)? It opens straight away.
 * Two tabs: Bills (who we pay) and Payroll, which switches between Staff (wages owed, part payments,
 * advances) and Talent and events (the acts, with their invoice). Each is checked on the server against
 * its own switch (payables · manage / staff · pay / events · pay).
 */
import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { StaffPayOwed } from '@/components/staff/StaffPayOwed';
import { PAYABLES_GATE, PhoneGate } from '@/components/purchasing/PhoneGate';
import { WhoWePayCard } from '@/components/payables/WhoWePay';
import { TalentPay } from '@/components/payables/TalentPay';

export default function PayablesApp() {
  const [tab, setTab] = useState<'bills' | 'payroll'>('bills');
  const [who, setWho] = useState<'staff' | 'talent'>('staff');
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get('tab');
    if (want === 'staff' || want === 'talent') queueMicrotask(() => { setTab('payroll'); setWho(want); });
    else if (want === 'payroll') queueMicrotask(() => setTab('payroll'));
  }, []);
  const tabBtn = (on: boolean) => `h-10 flex-1 rounded-xl text-sm font-semibold ${on ? 'bg-neutral-900 text-white' : 'border border-neutral-300 bg-white'}`;
  return (
    <PhoneGate app={PAYABLES_GATE}>
      {(phone) => (
        <main className="mx-auto max-w-2xl space-y-3 p-3 text-neutral-900">
          <header className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <img src="/apps/payables-192.png" alt="" className="h-9 w-9 rounded-xl" />
              <h1 className="text-xl font-bold">{tab === 'payroll' ? 'Payroll' : 'Payables'}</h1>
            </div>
            {phone && (
              <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold">
                <Lock size={16} /> Lock
              </button>
            )}
          </header>
          <div className="flex gap-2">
            <button type="button" className={tabBtn(tab === 'bills')} onClick={() => setTab('bills')}>Bills</button>
            <button type="button" className={tabBtn(tab === 'payroll')} onClick={() => setTab('payroll')}>Payroll</button>
          </div>
          {tab === 'bills' ? (
            <div className="space-y-3">
              <TalentPay embedded />
              <div className="bg-white rounded-2xl">
                <WhoWePayCard />
              </div>
            </div>
          ) : (
            <>
              <div className="flex rounded-xl border border-neutral-300 bg-white p-1" role="radiogroup" aria-label="Who">
                <button type="button" role="radio" aria-checked={who === 'staff'} onClick={() => setWho('staff')} className={`h-9 flex-1 rounded-lg text-sm font-semibold ${who === 'staff' ? 'bg-neutral-900 text-white' : ''}`}>Staff</button>
                <button type="button" role="radio" aria-checked={who === 'talent'} onClick={() => setWho('talent')} className={`h-9 flex-1 rounded-lg text-sm font-semibold ${who === 'talent' ? 'bg-neutral-900 text-white' : ''}`}>Talent and events</button>
              </div>
              {who === 'talent' ? <TalentPay /> : <StaffPayOwed />}
            </>
          )}
        </main>
      )}
    </PhoneGate>
  );
}
