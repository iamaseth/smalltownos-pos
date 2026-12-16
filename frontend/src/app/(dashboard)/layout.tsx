'use client';

import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import AppSidebar from '@/components/layout/Sidebar';
import AuthGuard from '@/components/layout/AuthGuard';
import { SidebarProvider, SidebarInset, SidebarTrigger } from '@/components/ui/sidebar';
import StatusBar from '@/components/layout/StatusBar';
import GlobalNotifications from '@/components/layout/GlobalNotifications';
import TitleBar from '@/components/layout/TitleBar';
import TrainingBanner from '@/components/layout/TrainingBanner';
import { usePrinterStatusSync } from '@/hooks/usePrinter';
import { useRegisterAccess } from '@/hooks/useRegisterAccess';
import RegisterLockScreen from '@/components/pos/RegisterLockScreen';
import { useAuthStore } from '@/store/auth';
import { RegisterOperatorProvider } from '@/hooks/register-operator-context';
import { usePosViewStore } from '@/store/pos-view';
import { useEffect, useSyncExternalStore } from 'react';
import { isPhoneLinked } from '@/lib/phone-mode';
import { AppsHomeButton } from '@/components/apps/AppsHomeButton';
import HelpTab from '@/components/help/HelpTab';
import StaffMessagePopup from '@/components/layout/StaffMessagePopup';

// Phones (under 768px) are POS-only: no menu on any page, and only the POS and the
// screens it opens (shift open/close, orders) can be reached. Everything else goes to the POS.
const PHONE_PAGES = ['/pos', '/cash', '/orders'];
const PHONE_LINKED_PAGES = ['/pos', '/orders'];
const PHONE_QUERY = '(max-width: 767px)';
const subscribePhone = (onChange: () => void) => {
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const getPhone = () => window.matchMedia(PHONE_QUERY).matches;
const getServerPhone = () => false;
// Whether this browser came in with the staff phone card only changes on a page load.
const subscribeNever = () => () => {};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const normalizedPath = pathname?.replace(/\/+$/, '') || '/';
  const isPos = normalizedPath === '/pos' || normalizedPath === '/kds';
  const isSettings = normalizedPath === '/settings';
  // Full view: on the POS only (always on phones), hide the left menu, the phone menu bar and the status bar.
  const fullViewSaved = usePosViewStore((s) => s.fullView);
  const loadFullView = usePosViewStore((s) => s.loadFullView);
  useEffect(() => { loadFullView(); }, [loadFullView]);
  const smallScreen = useSyncExternalStore(subscribePhone, getPhone, getServerPhone);
  // A staff phone that came in with the QR card is POS-only on any screen size, and has no
  // shift/cash screen (the server refuses those for phones too).
  const phoneLinked = useSyncExternalStore(subscribeNever, isPhoneLinked, getServerPhone);
  const isPhone = smallScreen || phoneLinked;
  const fullView = isPhone || (normalizedPath === '/pos' && fullViewSaved);
  const router = useRouter();
  const phoneAllowed = (phoneLinked ? PHONE_LINKED_PAGES : PHONE_PAGES).includes(normalizedPath);
  useEffect(() => {
    if (isPhone && !phoneAllowed) router.replace('/pos');
  }, [isPhone, phoneAllowed, router]);
  // The staff PIN covers every page so one unlock lasts the shift until 5 idle minutes.
  // The kitchen display must never lock, or the kitchen loses sight of open tickets.
  const isRegister = normalizedPath !== '/kds';
  const registerAccess = useRegisterAccess(isRegister);
  // Sync printer status early so hardware and WebUSB reconnect before first print.
  usePrinterStatusSync();
  // The signed-in staff member is shown in the POS top bar (PosTopbar), not
  // as a floating badge that covers the order panel.
  const operatorInfo = isRegister && registerAccess.operator
    ? { name: registerAccess.operator.name, switchStaff: registerAccess.lock }
    : null;

  return (
    <AuthGuard>
      <SidebarProvider defaultOpen className="flex h-screen min-h-0 flex-col w-full" style={{ minHeight: 0 }}>
        <TitleBar />
        <TrainingBanner />
        {phoneLinked && <AppsHomeButton />}
        <div className="flex min-h-0 flex-1 w-full overflow-hidden">
          {!fullView && <AppSidebar />}
          <SidebarInset className="h-full min-h-0 overflow-hidden flex flex-col">
            {/* Mobile-only app bar: below md the sidebar renders as a Sheet with
                no opener, so expose the trigger here (Refs #241). */}
            {/* Phones on Shift or Orders: a single way back to the POS instead of the menu. */}
            {isPhone && normalizedPath !== '/pos' && (
              <div className="flex shrink-0 items-center border-b border-border bg-card px-2 py-1.5">
                <Link href="/pos" className="flex h-10 items-center gap-2 rounded-lg px-3 text-base font-semibold hover:bg-muted">
                  <ArrowLeft size={20} /> POS
                </Link>
              </div>
            )}
            {!fullView && <div className="md:hidden flex items-center px-2 py-1.5 border-b border-border bg-card shrink-0">
              <SidebarTrigger className="size-8" aria-label="Open navigation" />
            </div>}
            {!isPos && <GlobalNotifications />}
            <div className={fullView && normalizedPath === '/pos'
              ? 'flex-1 min-h-0 flex flex-col overflow-hidden p-0 sm:p-2'
              : isPos
              ? 'flex-1 min-h-0 flex flex-col overflow-hidden p-4'
              : isSettings
              ? 'flex-1 min-h-0 p-4 overflow-auto md:overflow-hidden min-w-0'
              : 'flex-1 p-4 overflow-auto min-w-0'
            }>
              <RegisterOperatorProvider value={operatorInfo}>{children}</RegisterOperatorProvider>
            </div>
            {!fullView && <StatusBar showUpdateBadge={false} />}
          </SidebarInset>
          {/* On the POS the staff chip lives in the top bar; other pages get a small corner chip. */}
          {isRegister && normalizedPath !== '/pos' && registerAccess.operator && (
            <div className="fixed bottom-10 end-3 z-[90] flex items-center gap-2 rounded-lg border bg-card/95 px-3 py-2 shadow-md">
              <span className="max-w-32 truncate text-xs font-medium">{registerAccess.operator.name}</span>
              <button type="button" onClick={registerAccess.lock}
                className="rounded-md border px-2 py-1 text-xs font-semibold hover:bg-muted"
                aria-label="Log out staff member">
                Log out
              </button>
            </div>
          )}
          <HelpTab />
          {isRegister && <StaffMessagePopup />}
          {isRegister && registerAccess.locked && (
            <RegisterLockScreen error={registerAccess.error} onUnlock={registerAccess.unlock}
              onSignOut={() => useAuthStore.getState().logout()} />
          )}
        </div>
      </SidebarProvider>
    </AuthGuard>
  );
}
