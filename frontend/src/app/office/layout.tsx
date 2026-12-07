import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Office · BackStreet',
  manifest: '/office.webmanifest',
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Office' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#14532d',
};

export default function OfficeLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#f1f0ec] text-[17px] text-neutral-950">{children}</div>;
}
