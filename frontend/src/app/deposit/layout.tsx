import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Bank deposit · BackStreet Riverside',
  manifest: '/deposit.webmanifest',
  icons: { icon: '/apps/deposit-192.png', apple: '/apps/deposit-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Deposit' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0A6340',
};

export default function DepositLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#e9e9e6] pb-16">{children}<AppsHomeButton /></div>;
}
