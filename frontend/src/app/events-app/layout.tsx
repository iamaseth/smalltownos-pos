import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Events · BackStreet Riverside',
  manifest: '/events.webmanifest',
  icons: { icon: '/apps/events-192.png', apple: '/apps/events-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Events' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#9d174d',
};

export default function EventsAppLayout({ children }: { children: React.ReactNode }) {
  return <div className="office-light min-h-[100dvh] bg-[#f4f4f2] text-[15px] text-neutral-900 pb-16">{children}<AppsHomeButton /></div>;
}
