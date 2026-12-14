'use client';

/** BackStreet Riverside — Top sellers, one tap from the menu (also a tab in Reports). */
import { TopSellersView } from '@/components/reports/TopSellers';

export default function TopSellersPage() {
  return (
    <main className="print-report mx-auto max-w-5xl p-4 sm:p-6">
      <TopSellersView />
    </main>
  );
}
