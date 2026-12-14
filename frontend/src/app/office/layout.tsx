import type { Metadata, Viewport } from 'next';
import HelpTab from '@/components/help/HelpTab';

export const metadata: Metadata = {
  title: 'Office · BackStreet Riverside',
  manifest: '/office.webmanifest',
  icons: { icon: '/apps/office-192.png', apple: '/apps/office-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Office' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#14532d',
};

export default function OfficeLayout({ children }: { children: React.ReactNode }) {
  return <div className="office-light min-h-[100dvh] bg-[#fafafa] text-[15px] text-neutral-900">{children}<HelpTab /></div>;
}
