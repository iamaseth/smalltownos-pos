import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import type { Metadata } from 'next';

// BackStreet: the staff phone's own name and icon when it is put on the home screen.
export const metadata: Metadata = {
  title: 'Phone POS · BackStreet Riverside',
  manifest: '/phone.webmanifest',
  icons: { icon: '/apps/phone-192.png', apple: '/apps/phone-180.png' },
  appleWebApp: { capable: true, statusBarStyle: 'default', title: 'Phone POS' },
};

export default function PhoneLayout({ children }: { children: React.ReactNode }) {
  return <>{children}<AppsHomeButton /></>;
}
