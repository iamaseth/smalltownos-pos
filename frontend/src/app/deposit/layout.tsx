import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = {
  title: 'Bank deposit · BackStreet',
  manifest: '/deposit.webmanifest',
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Deposit' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#1c1917',
};

export default function DepositLayout({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[100dvh] bg-[#e9e9e6]">{children}</div>;
}
