'use client';

import PrinterStatus from './PrinterStatus';
import PrintCenter from './PrintCenter';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import CustomerSearch from './CustomerSearch';
import { useCartStore } from '@/store/cart';
import { useAuthStore } from '@/store/auth';
import { usePosSettingsStore } from '@/store/pos-settings';
import { Banknote, LayoutGrid, Maximize2, Minimize2, LockOpen, Lock, Menu, ChevronDown, UserRound, LogOut, ArrowUpDown, Image as ImageIcon, Zap, Check, Search, Printer, TrendingUp, Expand, PanelLeft } from 'lucide-react';
import { usePosViewStore } from '@/store/pos-view';
import { useRegisterOperator } from '@/hooks/register-operator-context';
import type { Table } from '@/lib/types';
import { useTranslations } from 'use-intl';
import { SidebarTrigger } from '@/components/ui/sidebar';

interface Props {
  tables: Table[];
  onShowTablePicker: () => void;
  onShowCashMovement: () => void;
  onShowShift: () => void;
  shiftHasOpenSession: boolean;
  shiftLoading: boolean;
  shiftError: string | null;
  canUseShift: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenSearch: () => void;
  canArrange?: boolean;
}

export default function PosTopbar({ tables, onShowTablePicker, onShowCashMovement, onShowShift, shiftHasOpenSession, shiftLoading, shiftError, canUseShift, fullscreen, onToggleFullscreen, onOpenSearch, canArrange = false }: Props) {
  const view = usePosViewStore();
  const cart = useCartStore();
  const [actionsOpen, setActionsOpen] = useState(false);
  const [staffOpen, setStaffOpen] = useState(false);
  const [printerOpen, setPrinterOpen] = useState(false);
  const operator = useRegisterOperator();
  const router = useRouter();
  // BackStreet: shifts open, close and hand over through the Cash Counter screen.
  const openCashScreen = () => router.push(shiftHasOpenSession ? '/cash?go=close' : '/cash?go=open');
  void onShowShift;
  const { currentTenant, user } = useAuthStore();
  const tablesRequired = usePosSettingsStore((s) => s.tablesRequired);
  const t = useTranslations('pos');
  const tDashboard = useTranslations('dashboard');
  const isRestaurant = (currentTenant?.business_type ?? 'restaurant') === 'restaurant';
  const showTableBtn = isRestaurant && cart.orderType === 'dine_in' && tablesRequired;

  return (
    <div className="pos-reference-font relative flex shrink-0 items-center justify-between gap-2 border-b border-[#1e293b] bg-[#0d1527] px-2 py-1 md:gap-3 md:px-3 md:py-1.5 text-slate-100">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {view.fullView ? (
          /* Full view hides the left menu; this brings it back (not on phones, which always use full view). */
          <button type="button" onClick={() => view.setFullView(false)} aria-label="Show menu" title="Show menu"
            data-testid="pos-exit-full-view"
            className="hidden size-10 shrink-0 items-center justify-center rounded-lg border md:flex border-[#1e293b] bg-[#182234] hover:bg-[#243149]">
            <PanelLeft size={20} />
          </button>
        ) : (
          <SidebarTrigger className="hidden size-9 shrink-0 md:inline-flex" aria-label="Show or hide menu" />
        )}
        {operator ? (
          /* Staff signed in by PIN: name chip with Switch staff + shift actions. */
          <div className="relative shrink-0">
            <button type="button" onClick={() => setStaffOpen(v => !v)} aria-expanded={staffOpen}
              aria-label={`Signed in as ${operator.name}. Staff menu`}
              style={{ backgroundColor: '#EAF3DE', borderColor: '#3B6D11', color: '#27500A' }}
              className="flex h-9 max-w-[8rem] items-center gap-1 rounded-lg border px-2 text-sm font-bold md:h-10 md:max-w-64 md:gap-1.5 md:px-3">
              <UserRound size={18} className="hidden shrink-0 md:block" />
              <span className="truncate"><span className="hidden md:inline">Logged in: </span>{operator.name}</span>
              {canUseShift && (shiftHasOpenSession
                ? <Lock size={12} className="hidden shrink-0 md:block" aria-label="Shift open" />
                : <LockOpen size={12} className="hidden shrink-0 text-amber-600 md:block" aria-label="No shift open" />)}
              <ChevronDown size={14} className="shrink-0 opacity-70" />
            </button>
            {staffOpen && <>
              <button type="button" className="fixed inset-0 z-40 cursor-default" aria-label="Close staff menu" onClick={() => setStaffOpen(false)} />
              <div className="absolute start-0 top-full z-50 mt-2 w-56 space-y-1 rounded-xl border border-slate-700 bg-[#111a2e] p-2 shadow-2xl">
                <p className="px-2 pb-1 text-xs text-slate-400">Signed in as <span className="font-semibold text-slate-200">{operator.name}</span></p>
                <button type="button" onClick={() => {
                  setStaffOpen(false);
                  // Unsent items must not pass silently to the next cashier.
                  const unsent = cart.items.length;
                  if (unsent > 0 && !window.confirm(`${unsent} item${unsent > 1 ? 's are' : ' is'} in the cart and not sent yet.\n\nOK = clear the cart and log out\nCancel = stay logged in`)) return;
                  if (unsent > 0) cart.clearCart();
                  operator.switchStaff();
                }}
                  className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700">
                  <LogOut size={16} /> Log out
                </button>
                {canUseShift && <button type="button" disabled={shiftLoading} title={shiftError||undefined}
                  onClick={() => { setStaffOpen(false); openCashScreen(); }}
                  className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700 disabled:opacity-50">
                  {shiftHasOpenSession ? <Lock size={16} /> : <LockOpen size={16} />}
                  {shiftHasOpenSession ? tDashboard('closeShiftSession') : tDashboard('openShift')}
                </button>}
              </div>
            </>}
          </div>
        ) : <>
          <span style={user ? { backgroundColor: '#EAF3DE', borderColor: '#3B6D11', color: '#27500A' } : { backgroundColor: '#FAEEDA', borderColor: '#BA7517', color: '#633806' }}
            className="flex h-9 max-w-[8rem] shrink-0 items-center gap-1 rounded-lg border px-2 text-sm font-bold md:h-10 md:max-w-64 md:gap-1.5 md:px-3">
            {user ? <UserRound size={18} className="hidden shrink-0 md:block" /> : <Lock size={18} className="shrink-0" />}
            <span className="truncate">{user ? <><span className="hidden md:inline">Logged in: </span>{user.name}</> : 'POS locked'}</span>
          </span>
          {canUseShift && <button type="button" disabled={shiftLoading} title={shiftError||undefined} onClick={openCashScreen} className="hidden md:flex items-center gap-2 rounded-lg border border-[#1e293b] bg-[#182234] px-2 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-[#243149] disabled:opacity-50">
          {shiftHasOpenSession ? <Lock size={15} className="text-emerald-400" /> : <LockOpen size={15} className="text-amber-400" />}
          <span>{shiftHasOpenSession ? tDashboard('closeShiftSession') : tDashboard('openShift')}</span>
        </button>}
        </>}
      </div>
      {/* Right side never shrinks, so search and ☰ always stay on screen. */}
      <div className="flex shrink-0 items-center gap-1.5 md:gap-2">
        <button type="button" onClick={onOpenSearch} aria-label="Search menu" data-testid="pos-open-search"
          className="flex size-10 items-center justify-center rounded-lg border border-[#1e293b] bg-[#182234] hover:bg-[#243149]"><Search size={20} /></button>
        <PrintCenter open={printerOpen} onOpenChange={setPrinterOpen} />
        <div className="relative">
        <button type="button" onClick={() => setActionsOpen(v => !v)} aria-expanded={actionsOpen}
          aria-label="Cashier actions" className="flex size-10 items-center justify-center gap-2 rounded-lg border border-[#1e293b] bg-[#182234] text-[11px] font-semibold hover:bg-[#243149] md:size-auto md:px-2 md:py-1.5">
          {/* Phones: just the ☰ icon. */}
          <Menu size={20}/><span className="hidden md:inline">Actions</span><ChevronDown size={13} className="hidden text-slate-400 md:inline" />
        </button>
        {actionsOpen && <>
          <button type="button" className="fixed inset-0 z-40 cursor-default" aria-label="Close cashier actions" onClick={() => setActionsOpen(false)} />
          <div className="absolute end-0 top-full z-50 mt-2 w-80 max-w-[90vw] space-y-2 rounded-xl border border-slate-700 bg-[#111a2e] p-3 shadow-2xl">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Customer</p>
            <CustomerSearch variant="topbar" />
            {showTableBtn && <button type="button" onClick={() => {setActionsOpen(false);onShowTablePicker();}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700">
              <LayoutGrid size={16}/>{cart.tableId ? t('tableLabel',{name:tables.find(table=>table.id===cart.tableId)?.name||cart.tableId}) : t('selectTable')}
            </button>}
            <button type="button" onClick={() => {setActionsOpen(false);onShowCashMovement();}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><Banknote size={16}/>{tDashboard('cashMovement')}</button>
            {canUseShift && <button type="button" disabled={shiftLoading} title={shiftError||undefined} onClick={() => {setActionsOpen(false);openCashScreen();}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700 disabled:opacity-50">
              {shiftHasOpenSession ? <Lock size={16}/> : <LockOpen size={16}/>}
              {shiftHasOpenSession ? tDashboard('closeShiftSession') : tDashboard('openShift')}
            </button>}
            <div className="border-t border-slate-700 pt-2">
              <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-400">Menu view</p>
              {canArrange && <button type="button" onClick={() => {setActionsOpen(false);view.setArranging(true);}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><ArrowUpDown size={16}/>Arrange products</button>}
              <button type="button" onClick={() => {setActionsOpen(false);view.setCatalogView('photo');}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><ImageIcon size={16}/>Photo view{view.catalogView === 'photo' && <Check size={16} className="ms-auto text-emerald-400"/>}</button>
              <button type="button" onClick={() => {setActionsOpen(false);view.setCatalogView('compact');}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><Zap size={16}/>Quick-tap view{view.catalogView === 'compact' && <Check size={16} className="ms-auto text-emerald-400"/>}</button>
              <p className="mb-1 mt-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Menu order</p>
              <button type="button" onClick={() => {setActionsOpen(false);view.setMenuOrder('popular');}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><TrendingUp size={16}/>Popular first{view.menuOrder === 'popular' && <Check size={16} className="ms-auto text-emerald-400"/>}</button>
              <button type="button" onClick={() => {setActionsOpen(false);view.setMenuOrder('manual');}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><ArrowUpDown size={16}/>My order{view.menuOrder === 'manual' && <Check size={16} className="ms-auto text-emerald-400"/>}</button>
            </div>
            <div className="border-t border-slate-700 pt-2"><PrinterStatus /></div>
            <button type="button" onClick={() => {setActionsOpen(false);setPrinterOpen(true);}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700"><Printer size={16}/>Printer settings</button>
            <button type="button" data-testid="pos-toggle-full-view" onClick={() => {setActionsOpen(false);view.setFullView(!view.fullView);}} className="hidden md:flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700">
              {view.fullView ? <PanelLeft size={16}/> : <Expand size={16}/>}
              {view.fullView ? 'Show menu' : 'Full view (hide menu)'}
            </button>
            <button type="button" onClick={() => {setActionsOpen(false);onToggleFullscreen();}} className="flex w-full items-center gap-2 rounded-lg p-2 text-start text-sm hover:bg-slate-700">
              {fullscreen ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
              {fullscreen ? t('exitFullscreen') : t('enterFullscreen')}
            </button>
          </div>
        </>}
        </div>
      </div>
    </div>
  );
}
