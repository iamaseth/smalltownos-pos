'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, BarChart3, ClipboardList, Lock, LockOpen, Moon, RefreshCw } from 'lucide-react';
import api from '@/lib/api';

interface ShiftGate {
  required: boolean;
  open: boolean;
  session: { id: number; opened_by_name: string; opened_at: string } | null;
  /** Last night's shift was never closed and it is now morning. */
  overnight?: boolean;
  /** No shift open, and one was closed in the last 8 hours (the day is done). */
  recently_closed?: { id: number; closed_at: string; closed_by_name: string } | null;
}

/** Words on the closed-shift cover, kept together so they are easy to translate later. */
const COPY = {
  reports: 'Reports',
  orders: 'Orders',
  closedTitle: 'The shift is closed',
  someone: 'Someone',
  closedShift: (id: number, at: string) => ` closed shift #${id}${at ? ` at ${at}` : ''}.`,
  noNeed: 'You do not need to open a shift to look at Reports or Orders.',
  confirm: 'Only open a new shift if you are starting work now and will take orders.',
  cancel: 'Cancel',
  yesOpen: 'Yes, open shift',
  startNew: 'Start a new shift…',
  justLooking: 'Just looking? Reports and Orders work without a shift.',
};

/** Server times are UTC "YYYY-MM-DD HH:MM:SS" (or full ISO); show them as the till's local time. */
function localTime(serverTime: string): string {
  const iso = serverTime.includes('T') ? serverTime : `${serverTime.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Reads GET /api/cash-sessions/gate: whether the owner requires an open shift
 * (Settings → Payment methods) and whether one is open. Re-checks every 20
 * seconds and whenever the window regains focus.
 */
export function useShiftGate() {
  const [gate, setGate] = useState<ShiftGate | null>(null);
  const refresh = useCallback(async () => {
    try {
      const { data } = await api.get('/cash-sessions/gate');
      setGate(data as ShiftGate);
    } catch {
      // Unknown state is not "no shift": keep the last known answer and let the
      // server refuse with no_open_shift if a shift really is missing.
    }
  }, []);
  useEffect(() => {
    const first = setTimeout(() => { void refresh(); }, 0);
    const timer = setInterval(() => { void refresh(); }, 20_000);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    return () => { clearTimeout(first); clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [refresh]);
  return { gate, refresh, blocked: !!gate && gate.required && !gate.open };
}

/**
 * No floating tickets: when a shift is required and none is open, cover the
 * menu and cart so nobody can start a ticket. Cashiers get a big Open shift
 * button; waiters are told to ask the cashier.
 */
export function ShiftRequiredOverlay({ canOpenShift, onCheckAgain, recentlyClosed }: {
  canOpenShift: boolean; onCheckAgain: () => void; recentlyClosed?: ShiftGate['recently_closed'];
}) {
  const router = useRouter();
  const [confirmNew, setConfirmNew] = useState(false);
  const lookButtons = (
    <div className="mt-4 grid grid-cols-2 gap-3">
      <button type="button" onClick={() => router.push('/reports')}
        className="inline-flex h-14 items-center justify-center gap-2 rounded-xl bg-blue-700 text-lg font-black text-white hover:bg-blue-800 active:scale-[0.98]">
        <BarChart3 className="size-5" aria-hidden /> {COPY.reports}
      </button>
      <button type="button" onClick={() => router.push('/orders')}
        className="inline-flex h-14 items-center justify-center gap-2 rounded-xl bg-blue-700 text-lg font-black text-white hover:bg-blue-800 active:scale-[0.98]">
        <ClipboardList className="size-5" aria-hidden /> {COPY.orders}
      </button>
    </div>
  );
  // BackStreet: the day was just closed. Looking at reports or orders does not need a shift, so
  // say so and keep "start a new shift" small and behind a confirm.
  if (recentlyClosed) {
    const at = localTime(recentlyClosed.closed_at);
    return (
      <div role="alertdialog" aria-modal="false" aria-labelledby="shift-required-title" data-testid="pos-shift-required"
        className="absolute inset-0 z-30 flex items-center justify-center bg-slate-900/70 p-6 backdrop-blur-[2px]">
        <div className="w-full max-w-md rounded-2xl border-2 border-indigo-500 bg-card p-6 text-center text-foreground shadow-2xl">
          <Moon className="mx-auto size-12 text-indigo-500" aria-hidden />
          <h2 id="shift-required-title" className="mt-3 text-2xl font-black">{COPY.closedTitle}</h2>
          <p className="mt-2 text-base text-muted-foreground">
            <b className="text-foreground">{recentlyClosed.closed_by_name || COPY.someone}</b>{COPY.closedShift(recentlyClosed.id, at)}
            {' '}{COPY.noNeed}
          </p>
          {lookButtons}
          {canOpenShift && (confirmNew ? (
            <div className="mt-5 rounded-xl border-2 border-amber-500 bg-amber-50 p-4 text-amber-950">
              <p className="font-bold">{COPY.confirm}</p>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button type="button" onClick={() => setConfirmNew(false)} className="h-12 rounded-lg border-2 border-amber-600 bg-white font-bold">{COPY.cancel}</button>
                <button type="button" onClick={() => router.push('/cash?go=open')} className="h-12 rounded-lg bg-green-700 font-black text-white">{COPY.yesOpen}</button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirmNew(true)}
              className="mt-5 inline-flex h-11 items-center gap-2 rounded-xl border-2 border-border px-4 text-sm font-semibold hover:bg-muted">
              <LockOpen className="size-4" aria-hidden /> {COPY.startNew}
            </button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div role="alertdialog" aria-modal="false" aria-labelledby="shift-required-title" data-testid="pos-shift-required"
      className="absolute inset-0 z-30 flex items-center justify-center bg-slate-900/70 p-6 backdrop-blur-[2px]">
      <div className="w-full max-w-md rounded-2xl border-2 border-amber-500 bg-card p-6 text-center text-foreground shadow-2xl">
        <Lock className="mx-auto size-12 text-amber-600" aria-hidden />
        <h2 id="shift-required-title" className="mt-3 text-2xl font-black">No shift open</h2>
        <p className="mt-2 text-base text-muted-foreground">
          Every order must belong to a shift. Open the shift and count the float before taking orders or payments.
        </p>
        {canOpenShift ? (
          <button type="button" onClick={() => router.push('/cash?go=open')}
            className="mt-5 inline-flex h-16 w-full items-center justify-center gap-3 rounded-xl bg-green-700 text-xl font-black text-white hover:bg-green-800 active:scale-[0.98]">
            <LockOpen className="size-6" aria-hidden /> Open shift
          </button>
        ) : (
          <p className="mt-5 rounded-xl bg-amber-100 px-4 py-4 text-lg font-bold text-amber-950">Ask the cashier to open the shift.</p>
        )}
        <p className="mt-4 text-sm text-muted-foreground">{COPY.justLooking}</p>
        {lookButtons}
        <button type="button" onClick={onCheckAgain}
          className="mt-3 inline-flex h-11 items-center gap-2 rounded-xl border-2 border-border px-4 text-sm font-semibold hover:bg-muted">
          <RefreshCw className="size-4" aria-hidden /> Check again
        </button>
      </div>
    </div>
  );
}

const SNOOZE_KEY = 'bs_overnight_shift_snooze';
const SNOOZE_MS = 15 * 60 * 1000;

/**
 * BackStreet: last night's shift is still open in the morning. Cover the POS so the day shift
 * does not sell on last night's drawer: a manager closes it on the Cash page first. "Remind me in
 * 15 minutes" lets service go on if no manager is there yet; the cover comes back after that.
 */
export function OvernightShiftOverlay({ gate, canClose }: { gate: ShiftGate | null; canClose: boolean }) {
  const router = useRouter();
  const [snoozedUntil, setSnoozedUntil] = useState<number>(() => {
    try { return Number(localStorage.getItem(SNOOZE_KEY) || 0); } catch { return 0; }
  });
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!gate?.open || !gate.overnight || nowMs < snoozedUntil) return null;
  const who = gate.session?.opened_by_name || 'last night';
  const snooze = () => {
    const until = Date.now() + SNOOZE_MS;
    try { localStorage.setItem(SNOOZE_KEY, String(until)); } catch { /* storage unavailable */ }
    setSnoozedUntil(until);
  };
  return (
    <div role="alertdialog" aria-modal="false" aria-labelledby="overnight-shift-title" data-testid="pos-overnight-shift"
      className="absolute inset-0 z-30 flex items-center justify-center bg-slate-900/70 p-4 backdrop-blur-[2px]">
      <div className="w-full max-w-md rounded-2xl border-2 border-red-500 bg-card p-6 text-center text-foreground shadow-2xl">
        <AlertTriangle className="mx-auto size-12 text-red-600" aria-hidden />
        <h2 id="overnight-shift-title" className="mt-3 text-2xl font-black">Last night&apos;s shift is still open</h2>
        <p className="mt-2 text-base text-muted-foreground">
          <b className="text-foreground">{who}</b>&apos;s shift was never closed. Close it first, then open today&apos;s shift, so last night&apos;s and today&apos;s cash are not mixed.
        </p>
        {canClose ? (
          <button type="button" onClick={() => router.push('/cash')}
            className="mt-5 inline-flex h-16 w-full items-center justify-center gap-3 rounded-xl bg-red-700 text-xl font-black text-white hover:bg-red-800 active:scale-[0.98]">
            <Lock className="size-6" aria-hidden /> Close it now
          </button>
        ) : (
          <p className="mt-5 rounded-xl bg-red-100 px-4 py-4 text-lg font-bold text-red-950">Ask a manager to close it on the Cash page.</p>
        )}
        <button type="button" onClick={snooze}
          className="mt-3 inline-flex h-11 items-center gap-2 rounded-xl border-2 border-border px-4 text-sm font-semibold hover:bg-muted">
          Remind me in 15 minutes
        </button>
      </div>
    </div>
  );
}
