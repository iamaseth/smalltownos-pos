'use client';

import { WhoWePayCard } from '@/components/payables/WhoWePay';
import { TalentPay } from '@/components/payables/TalentPay';

/** Payables (payables.manage). Starts with Who we pay; bills and the balance view come next. */
export default function PayablesPage() {
  return (
    <div className="p-6 space-y-4">
      <h1 className="text-2xl font-bold">Payables</h1>
      <div className="max-w-2xl"><TalentPay embedded /></div>
      <WhoWePayCard />
    </div>
  );
}
