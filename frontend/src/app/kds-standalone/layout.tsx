import type { Metadata } from 'next';
import '../globals.css';
import { KdsHtmlLang } from '@/components/kds/KdsHtmlLang';

export const metadata: Metadata = {
  title: 'Flo KDS - Kitchen Display',
  description: 'Kitchen Display System',
  manifest: '/kitchen.webmanifest',
  icons: { icon: '/apps/kitchen-192.png', apple: '/apps/kitchen-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Kitchen' },
};

export default function KdsStandaloneLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen h-full flex flex-col p-4 bg-muted">
      <KdsHtmlLang />
      {children}
    </div>
  );
}
