import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Payables · BackStreet Riverside',
  manifest: '/payables.webmanifest',
  icons: { icon: '/apps/payables-192.png', apple: '/apps/payables-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Payables' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#4c1d95',
};

export default function PayablesAppLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#e9e9e6] pb-16">{children}<AppsHomeButton /></div>;
}
