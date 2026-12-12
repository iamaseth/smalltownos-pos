'use client';

/**
 * BackStreet Riverside Payables on a phone (Ly's). The owner connects the phone once for one person
 * (Settings → Apps and devices), then just their PIN. The server lets this phone reach Payables only.
 * Signed in the normal way (owner on a computer)? It opens straight away.
 */
import { Lock } from 'lucide-react';
import { PAYABLES_GATE, PhoneGate } from '@/components/purchasing/PhoneGate';
import { WhoWePayCard } from '@/components/payables/WhoWePay';

export default function PayablesApp() {
  return (
    <PhoneGate app={PAYABLES_GATE}>
      {(phone) => (
        <main className="mx-auto max-w-2xl space-y-3 p-3 text-neutral-900">
          <header className="flex items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-2">
              <img src="/apps/payables-192.png" alt="" className="h-9 w-9 rounded-xl" />
              <h1 className="text-xl font-bold">Payables</h1>
            </div>
            {phone && (
              <button type="button" onClick={phone.onLock} className="flex items-center gap-1 rounded-xl border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold">
                <Lock size={16} /> Lock
              </button>
            )}
          </header>
          <div className="bg-white rounded-2xl">
            <WhoWePayCard />
          </div>
        </main>
      )}
    </PhoneGate>
  );
}
