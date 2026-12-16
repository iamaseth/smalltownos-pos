import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Purchasing · BackStreet Riverside',
  manifest: '/purchasing.webmanifest',
  icons: { icon: '/apps/purchasing-192.png', apple: '/apps/purchasing-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Purchasing' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#1c1917',
};

export default function PurchasingLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#e9e9e6] pb-16">{children}<AppsHomeButton /></div>;
}
