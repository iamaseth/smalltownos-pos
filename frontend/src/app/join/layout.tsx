import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'BackStreet Riverside',
  manifest: '/riverside.webmanifest',
  icons: { icon: '/apps/riverside-192.png', apple: '/apps/riverside-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'BackStreet Riverside' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0c4a5e',
};

export default function JoinLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#eef1ef] text-neutral-900">{children}</div>;
}
