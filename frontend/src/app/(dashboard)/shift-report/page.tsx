'use client';

/** BackStreet Riverside — Shift report for managers with "reports · shift" (Office has it under Reports → By shift). */
import { ShiftProfitView } from '@/components/office/ShiftProfit';

export default function ShiftReportPage() {
  return (
    <main className="mx-auto max-w-5xl space-y-3 p-4">
      <h1 className="text-2xl font-bold">Shift report</h1>
      <p className="text-sm text-neutral-600">Morning and evening: what each brings in, what it costs, and what is left.</p>
      <ShiftProfitView />
    </main>
  );
}
