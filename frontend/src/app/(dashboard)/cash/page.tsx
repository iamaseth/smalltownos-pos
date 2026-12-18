'use client';

/**
 * BackStreet Cash — open shift (count the float) and a four-step close:
 * float out, count, cash spent, result. Handover and review views stay for older shifts.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { combinedUsdCents, formatKhr, formatUsdCents } from '@shared/cash-counter';
import { CashCounter, cashCountPayload, cashCountTotals, emptyCashCount, type CashCountValue } from '@/components/cash/CashCounter';
import { ReportOutputButtons } from '@/components/reports/ReportOutputButtons';
import { ShiftOrders } from '@/components/reports/OrderList';
import { printReportReceipt } from '@/lib/printer/shift-report-print';
import { PrintSkippedError } from '@/lib/printer/print-jobs';
import { requestRegisterLock } from '@/hooks/useRegisterAccess';
import { QrCheckSection } from '@/components/pos/ChangePayment';
import type { ShiftReportData } from '@print/shift-report-text';

interface Status {
  rate_khr_per_usd: number;
  standard_float: { usd_cents: number; khr_riel: number };
  pending_count_alert_hours: number;
  can_resolve: boolean;
  can_close?: boolean;
  my_name?: string;
  open_session: {
    id: number; opened_by_name: string; opened_at: string; is_mine: boolean;
    opening_float: { usd_cents: number; khr_riel: number };
  } | null;
  pending_counts: { id: number; opened_by: string; opened_by_name: string; cutoff_at: string }[];
  awaiting_incoming: {
    id: number; from_session_id: number; cutoff_at: string; from_cashier: string; passed_to?: string | null;
    pass_note?: string | null;
    tickets: { order_id: number; order_number: string; table_label: string | null; total: number; balance: number; items?: TicketItem[] }[];
  }[];
  owner_review?: OwnerReviewEntry[];
}

interface TicketItem { name: string; quantity: number }
interface OwnerReviewEntry {
  order_id: number; order_number: string; table_label: string | null; balance: number; note: string;
  source: 'close' | 'disputed'; sent_by_name: string | null; approved_by_name: string | null; sent_at: string;
}

/** Server times are UTC ("2026-12-04 10:19:46"); show them in the restaurant's local time. */
function localTime(ts: string | null | undefined): string {
  if (!ts) return '';
  const d = new Date(String(ts).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(ts)) ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function ticketLabel(t: { table_label?: string | null; order_number: string }): string {
  const short = '#' + (String(t.order_number).split('-').pop() || t.order_number);
  return t.table_label ? `${t.table_label} · ${short}` : short;
}

/** One open ticket, big enough to read everything on it before deciding. */
function TicketCard({ t, children, tone = 'default' }: {
  t: { order_number: string; table_label?: string | null; balance: number; items?: TicketItem[]; original_user_name?: string | null; created_at?: string; duplicate_of?: string | null };
  children?: React.ReactNode;
  tone?: 'default' | 'warn' | 'muted';
}) {
  return (
    <div data-testid="ticket-card" className={'flex flex-col rounded-xl border-2 p-3 ' + (tone === 'warn' ? 'border-orange-400 bg-orange-50 dark:bg-orange-950/50' : tone === 'muted' ? 'border-slate-300 bg-slate-50 dark:bg-slate-950/50 opacity-80' : 'border-slate-300 bg-white dark:bg-slate-900')}>
      <div className="flex flex-wrap items-start justify-between gap-x-3">
        <div className="min-w-0">
          <div className="text-xl font-black">{ticketLabel(t)}</div>
          <div className="text-sm text-muted-foreground">
            {t.original_user_name ? <>by {t.original_user_name}</> : null}
            {t.created_at ? <> · {localTime(t.created_at)}</> : null}
          </div>
        </div>
        <div className="text-2xl font-black tabular-nums">{formatUsdCents(Math.round(Number(t.balance || 0) * 100))}</div>
      </div>
      {t.items && t.items.length > 0 && (
        <ul className="mt-2 space-y-0.5 border-t pt-2 text-base">
          {t.items.map((i, n) => <li key={n}><b className="tabular-nums">{i.quantity}×</b> {i.name}</li>)}
        </ul>
      )}
      {t.duplicate_of && (
        <p className="mt-2 rounded-lg bg-orange-100 dark:bg-orange-900/50 px-3 py-2 text-sm font-bold text-orange-900 dark:text-orange-300">
          Looks like a duplicate of #{String(t.duplicate_of).split('-').pop()}: the same items were paid on that order.
        </p>
      )}
      <div className="mt-auto">{children}</div>
    </div>
  );
}

interface Reconciliation {
  id: number;
  status: string;
  expected: { usd_cents: number; khr_riel: number; combined_usd_cents: number; untracked_cash_lines: number } | null;
  actual: { usd_cents: number; khr_riel: number } | null;
  variance: { usd_cents: number; khr_riel: number; combined_usd_cents: number } | null;
  float_retained: { usd_cents: number; khr_riel: number } | null;
  envelope: { usd_cents: number; khr_riel: number } | null;
}

type View =
  | { name: 'home' }
  | { name: 'open' }
  | { name: 'close'; sessionId: number }
  | { name: 'receive'; handoverId: number; fromCashier: string }
  | { name: 'takings'; sessionId: number; cashier: string }
  | { name: 'result'; sessionId: number; reconciliation: Reconciliation; needsExplanation: boolean }
  | { name: 'receipt' }
  | { name: 'review' };

function errorText(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: { error?: string } } })?.response?.data;
  return data?.error || fallback;
}

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function BigButton({ children, onClick, tone = 'default', disabled }: {
  children: React.ReactNode; onClick: () => void; tone?: 'default' | 'primary' | 'warning'; disabled?: boolean;
}) {
  const tones = {
    default: 'border bg-card text-foreground',
    primary: 'bg-emerald-600 text-white',
    warning: 'bg-orange-500 text-white',
  };
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className={`w-full rounded-xl px-5 py-4 text-left text-base font-semibold disabled:opacity-50 ${tones[tone]}`}>
      {children}
    </button>
  );
}

function Money({ usd, khr }: { usd: number; khr: number }) {
  return (
    <span className="tabular-nums">
      <span className="text-emerald-700 dark:text-emerald-300">{formatUsdCents(usd)}</span>
      {' · '}
      <span className="text-orange-600 dark:text-orange-300">{formatKhr(khr)}</span>
    </span>
  );
}

/** Photo capture with safe retry: the same idempotency key is reused until the upload succeeds. */
function PhotoCapture({ kind, sessionId, onUploaded, label }: {
  kind: 'envelope' | 'purchase_receipt'; sessionId?: number | null; onUploaded: (mediaId: number) => void; label: string;
}) {
  const [state, setState] = useState<'idle' | 'uploading' | 'done' | 'failed'>('idle');
  const [pending, setPending] = useState<{ data: string; key: string } | null>(null);
  const upload = async (payload: { data: string; key: string }) => {
    setState('uploading');
    try {
      const res = await api.post('/cash-handover/media', { kind, data: payload.data, session_id: sessionId ?? null },
        { headers: { 'Idempotency-Key': payload.key } });
      setState('done');
      setPending(null);
      onUploaded(res.data.media.id);
    } catch (error) {
      setState('failed');
      toast.error(errorText(error, 'Upload failed — tap Retry'));
    }
  };
  return (
    <div className="space-y-2 rounded-xl border p-4">
      <div className="text-sm font-semibold">{label}</div>
      <input type="file" accept="image/*" capture="environment" className="block w-full text-sm"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const payload = { data: await readFileAsDataUrl(file), key: newKey() };
          setPending(payload);
          await upload(payload);
        }} />
      <div className="text-sm">
        {state === 'uploading' && <span className="text-muted-foreground">Uploading…</span>}
        {state === 'done' && <span className="text-emerald-700 dark:text-emerald-300">Photo saved ✓</span>}
        {state === 'failed' && pending && (
          <button type="button" className="rounded-lg bg-orange-500 px-3 py-1 text-white" onClick={() => upload(pending)}>Retry upload</button>
        )}
      </div>
    </div>
  );
}

export default function CashPage() {
  const router = useRouter();
  const [status, setStatus] = useState<Status | null>(null);
  const [view, setView] = useState<View>({ name: 'home' });
  const [count, setCount] = useState<CashCountValue>(emptyCashCount());
  const [explanation, setExplanation] = useState('');
  const [disputes, setDisputes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [openStep, setOpenStep] = useState<'bills' | 'float'>('bills');
  const rate = status?.rate_khr_per_usd ?? 4100;

  const load = useCallback(async () => {
    try {
      const res = await api.get('/cash-handover/status');
      setStatus(res.data);
    } catch (error) {
      toast.error(errorText(error, 'Could not load cash status'));
    }
  }, []);
  const [fromPos, setFromPos] = useState(false);
  // Where to go after opening, receiving or closing: back to Reports when that is where the user came from.
  const [returnTo, setReturnTo] = useState('/pos');
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const entry = params.get('go');
    api.get('/cash-handover/status')
      .then((res) => {
        if (!active) return;
        if (params.get('from') === 'reports') setReturnTo('/reports');
        const st = res.data as Status;
        setStatus(st);
        const s = st.open_session;
        if (entry === 'open' && !s && st.awaiting_incoming.length === 0) {
          setFromPos(true);
          setView({ name: 'open' });
        } else if (entry === 'open' && !s && st.awaiting_incoming.length > 0) {
          const h = st.awaiting_incoming[0];
          setFromPos(true);
          setOpenStep(h.tickets.length > 0 ? 'bills' : 'float');
          setView({ name: 'receive', handoverId: h.id, fromCashier: h.from_cashier });
        } else if (entry === 'close' && s && (s.is_mine || st.can_resolve || st.can_close)) {
          setFromPos(true);
          setView({ name: 'close', sessionId: s.id });
        }
      })
      .catch((error) => toast.error(errorText(error, 'Could not load cash status')));
    return () => { active = false; };
  }, []);

  const go = (next: View) => {
    setCount(emptyCashCount());
    setExplanation('');
    setDisputes({});
    setView(next);
  };

  const submit = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };

  const countIsEmpty = cashCountTotals(count, rate).combined === 0;

  /* ── views ──────────────────────────────────────────────────────────── */

  if (!status) return <div className="p-6 text-muted-foreground">Loading cash…</div>;

  const header = (title: string) => (
    <div className="mb-4 flex items-center justify-between">
      <h1 className="text-xl font-bold">{title}</h1>
      {view.name !== 'home' && (
        <button type="button" className="text-sm text-muted-foreground underline"
          onClick={() => { if (fromPos) { router.push(returnTo); return; } go({ name: 'home' }); void load(); }}>Back</button>
      )}
    </div>
  );

  let body: React.ReactNode = null;

  if (view.name === 'home') {
    const s = status.open_session;
    const myPending = status.pending_counts;
    body = (
      <div className="space-y-3">
        {header('Cash')}
        {s ? (
          <div className="space-y-3 rounded-xl border p-4 text-sm">
            <div>Shift open: <b>{s.opened_by_name}</b> since {localTime(s.opened_at)}</div>
            <div>
              <div className="mb-1 text-xs font-semibold text-muted-foreground">X-report (shift so far — does not close it)</div>
              <ReportOutputButtons target={{ kind: 'shift', sessionId: s.id }} size="sm" />
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">No shift open</div>
        )}
        {!s && status.awaiting_incoming.map((h) => (
          <BigButton key={h.id} tone="primary" onClick={() => { setOpenStep(h.tickets.length > 0 ? 'bills' : 'float'); go({ name: 'receive', handoverId: h.id, fromCashier: h.from_cashier }); }}>
            Open shift{h.tickets.length > 0 ? ` (${h.tickets.length} bills from ${h.from_cashier}${h.passed_to ? ` for ${h.passed_to}` : ''})` : ` after ${h.from_cashier}`}
          </BigButton>
        ))}
        {!s && status.awaiting_incoming.length === 0 && (
          <BigButton tone="primary" onClick={() => go({ name: 'open' })}>Open shift — count the float</BigButton>
        )}
        {s && <BigButton tone="primary" onClick={() => router.push('/pos')}>Go to POS</BigButton>}
        {s && (
          <details className="rounded-xl border p-4">
            <summary className="cursor-pointer text-base font-semibold">This shift&apos;s tables and orders</summary>
            <div className="mt-3"><ShiftOrders sessionId={s.id} /></div>
          </details>
        )}
        {s && (s.is_mine || status.can_resolve || status.can_close) && (
          <BigButton onClick={() => go({ name: 'close', sessionId: s.id })}>Close shift</BigButton>
        )}
        {(status.owner_review?.length ?? 0) > 0 && (
          <section data-testid="owner-review" className="space-y-2 rounded-xl border-2 border-red-300 bg-red-50 dark:bg-red-950/50 p-4">
            <h2 className="text-lg font-black text-red-900 dark:text-red-300">Owner to resolve · {status.owner_review!.length}</h2>
            <p className="text-sm text-red-900 dark:text-red-300">Open bills staff could not sort out. Pay or void them in Orders; they drop off this list by themselves.</p>
            {status.owner_review!.map((e) => (
              <div key={e.order_id} className="rounded-lg border bg-white dark:bg-slate-900 p-3 text-sm">
                <div className="flex justify-between gap-2 text-base font-bold">
                  <span>{ticketLabel(e)}</span><span className="tabular-nums">{formatUsdCents(Math.round(Number(e.balance || 0) * 100))}</span>
                </div>
                <p className="mt-1">{e.note}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {e.source === 'disputed' ? 'Not accepted at handover' : 'Sent at shift close'}
                  {e.sent_by_name ? ` by ${e.sent_by_name}` : ''}{e.approved_by_name ? ` · approved by ${e.approved_by_name}` : ''} · {localTime(e.sent_at)}
                </p>
                <button type="button" onClick={() => router.push('/orders?search=' + encodeURIComponent(String(e.order_number)))}
                  className="mt-2 w-full rounded-lg border-2 border-red-700 px-3 py-2 text-sm font-bold text-red-800 dark:text-red-300">Open in Orders</button>
              </div>
            ))}
          </section>
        )}
        {myPending.length > 0 && (
          <div className="space-y-2 pt-2">
            <div className="text-sm font-semibold">Takings still to count</div>
            {myPending.map((p) => (
              <BigButton key={p.id} tone="warning" onClick={() => go({ name: 'takings', sessionId: p.id, cashier: p.opened_by_name })}>
                {p.opened_by_name} — handed over {p.cutoff_at}
              </BigButton>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (view.name === 'open') {
    const openTotals = cashCountTotals(count, rate);
    const floatText = `${formatUsdCents(openTotals.usd)} + ${formatKhr(openTotals.khr)}`;
    body = (
      <div className="mx-auto w-full max-w-xl space-y-4">
        {header('Open shift')}
        <StepDots steps={['Float', 'POS']} current={0} />
        <h2 className="text-2xl font-bold">Count the float</h2>
        <p className="text-base text-muted-foreground">Count the money in the drawer. Use − if you tap too many.</p>
        <div className="rounded-xl border border-emerald-300 bg-card p-3">
          <CashCounter value={count} onChange={setCount} rate={rate} />
        </div>
        <BigButton tone="primary" disabled={busy || countIsEmpty} onClick={() => submit(async () => {
          try {
            await api.post('/cash-handover/open', { count: cashCountPayload(count), device: 'pos' });
            toast.success(`Shift opened with ${floatText}`);
            router.push(returnTo);
          } catch (error) { toast.error(errorText(error, 'Could not open shift')); }
        })}>{countIsEmpty ? 'Count the float first' : `Start with ${floatText}: go to POS`}</BigButton>
      </div>
    );
  }

  if (view.name === 'receive') {
    const incoming = status.awaiting_incoming.find((h) => h.id === view.handoverId);
    const tickets = incoming?.tickets ?? [];
    const passNote = incoming?.pass_note ?? null;
    const disputedOrders = Object.entries(disputes).map(([orderId, reason]) => ({ order_id: Number(orderId), reason: reason.trim() }));
    const steps = tickets.length > 0 ? ['Open bills', 'Float', 'POS'] : ['Float', 'POS'];
    const step = tickets.length > 0 && openStep === 'bills' ? 'bills' : 'float';
    const owed = tickets.reduce((sum, t) => sum + Number(t.balance || 0), 0);
    const openTotals = cashCountTotals(count, rate);
    body = (
      <div className={'mx-auto w-full space-y-4 ' + (step === 'bills' ? 'max-w-3xl' : 'max-w-xl')}>
        {header('Open shift')}
        <StepDots steps={steps} current={step === 'bills' ? 0 : steps.length - 2} />
        {step === 'bills' && (
          <>
            <h2 className="text-2xl font-bold">Take these open bills?</h2>
            <p className="text-base text-muted-foreground">From {view.fromCashier} · {tickets.length} bill{tickets.length > 1 ? 's' : ''} · {formatUsdCents(Math.round(owed * 100))}</p>
            {passNote && (
              <p data-testid="pass-note" className="rounded-xl border-2 border-sky-300 bg-sky-50 dark:bg-sky-950/50 px-4 py-3 text-base"><b>{view.fromCashier}&apos;s note:</b> {passNote}</p>
            )}
            <div data-testid="receive-ticket-grid" className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
              {tickets.map((ticket) => {
                const disputed = disputes[ticket.order_id] !== undefined;
                return (
                  <TicketCard key={ticket.order_id} t={ticket} tone={disputed ? 'warn' : 'default'}>
                    {disputed ? (
                      <div className="mt-3 space-y-2">
                        <p className="text-sm font-bold text-orange-900 dark:text-orange-300">Not taking this one: it goes to the owner to sort out.</p>
                        <input value={disputes[ticket.order_id]} onChange={(e) => setDisputes((d) => ({ ...d, [ticket.order_id]: e.target.value }))}
                          aria-label="Why not" placeholder="Why? e.g. already paid, not my table"
                          className="w-full rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base" />
                        <button type="button" onClick={() => setDisputes((d) => { const n = { ...d }; delete n[ticket.order_id]; return n; })}
                          className="w-full rounded-lg border-2 px-3 py-2 text-sm font-bold">Take it after all</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setDisputes((d) => ({ ...d, [ticket.order_id]: '' }))}
                        className="mt-3 w-full rounded-lg border-2 border-orange-500 px-3 py-2 text-sm font-bold text-orange-800 dark:text-orange-300">Not right: don&apos;t take it</button>
                    )}
                  </TicketCard>
                );
              })}
            </div>
            <BigButton tone="primary" disabled={Object.values(disputes).some((r) => !r.trim())} onClick={() => {
              setOpenStep('float');
              if (disputedOrders.length) toast(`${disputedOrders.length} bill${disputedOrders.length > 1 ? 's' : ''} will go to the owner.`, { icon: '⚠️' });
            }}>{disputedOrders.length === 0 ? 'Yes, I take them all' : `Take ${tickets.length - disputedOrders.length}, send ${disputedOrders.length} to the owner`}</BigButton>
            {Object.values(disputes).some((r) => !r.trim()) && <p className="text-center text-sm font-semibold text-orange-800 dark:text-orange-300">Write why for each bill you don&apos;t take.</p>}
          </>
        )}
        {step === 'float' && (
          <>
            <h2 className="text-2xl font-bold">Count the float</h2>
            <p className="text-base text-muted-foreground">Count the money {view.fromCashier} left in the drawer.</p>
            {disputedOrders.length > 0 && <p className="rounded-lg bg-orange-50 dark:bg-orange-950/50 px-3 py-2 text-sm font-semibold text-orange-800 dark:text-orange-300">{disputedOrders.length} bill{disputedOrders.length > 1 ? 's' : ''} you didn&apos;t take will go to the owner.</p>}
            <div className="rounded-xl border border-emerald-300 bg-card p-3">
              <CashCounter value={count} onChange={setCount} rate={rate} title="Float" />
            </div>
            <BigButton tone="primary" disabled={busy || countIsEmpty} onClick={() => submit(async () => {
              try {
                const res = await api.post(`/cash-handover/handovers/${view.handoverId}/receive`, {
                  count: cashCountPayload(count), device: 'pos', disputed_orders: disputedOrders,
                });
                const h = res.data.handover;
                if (h.status === 'flagged') {
                  toast(`Float is different from ${view.fromCashier}: ${formatUsdCents(h.diff.usd_cents)} · ${formatKhr(h.diff.khr_riel)}. The manager will check.`, { icon: '⚠️', duration: 8000 });
                } else {
                  toast.success('Float OK. Shift open.');
                }
                router.push(returnTo);
              } catch (error) { toast.error(errorText(error, 'Could not open the shift')); }
            })}>{countIsEmpty ? 'Count the float first' : `Start with ${formatUsdCents(openTotals.usd)} + ${formatKhr(openTotals.khr)}: go to POS`}</BigButton>
            {tickets.length > 0 && <button type="button" className="text-sm underline" onClick={() => setOpenStep('bills')}>Back</button>}
          </>
        )}
      </div>
    );
  }

  if (view.name === 'close' && status.open_session) {
    body = (
      <SimpleClose header={header} sessionId={view.sessionId} rate={rate} openingFloat={status.open_session.opening_float}
        openedBy={status.open_session.opened_by_name} openedAt={status.open_session.opened_at} closingAs={status.my_name || ''}
        onClosed={() => { if (fromPos) { router.push(returnTo); return; } go({ name: 'home' }); void load(); }} />
    );
  }

  if (view.name === 'takings') {
    body = (
      <div className="mx-auto w-full max-w-xl space-y-4">
        {header(`Count takings — ${view.cashier}`)}
        <p className="text-sm text-muted-foreground">
          Count first. The expected amount is shown after you submit.
        </p>
        <div className="rounded-xl border border-emerald-300 bg-card p-3">
          <CashCounter value={count} onChange={setCount} rate={rate} title="Takings in the bag" />
        </div>
        <textarea value={explanation} onChange={(e) => setExplanation(e.target.value)} rows={2} placeholder="Explanation (if the cash is short or over)"
          className="w-full rounded-xl border px-4 py-3 text-sm" />
        <BigButton tone="primary" disabled={busy || countIsEmpty} onClick={() => submit(async () => {
          try {
            const res = await api.post(`/cash-handover/sessions/${view.sessionId}/takings-count`, { count: cashCountPayload(count), explanation, device: 'phone' });
            setView({ name: 'result', sessionId: view.sessionId, reconciliation: res.data.reconciliation, needsExplanation: res.data.needs_explanation });
            await load();
          } catch (error) { toast.error(errorText(error, 'Could not submit the count')); }
        })}>Submit count</BigButton>
      </div>
    );
  }

  if (view.name === 'result') {
    const r = view.reconciliation;
    const balanced = r.status === 'balanced';
    body = (
      <div className="space-y-4">
        {header('Cash result')}
        <div className={`rounded-xl border p-4 ${balanced ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-950/50' : 'border-red-300 bg-red-50 dark:bg-red-950/50'}`}>
          <div className="text-lg font-bold">{balanced ? 'Balanced ✓' : 'Difference — manager review needed'}</div>
          {r.expected && <div className="mt-2 text-sm">Expected: <Money usd={r.expected.usd_cents} khr={r.expected.khr_riel} /></div>}
          {r.actual && <div className="text-sm">Counted: <Money usd={r.actual.usd_cents} khr={r.actual.khr_riel} /></div>}
          {r.variance && <div className="text-sm font-semibold">Difference: <Money usd={r.variance.usd_cents} khr={r.variance.khr_riel} /></div>}
          {r.expected && r.expected.untracked_cash_lines > 0 && (
            <div className="mt-2 text-xs text-muted-foreground">{r.expected.untracked_cash_lines} older cash payment(s) had no USD/KHR split and were counted as USD.</div>
          )}
          {r.envelope && <div className="mt-2 text-sm">Envelope: <Money usd={r.envelope.usd_cents} khr={r.envelope.khr_riel} /></div>}
        </div>
        {view.needsExplanation && (
          <div className="space-y-2">
            <textarea value={explanation} onChange={(e) => setExplanation(e.target.value)} rows={2} placeholder="Please explain the difference"
              className="w-full rounded-xl border px-4 py-3 text-sm" />
            <BigButton disabled={busy || !explanation.trim()} onClick={() => submit(async () => {
              try {
                await api.post(`/cash-handover/reconciliations/${r.id}/notes`, { kind: 'cashier_explanation', body: explanation });
                toast.success('Explanation saved');
                setView({ ...view, needsExplanation: false });
              } catch (error) { toast.error(errorText(error, 'Could not save explanation')); }
            })}>Save explanation</BigButton>
          </div>
        )}
        <PhotoCapture kind="envelope" sessionId={view.sessionId} label="Photograph the sealed envelope"
          onUploaded={async (mediaId) => {
            try {
              await api.post(`/cash-handover/sessions/${view.sessionId}/envelope`, {
                usd_cents: r.envelope?.usd_cents ?? 0, khr_riel: r.envelope?.khr_riel ?? 0, media_id: mediaId,
              });
            } catch (error) { toast.error(errorText(error, 'Photo saved but not attached — try again')); }
          }} />
        <BigButton onClick={() => { go({ name: 'home' }); void load(); }}>Done</BigButton>
      </div>
    );
  }

  if (view.name === 'receipt') body = <ReceiptView header={header} onDone={() => go({ name: 'home' })} />;
  if (view.name === 'review') body = <ReviewView header={header} />;

  return <div className="mx-auto w-full max-w-none p-3 pb-24">{body}</div>;
}

interface OpenTicket {
  order_id: number; order_number: string; table_label: string | null; balance: number;
  all_free?: number; original_user_name?: string | null; created_at?: string;
  items?: TicketItem[]; duplicate_of?: string | null;
}
interface SpentItem { id: number; reason: string | null; amount_cents: number; amount_khr_riel: number; media_id: number | null }

interface ClosePreview {
  rate_khr_per_usd: number;
  opening_float_usd_cents: number;
  cash_sales_usd_cents: number;
  cash_spent_usd_cents: number;
  should_have_usd_cents: number;
  counted_usd_cents: number;
  difference_usd_cents: number;
  matches: boolean;
  tolerance_usd_cents: number;
  non_cash_payments: { method: string; total_cents: number }[];
  untracked_cash_lines: number;
}

function StepDots({ steps, current }: { steps: string[]; current: number }) {
  return (
    <div className="mb-4">
      <p className="mb-1 text-sm font-semibold text-muted-foreground">Step {current + 1} of {steps.length}</p>
      <ol className="grid gap-1 text-center text-xs" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
        {steps.map((label, i) => (
          <li key={label} className={`rounded-lg px-1 py-2 ${i === current ? 'bg-emerald-600 font-semibold text-white' : i < current ? 'bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300' : 'bg-muted text-muted-foreground'}`}>
            {i + 1}. {label}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: 'minus' }) {
  return (
    <div className={'flex justify-between gap-2 border-b py-1.5 text-sm last:border-0 ' + (strong ? 'font-bold' : '')}>
      <span>{label}</span><span className={'tabular-nums ' + (tone === 'minus' ? 'text-red-600 dark:text-red-300' : '')}>{value}</span>
    </div>
  );
}

function signedUsd(cents: number): string {
  return cents > 0 ? `+${formatUsdCents(cents)}` : formatUsdCents(cents);
}

function CloseLine({ n, label, hint, value, tone, children }: {
  n: number; label: string; hint?: string; value: string; tone?: 'minus' | 'good' | 'bad'; children?: React.ReactNode;
}) {
  const color = tone === 'minus' || tone === 'bad' ? 'text-red-600 dark:text-red-300' : tone === 'good' ? 'text-emerald-700 dark:text-emerald-300' : '';
  return (
    <div className="flex items-center gap-3 border-b px-4 py-3 last:border-0">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-slate-800 text-sm font-bold text-white">{n}</span>
      <span className="text-lg font-bold">{label}{hint && <span className="ms-2 text-sm font-normal text-muted-foreground">{hint}</span>}</span>
      <span className={'ms-auto text-2xl font-extrabold tabular-nums ' + color}>{value}</span>
      {children}
    </div>
  );
}

type PhonePhoto = { id: number; created_at: string };

/** Phone upload QR link and the phone photos still waiting for details. */
function usePhoneReceipts(sessionId: number) {
  const [qr, setQr] = useState<string | null>(null);
  const [photos, setPhotos] = useState<PhonePhoto[]>([]);
  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  /** Photos whose file could not be loaded (gone or broken): they can only be deleted. */
  const [broken, setBroken] = useState<Record<number, boolean>>({});

  useEffect(() => {
    let active = true;
    const makeLink = () => api.post(`/cash-handover/sessions/${sessionId}/phone-upload-link`, { origin: window.location.origin })
      .then(({ data }) => { if (active) setQr(data.qr); })
      .catch(() => { if (active) setQr(null); });
    void makeLink();
    const renew = window.setInterval(makeLink, 25 * 60 * 1000);
    return () => { active = false; window.clearInterval(renew); };
  }, [sessionId]);

  useEffect(() => {
    let active = true;
    const poll = () => api.get(`/cash-handover/sessions/${sessionId}/phone-receipts`)
      .then(({ data }) => { if (active) setPhotos(data.photos || []); })
      .catch(() => {});
    void poll();
    const timer = window.setInterval(poll, 4000);
    return () => { active = false; window.clearInterval(timer); };
  }, [sessionId]);

  useEffect(() => {
    for (const photo of photos) {
      if (thumbs[photo.id] || broken[photo.id]) continue;
      api.get(`/cash-handover/media/${photo.id}`, { responseType: 'blob' })
        .then(({ data }) => {
          const reader = new FileReader();
          reader.onload = () => setThumbs((t) => ({ ...t, [photo.id]: String(reader.result) }));
          reader.readAsDataURL(data as Blob);
        })
        .catch(() => setBroken((b) => ({ ...b, [photo.id]: true })));
    }
  }, [photos, thumbs, broken]);

  const used = (id: number) => setPhotos((p) => p.filter((x) => x.id !== id));
  const dismiss = async (id: number) => {
    try {
      await api.post(`/cash-handover/sessions/${sessionId}/phone-receipts/${id}/dismiss`);
      used(id);
    } catch (error) { toast.error(errorText(error, 'Could not remove the photo')); }
  };
  return { qr, photos, thumbs, broken, used, dismiss };
}

/** Add payout window: 1. receipt photo, 2. what for, 3. how much. */
function AddPayoutModal({ sessionId, phone, onSaved, onClose }: {
  sessionId: number;
  phone: ReturnType<typeof usePhoneReceipts>;
  onSaved: (item: SpentItem) => void;
  onClose: () => void;
}) {
  const [taken, setTaken] = useState<{ id: number; src: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [what, setWhat] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [saving, setSaving] = useState(false);

  const waiting = phone.photos[0];
  const photo = taken ? { ...taken, fromPhone: false }
    : waiting ? { id: waiting.id, src: phone.thumbs[waiting.id] ?? null, fromPhone: true } : null;

  const takePhoto = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const data = await readFileAsDataUrl(file);
      const res = await api.post('/cash-handover/media', { kind: 'purchase_receipt', data, session_id: sessionId },
        { headers: { 'Idempotency-Key': newKey() } });
      setTaken({ id: res.data.media.id, src: data });
    } catch (error) {
      toast.error(errorText(error, 'Photo upload failed, try again'));
    } finally { setUploading(false); }
  };

  const removePhoto = async () => {
    if (photo?.fromPhone) await phone.dismiss(photo.id);
    else setTaken(null);
  };

  const value = Number.parseFloat(amount) || 0;
  const save = async () => {
    if (!what.trim() || value <= 0) { toast.error('Add what it was for and the amount'); return; }
    setSaving(true);
    try {
      const res = await api.post('/cash-handover/sessions/' + sessionId + '/cash-spent', {
        currency,
        amount_minor: currency === 'USD' ? Math.round(value * 100) : Math.round(value),
        what: what.trim().slice(0, 120),
        media_id: photo?.id ?? null,
      });
      if (photo?.fromPhone) phone.used(photo.id);
      onSaved(res.data.item);
    } catch (error) {
      toast.error(errorText(error, 'Could not add cash payout'));
    } finally { setSaving(false); }
  };

  const bigChoice = 'flex cursor-pointer flex-col items-center gap-1 rounded-xl border-2 p-4 text-base font-bold hover:bg-muted';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Add something paid">
      <div className="w-full max-w-md space-y-4 rounded-2xl bg-card p-5 shadow-xl">
        <h2 className="text-2xl font-bold">Add something paid from the drawer</h2>
        <div>
          <p className="mb-1 text-sm font-semibold text-muted-foreground">1. Receipt photo</p>
          {photo ? (
            <div className="flex items-center gap-3 rounded-xl border-2 border-emerald-300 p-2">
              {photo.src ? <img src={photo.src} alt="Receipt" className="size-16 rounded-lg object-cover" /> : <div className="size-16 rounded-lg bg-muted" />}
              <span className="flex-1 font-semibold text-emerald-800 dark:text-emerald-300">{photo.fromPhone ? 'Photo from phone' : 'Photo added'}</span>
              <button type="button" onClick={removePhoto} aria-label="Remove photo" className="rounded-lg px-3 py-2 text-red-600 dark:text-red-300 hover:bg-red-50 dark:bg-red-950/50">✕</button>
            </div>
          ) : showQr ? (
            <div className="flex items-center gap-3 rounded-xl bg-muted p-3">
              {phone.qr ? <img src={phone.qr} alt="QR code to send a receipt photo from a phone" className="size-28 shrink-0 rounded-lg bg-white p-1" /> : <div className="size-28 shrink-0 rounded-lg bg-background" />}
              <div className="text-sm"><p className="text-base font-bold">Scan with your phone</p><p className="text-muted-foreground">Take the photo. It appears here.</p>
                <button type="button" className="mt-2 underline" onClick={() => setShowQr(false)}>Back</button></div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <label className={bigChoice}>
                <span className="text-3xl" aria-hidden="true">📷</span>{uploading ? 'Uploading…' : 'Take photo'}
                <input type="file" accept="image/*" capture="environment" className="sr-only" disabled={uploading} onChange={(e) => takePhoto(e.target.files?.[0])} />
              </label>
              <button type="button" className={bigChoice} onClick={() => setShowQr(true)}>
                <span className="text-3xl" aria-hidden="true">📱</span>Use phone
              </button>
            </div>
          )}
        </div>
        <label className="block">
          <span className="mb-1 block text-sm font-semibold text-muted-foreground">2. What for?</span>
          <input value={what} maxLength={120} onChange={(e) => setWhat(e.target.value)} placeholder="Ice, gas, vegetables…"
            className="h-14 w-full rounded-xl border-2 px-3 text-lg" />
        </label>
        <div>
          <span className="mb-1 block text-sm font-semibold text-muted-foreground">3. How much?</span>
          <div className="flex gap-2">
            <input value={amount} inputMode="decimal" aria-label="Amount" placeholder="0.00"
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
              className="h-14 min-w-0 flex-1 rounded-xl border-2 px-3 text-lg tabular-nums" />
            <select value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label="Currency" className="rounded-xl border-2 px-3 text-lg">
              <option value="USD">$</option><option value="KHR">៛</option>
            </select>
          </div>
        </div>
        <button type="button" disabled={saving || uploading} onClick={save}
          className="h-14 w-full rounded-xl bg-emerald-700 text-xl font-bold text-white disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onClose} className="w-full py-2 font-semibold text-muted-foreground">Cancel</button>
      </div>
    </div>
  );
}

/** Whole drawer (cash to hand over + float left) as one count, as the server expects. */
function drawerCountPayload(cash: CashCountValue, float: CashCountValue) {
  if (cash.method === 'denominations' && float.method === 'denominations') {
    const sum = (a: Record<string, number>, b: Record<string, number>) =>
      Object.fromEntries(Object.keys(a).map((note) => [note, (a[note] || 0) + (b[note] || 0)]));
    return {
      method: 'denominations' as const,
      denominations: { USD: sum(cash.denominations.USD, float.denominations.USD), KHR: sum(cash.denominations.KHR, float.denominations.KHR) },
    };
  }
  const a = cashCountTotals(cash, 4100);
  const b = cashCountTotals(float, 4100);
  return { method: 'manual' as const, usd_cents: a.usd + b.usd, khr_riel: a.khr + b.khr };
}

/**
 * One cash line in Step 2 (Float, Cash on hand). Tap it to make it the line the note counter fills,
 * or type the USD and KHR totals straight in. The big number is the combined total; USD and KHR
 * sit underneath. Typing makes it a typed total; tapping a note goes back to counting notes.
 */
function CountField({ n, label, hint, value, onChange, rate, active, onActivate, testId }: {
  n: number; label: string; hint?: string; value: CashCountValue; onChange: (v: CashCountValue) => void;
  rate: number; active: boolean; onActivate: () => void; testId: string;
}) {
  const t = cashCountTotals(value, rate);
  const typed = value.method === 'manual';
  const shownUsd = typed ? value.manualUsd : (t.usd ? String(t.usd / 100) : '');
  const shownKhr = typed ? value.manualKhr : (t.khr ? String(t.khr) : '');
  // Typing replaces any counted notes for this line, so the counter shows zeros again.
  const type = (patch: Partial<CashCountValue>) => onChange({
    ...emptyCashCount('manual'), manualUsd: shownUsd, manualKhr: shownKhr, ...patch, method: 'manual',
  });
  return (
    <div data-testid={testId} onClick={onActivate} onFocus={onActivate}
      className={'cursor-pointer border-b px-4 py-3 ' + (active ? 'bg-sky-50 dark:bg-sky-950/50 outline outline-2 -outline-offset-2 outline-sky-600' : '')}>
      <div className="flex items-start gap-3">
        <span className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-slate-800 text-sm font-bold text-white">{n}</span>
        <div className="min-w-0 flex-1">
          <div className="text-lg font-bold">{label}{hint && <span className="ms-2 text-sm font-normal text-muted-foreground">{hint}</span>}</div>
          <div className="text-xs text-muted-foreground">{active ? (typed ? 'Typed in · or tap notes on the right' : 'Counting notes on the right · or type below') : 'Tap to count or type'}</div>
        </div>
        <div className="text-end">
          <div className="text-3xl font-black tabular-nums" data-testid={testId + '-total'}>{formatUsdCents(t.combined)}</div>
          <div className="text-sm tabular-nums text-muted-foreground">
            <span className="text-emerald-700 dark:text-emerald-300">{formatUsdCents(t.usd)}</span> · <span className="text-orange-600 dark:text-orange-300">{formatKhr(t.khr)}</span>
          </div>
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 ps-11">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold uppercase text-emerald-700 dark:text-emerald-300">USD</span>
          <input inputMode="decimal" value={shownUsd} placeholder="0.00" aria-label={label + ' USD'}
            onChange={(e) => type({ manualUsd: e.target.value.replace(/[^\d.]/g, '') })}
            className="w-full rounded-lg border-2 border-emerald-300 bg-white dark:bg-slate-900 px-3 py-2 text-lg font-bold tabular-nums" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-semibold uppercase text-orange-600 dark:text-orange-300">KHR</span>
          <input inputMode="numeric" value={shownKhr} placeholder="0" aria-label={label + ' KHR'}
            onChange={(e) => type({ manualKhr: e.target.value.replace(/\D/g, '') })}
            className="w-full rounded-lg border-2 border-orange-300 bg-white dark:bg-slate-900 px-3 py-2 text-lg font-bold tabular-nums" />
        </label>
      </div>
      {typed && t.khr % 100 !== 0 && <p className="mt-1 ps-11 text-xs text-red-600 dark:text-red-300">KHR must be a multiple of 100៛.</p>}
    </div>
  );
}

function SimpleClose({ header, sessionId, rate, openedBy, openedAt, closingAs, onClosed }: {
  header: (t: string) => React.ReactNode;
  sessionId: number;
  rate: number;
  openingFloat: { usd_cents: number; khr_riel: number };
  openedBy: string;
  openedAt: string;
  closingAs: string;
  onClosed: () => void;
}) {
  const router = useRouter();
  const [openTickets, setOpenTickets] = useState<OpenTicket[] | null>(null);
  const [staff, setStaff] = useState<{ id: string; name: string }[]>([]);
  const [lateClose, setLateClose] = useState(false);
  const [passTo, setPassTo] = useState('');
  const [ownerPin, setOwnerPin] = useState('');
  // What happens to open tickets nobody can pay now: pass to the next shift, or send to the owner.
  const [ticketPlan, setTicketPlan] = useState<'' | 'pass' | 'owner'>('');
  const [passNote, setPassNote] = useState('');
  const [ownerNote, setOwnerNote] = useState('');
  const [managerPin, setManagerPin] = useState('');
  const [freeId, setFreeId] = useState<number | null>(null);
  const [freePin, setFreePin] = useState('');
  // The line the note counter fills: tap Float or Cash on hand to switch.
  const [activeLine, setActiveLine] = useState<'float' | 'cash'>('float');
  const [floatCount, setFloatCount] = useState<CashCountValue>(emptyCashCount('manual'));
  const [count, setCount] = useState<CashCountValue>(emptyCashCount('manual'));
  const [spent, setSpent] = useState<SpentItem[]>([]);
  const [preview, setPreview] = useState<ClosePreview | null>(null);
  const [report, setReport] = useState<ShiftReportData | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [addingPayout, setAddingPayout] = useState(false);
  const phone = usePhoneReceipts(sessionId);

  const loadPreview = async () => {
    const res = await api.post('/cash-handover/sessions/' + sessionId + '/close-preview', {
      count: cashCountPayload(emptyCashCount()),
      float_out: { usd_cents: 0, khr_riel: 0 },
    });
    setPreview(res.data);
  };

  const reloadReport = () => {
    api.get('/reports/shift-report', { params: { session_id: sessionId } }).then(({ data }) => setReport(data)).catch(() => {});
  };

  useEffect(() => {
    let active = true;
    api.get('/reports/shift-report', { params: { session_id: sessionId } })
      .then(({ data }) => { if (active) setReport(data); })
      .catch(() => {});
    Promise.all([
      api.get('/cash-handover/open-tickets'),
      api.get('/cash-handover/sessions/' + sessionId + '/cash-spent'),
      api.post('/cash-handover/sessions/' + sessionId + '/close-preview', {
        count: cashCountPayload(emptyCashCount()),
        float_out: { usd_cents: 0, khr_riel: 0 },
      }),
    ]).then(([ticketsRes, spentRes, previewRes]) => {
      if (!active) return;
      setOpenTickets(ticketsRes.data.tickets || []);
      setStaff(ticketsRes.data.staff || []);
      setLateClose(!!ticketsRes.data.late_close);
      setSpent(spentRes.data.items || []);
      setPreview(previewRes.data);
    }).catch((error) => {
      if (!active) return;
      toast.error(errorText(error, 'Could not load closing figures'));
      setOpenTickets([]);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };

  const reloadTickets = async () => {
    const { data } = await api.get('/cash-handover/open-tickets');
    setOpenTickets(data.tickets || []);
    setStaff(data.staff || []);
    setLateClose(!!data.late_close);
  };

  const closeFree = (orderId: number) => run(async () => {
    try {
      const res = await api.post('/cash-handover/open-tickets/' + orderId + '/close-free', { pin: freePin });
      toast.success('Bill closed. Approved by ' + res.data.approved_by);
      setFreeId(null);
      setFreePin('');
      await reloadTickets();
    } catch (error) {
      setFreePin('');
      toast.error(errorText(error, 'Could not close the bill'));
    }
  });

  const removeSpent = (id: number) => run(async () => {
    try {
      await api.delete('/cash-handover/sessions/' + sessionId + '/cash-spent/' + id);
      setSpent((items) => items.filter((item) => item.id !== id));
      await loadPreview();
    } catch (error) { toast.error(errorText(error, 'Could not remove payout')); }
  });

  const floatTotals = cashCountTotals(floatCount, rate);
  const floatPayload = { usd_cents: floatTotals.usd, khr_riel: floatTotals.khr };
  const countTotals = cashCountTotals(count, rate);
  const openingCombined = preview?.opening_float_usd_cents ?? 0;
  const expected = preview?.should_have_usd_cents ?? 0;
  const payoutTotal = preview?.cash_spent_usd_cents ?? 0;
  const cashSales = preview?.cash_sales_usd_cents ?? 0;
  const tickets = openTickets ?? [];
  const freeTickets = tickets.filter((t) => Number(t.all_free) === 1);
  const owedTickets = tickets.filter((t) => Number(t.all_free) !== 1);
  const openOwed = owedTickets.reduce((sum, ticket) => sum + Number(ticket.balance || 0), 0);
  const passReady = ticketPlan === 'pass' && !!passTo && !!passNote.trim() && (!lateClose || !!ownerPin.trim());
  const ownerReady = ticketPlan === 'owner' && !!ownerNote.trim() && !!managerPin.trim();
  const ticketsBlock = freeTickets.length > 0 || (owedTickets.length > 0 && !passReady && !ownerReady);
  const floatCountCombined = combinedUsdCents(floatPayload.usd_cents, floatPayload.khr_riel, rate);
  const floatGap = floatCountCombined - openingCombined;
  const difference = countTotals.combined + floatCountCombined - expected;
  const tolerance = preview?.tolerance_usd_cents ?? 0;
  const needsExplanation = Math.abs(difference) > tolerance || Math.abs(floatGap) > tolerance;
  const phonePending = phone.photos.length;
  /** Why Close shift is still grey, in plain words (the first thing to do). */
  const whyNotClose = busy || loading || !preview ? null
    : ticketsBlock ? 'Finish Step 1 first: open tickets.'
    : phonePending > 0 ? `${phonePending} receipt photo${phonePending === 1 ? ' is' : 's are'} not finished (step 3): add details or delete.`
    : openingCombined > 0 && floatCountCombined === 0 ? 'Count the float first (step 2).'
    : needsExplanation && !reason.trim() ? 'Write a note: why the cash is different.'
    : null;

  const closeShift = () => run(async () => {
    if (!preview) return;
    if (phonePending > 0) {
      toast.error('A phone receipt photo still needs details. Tap Add something paid.');
      return;
    }
    if (freeTickets.length > 0) {
      toast.error('Close the $0 bills where everything is free first (manager PIN).');
      return;
    }
    if (owedTickets.length > 0 && !passReady && !ownerReady) {
      toast.error(ticketPlan === 'pass' ? 'Choose who takes the tickets and write a note for them.'
        : ticketPlan === 'owner' ? 'Write a note for the owner and enter a manager PIN.'
        : 'Step 1 first: take payment, void in Orders, pass the tickets on, or send them to the owner.');
      return;
    }
    if (openingCombined > 0 && floatCountCombined === 0) {
      toast.error('Count the float that will remain in the drawer.');
      return;
    }
    if (needsExplanation && !reason.trim()) {
      toast.error('Please explain the cash or float difference before closing.');
      return;
    }
    try {
      const res = await api.post('/cash-handover/sessions/' + sessionId + '/closing-count', {
        count: drawerCountPayload(count, floatCount),
        float_retained: floatPayload,
        explanation: reason.trim() || undefined,
        device: 'pos',
        ...(owedTickets.length > 0 && ownerReady ? {
          send_to_owner: true, owner_note: ownerNote.trim(), manager_pin: managerPin.trim(),
        } : {}),
        ...(owedTickets.length > 0 && passReady ? {
          pass_open_tickets: true, pass_to_user_id: passTo, pass_note: passNote.trim(),
          owner_pin: lateClose ? ownerPin.trim() : undefined,
        } : {}),
      });
      const passed = res.data?.passed_to_next_cashier;
      const passedName = staff.find((u) => u.id === passTo)?.name ?? 'the next cashier';
      const toOwner = Number(res.data?.sent_to_owner || 0);
      toast.success(passed?.tickets ? 'Shift closed. ' + passed.tickets + ' tickets passed to ' + passedName + '.'
        : toOwner ? `Shift closed. ${toOwner} open bill${toOwner > 1 ? 's' : ''} sent to the owner.` : 'Shift closed', { duration: 6000 });
      try {
        await printReportReceipt({ kind: 'shift', sessionId }, { auto: true });
      } catch (printError) {
        if (!(printError instanceof PrintSkippedError)) toast.error('The shift is closed, but the Z report did not print. Reprint it from Reports → Shifts.', { duration: 8000 });
      }
      onClosed();
      // The shift is over: log this cashier out so the next one logs in with their own PIN.
      toast('Logged out. Next cashier: log in with your PIN.', { icon: '🔒', duration: 6000 });
      requestRegisterLock();
    } catch (error) {
      setOwnerPin('');
      setManagerPin('');
      toast.error(errorText(error, 'Could not close the shift'));
      void reloadTickets().catch(() => {});
    }
  });

  const sales = report?.sales;

  return (
    <div className="w-full space-y-3">
      {header('Close shift')}
      <p className="text-base">
        Opened by <b>{openedBy}</b> <span className="text-muted-foreground">· {new Date(openedAt.replace(' ', 'T') + 'Z').toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>
        {closingAs && <> — Closing: <b>{closingAs}</b></>}
      </p>
      {loading && <p className="text-sm text-muted-foreground">Loading shift figures…</p>}
      <div className="grid min-h-0 grid-cols-1 items-start gap-3 xl:grid-cols-[minmax(200px,0.7fr)_minmax(380px,1.1fr)_minmax(440px,1.15fr)]">
        <aside className="space-y-3">
          <section className="rounded-xl border bg-card p-4">
            <h2 className="mb-2 text-lg font-bold">Shift Summary</h2>
            {sales ? (
              <>
                <Row label="Total sales (gross)" value={formatUsdCents(sales.grossCents)} />
                <Row label="Discounts" value={'−' + formatUsdCents(sales.discountCents)} tone="minus" />
                <Row label="Refunds" value={'−' + formatUsdCents(sales.refundCents)} tone="minus" />
                <Row label="Voids" value={'−' + formatUsdCents(sales.voidCents)} tone="minus" />
                <div className="mt-2 flex justify-between rounded-lg bg-emerald-50 dark:bg-emerald-950/50 px-3 py-2 text-lg font-extrabold">
                  <span>Net sales</span><span className="tabular-nums">{formatUsdCents(sales.netCents)}</span>
                </div>
              </>
            ) : <p className="text-sm text-muted-foreground">Loading…</p>}
          </section>
          <section className="rounded-xl border bg-card p-4">
            <h2 className="mb-2 text-lg font-bold">Payment Methods</h2>
            {(report?.payments || []).map((p) => (
              <Row key={p.label} label={p.label} value={p.khrRiel && !p.usdCents ? formatKhr(p.khrRiel) : formatUsdCents(p.usdCents)} />
            ))}
            {report && report.payments.length === 0 && <p className="text-sm text-muted-foreground">No payments yet.</p>}
          </section>
          <section className="rounded-xl border bg-card p-4">
            <h2 className="mb-2 text-lg font-bold">Tables</h2>
            {report ? (
              <>
                <Row label="Tables served" value={String(report.tables.served)} />
                <Row label="Occupied (now)" value={String(report.tables.occupied)} />
                <Row label="Waiting for payment" value={String(report.tables.awaiting.length)} />
              </>
            ) : <p className="text-sm text-muted-foreground">Loading…</p>}
          </section>
          {preview?.untracked_cash_lines ? (
            <p className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/50 p-3 text-xs text-amber-800 dark:text-amber-300">
              {preview.untracked_cash_lines} older cash payment(s) had no USD/KHR split and were counted as USD.
            </p>
          ) : null}
        </aside>

        <main className="space-y-3">
          <section data-testid="close-open-tickets" className={'rounded-xl border p-4 ' + (ticketsBlock ? 'border-orange-300 bg-orange-50 dark:bg-orange-950/50' : 'bg-card')}>
            <h2 className="mb-2 text-lg font-bold">Step 1 · Open tickets</h2>
            {openTickets === null ? <p className="text-sm text-muted-foreground">Checking tickets…</p> : tickets.length === 0 ? (
              <p className="text-base font-semibold text-emerald-700 dark:text-emerald-300">✓ No open tickets</p>
            ) : (
              <div className="space-y-2">
                {freeTickets.map((t) => (
                  <div key={t.order_id} className="rounded-lg border border-red-300 bg-red-50 dark:bg-red-950/50 p-3 text-red-900 dark:text-red-300">
                    <div className="flex items-center justify-between gap-2 font-bold">
                      <span>{t.table_label || t.order_number} · everything free</span><span className="tabular-nums">$0.00</span>
                    </div>
                    <p className="text-xs">Can&apos;t be passed on. A manager must close it.</p>
                    {freeId === t.order_id ? (
                      <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void closeFree(t.order_id); }}>
                        <input autoFocus type="password" inputMode="numeric" value={freePin} onChange={(e) => setFreePin(e.target.value)} aria-label="Manager PIN"
                          placeholder="Manager PIN" className="min-w-0 flex-1 rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base text-foreground" />
                        <button type="submit" disabled={busy || !freePin} className="rounded-lg bg-red-700 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">Close bill</button>
                        <button type="button" onClick={() => { setFreeId(null); setFreePin(''); }} className="rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-sm text-foreground">Cancel</button>
                      </form>
                    ) : (
                      <button type="button" onClick={() => { setFreeId(t.order_id); setFreePin(''); }} className="mt-2 w-full rounded-lg bg-red-700 px-3 py-2 text-sm font-bold text-white">Close with manager PIN</button>
                    )}
                  </div>
                ))}
                {owedTickets.length > 0 && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-lg font-black">
                      <span>{owedTickets.length} open ticket{owedTickets.length > 1 ? 's' : ''}</span>
                      <span className="tabular-nums">{formatUsdCents(Math.round(openOwed * 100))}</span>
                    </div>
                    <p className="text-sm text-muted-foreground">Read each ticket. Take payment, or a manager voids it in Orders. What can&apos;t be sorted out now is passed on or sent to the owner below.</p>
                    <div data-testid="open-ticket-grid" className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
                      {owedTickets.map((t) => (
                        <TicketCard key={t.order_id} t={t} tone={t.duplicate_of ? 'warn' : 'default'}>
                          <button type="button" onClick={() => router.push('/orders?search=' + encodeURIComponent(String(t.order_number)))}
                            className="mt-3 w-full rounded-lg border-2 border-emerald-700 px-2 py-2 text-sm font-bold text-emerald-800 dark:text-emerald-300">
                            {t.duplicate_of ? 'Void in Orders (manager PIN)' : 'Pay or void in Orders'}
                          </button>
                        </TicketCard>
                      ))}
                    </div>
                    <div className="rounded-xl border-2 border-slate-300 bg-white dark:bg-slate-900 p-3">
                      <p className="mb-2 text-base font-bold">Can&apos;t sort them out now?</p>
                      <div className={'grid gap-2 ' + (lateClose ? 'grid-cols-1' : 'grid-cols-2')}>
                        {!lateClose && (
                          <button type="button" data-testid="plan-pass" onClick={() => setTicketPlan('pass')}
                            className={'rounded-xl border-2 px-3 py-3 text-base font-bold ' + (ticketPlan === 'pass' ? 'border-sky-700 bg-sky-700 text-white' : 'border-sky-700 text-sky-800 dark:text-sky-300')}>
                            ➡ Pass to next shift
                          </button>
                        )}
                        <button type="button" data-testid="plan-owner" onClick={() => setTicketPlan('owner')}
                          className={'rounded-xl border-2 px-3 py-3 text-base font-bold ' + (ticketPlan === 'owner' ? 'border-red-700 bg-red-700 text-white' : 'border-red-700 text-red-800 dark:text-red-300')}>
                          👤 Send to owner (manager PIN)
                        </button>
                      </div>
                      {lateClose && ticketPlan !== 'pass' && (
                        <p className="mt-2 text-sm text-muted-foreground">
                          Last close of the night: nothing is passed to the morning. Send what&apos;s left to the owner; the shift still closes and the Z report prints.{' '}
                          <button type="button" className="underline" onClick={() => setTicketPlan('pass')}>Owner is here: pass on with owner PIN</button>
                        </p>
                      )}
                      {ticketPlan === 'pass' && (
                        <div className="mt-3 space-y-2">
                          <select value={passTo} onChange={(e) => setPassTo(e.target.value)} aria-label="Pass tickets to"
                            className="w-full rounded-lg border bg-white dark:bg-slate-900 px-2 py-2 text-base">
                            <option value="">Who takes them?</option>
                            {staff.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                          </select>
                          <textarea value={passNote} onChange={(e) => setPassNote(e.target.value)} rows={2} aria-label="Note for the next cashier"
                            placeholder="Note for them (required), e.g. F3 still drinking, will pay later"
                            className="w-full rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base" />
                          {lateClose && (
                            <input type="password" inputMode="numeric" value={ownerPin} onChange={(e) => setOwnerPin(e.target.value)} aria-label="Owner PIN"
                              placeholder="Owner PIN" className="w-full rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base" />
                          )}
                          <p className="text-xs text-muted-foreground">They see every ticket and your note when they open their shift, and can refuse a ticket: then it goes to the owner.</p>
                        </div>
                      )}
                      {ticketPlan === 'owner' && (
                        <div className="mt-3 space-y-2">
                          <textarea value={ownerNote} onChange={(e) => setOwnerNote(e.target.value)} rows={2} aria-label="Note for the owner"
                            placeholder="What happened? (required), e.g. not sure if it's a duplicate"
                            className="w-full rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base" />
                          <input type="password" inputMode="numeric" value={managerPin} onChange={(e) => setManagerPin(e.target.value)} aria-label="Manager PIN"
                            placeholder="Manager PIN" className="w-full rounded-lg border bg-white dark:bg-slate-900 px-3 py-2 text-base" />
                          <p className="text-xs text-muted-foreground">The bills stay open in Orders for the owner, show on the Z report, and the owner gets a Telegram message. Your shift closes normally.</p>
                        </div>
                      )}
                    </div>
                    {!ticketsBlock && <p className="text-base font-semibold text-emerald-700 dark:text-emerald-300">✓ Step 1 done</p>}
                  </div>
                )}
              </div>
            )}
          </section>
          <QrCheckSection onChanged={() => { void loadPreview().catch(() => {}); reloadReport(); }} />

          <section className={'overflow-hidden rounded-xl border bg-card ' + (ticketsBlock ? 'pointer-events-none opacity-50' : '')}>
            <h2 className="bg-emerald-50 dark:bg-emerald-950/50 px-4 py-3 text-lg font-bold">Step 2 · Count the cash{ticketsBlock ? ' (finish Step 1 first)' : ''}</h2>
            <CloseLine n={1} label="Cash sales" hint="(from POS)" value={formatUsdCents(cashSales)} />
            <CountField n={2} label="Float" hint={`(start ${formatUsdCents(openingCombined)})`} value={floatCount} onChange={setFloatCount}
              rate={rate} active={activeLine === 'float'} onActivate={() => setActiveLine('float')} testId="close-float" />
            <div className="border-b">
              <CloseLine n={3} label="Paid from the drawer" value={'−' + formatUsdCents(payoutTotal)} tone="minus">
                <button type="button" onClick={() => setAddingPayout(true)}
                  className="ms-2 shrink-0 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white">
                  + Add something paid
                </button>
              </CloseLine>
              {phone.photos.length > 0 && (
                <ul className="mx-4 mb-3 space-y-2" data-testid="close-phone-photos">
                  {phone.photos.map((photo) => {
                    const bad = phone.broken[photo.id];
                    return (
                      <li key={photo.id} className={'flex items-center gap-3 rounded-lg border p-2 ' + (bad ? 'border-red-300 bg-red-50 dark:bg-red-950/50' : 'border-amber-300 bg-amber-50 dark:bg-amber-950/50')}>
                        {phone.thumbs[photo.id]
                          // eslint-disable-next-line @next/next/no-img-element
                          ? <img src={phone.thumbs[photo.id]} alt="Receipt photo" className="h-12 w-12 shrink-0 rounded object-cover" />
                          : <span className={'flex h-12 w-12 shrink-0 items-center justify-center rounded text-xl ' + (bad ? 'bg-red-100' : 'bg-amber-100')}>{bad ? '⚠' : '🧾'}</span>}
                        <span className="min-w-0 flex-1 text-sm">
                          <span className={'block font-bold ' + (bad ? 'text-red-800 dark:text-red-200' : 'text-amber-900 dark:text-amber-100')}>
                            {bad ? 'This receipt photo did not load. Delete it.' : 'Receipt photo from a phone, not finished.'}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {bad ? 'រូបថតនេះខូច។ សូមលុបវា។' : 'Add what it was for and how much, or delete it. · បន្ថែមព័ត៌មាន ឬលុប។'}
                          </span>
                        </span>
                        {!bad && (
                          <button type="button" onClick={() => setAddingPayout(true)} className="shrink-0 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-bold text-white">Add details</button>
                        )}
                        <button type="button" onClick={() => { void phone.dismiss(photo.id); }}
                          className={'shrink-0 rounded-lg px-3 py-2 text-sm font-bold ' + (bad ? 'bg-red-700 text-white' : 'border border-neutral-300 bg-white text-neutral-800')}>Delete</button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {spent.length > 0 && (
                <ul className="-mt-1 space-y-1 px-4 pb-3 ps-[3.75rem] text-sm">
                  {spent.map((item) => (
                    <li key={item.id} className="flex items-center gap-2">
                      <span className="w-5 shrink-0" title={item.media_id ? 'Receipt photo' : 'No photo'}>{item.media_id ? '🧾' : ''}</span>
                      <span className="min-w-0 flex-1 truncate">{item.reason}</span>
                      <span className="tabular-nums">{item.amount_khr_riel ? formatKhr(item.amount_khr_riel) : formatUsdCents(item.amount_cents)}</span>
                      <button type="button" disabled={busy} aria-label="Remove payout" className="rounded px-2 text-muted-foreground hover:bg-red-50 dark:bg-red-950/50 hover:text-red-600 dark:text-red-300" onClick={() => removeSpent(item.id)}>✕</button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <CountField n={4} label="Cash on hand" hint="(without float)" value={count} onChange={setCount}
              rate={rate} active={activeLine === 'cash'} onActivate={() => setActiveLine('cash')} testId="close-cash" />
            <CloseLine n={5} label="Difference" value={signedUsd(difference)} tone={difference === 0 ? 'good' : 'bad'} />
            <p className="-mt-2 px-4 pb-3 ps-[3.75rem] text-sm text-muted-foreground">
              Should be {formatUsdCents(expected - floatCountCombined)} · counted {formatUsdCents(countTotals.combined)}
            </p>
            {floatGap !== 0 && floatCountCombined > 0 && (
              <p className="px-4 pb-3 text-xs text-amber-700 dark:text-amber-300">Float counted differs from the opening float by {signedUsd(floatGap)}. Add a note below.</p>
            )}
          </section>

          <section className="rounded-xl border bg-card p-4">
            <h2 className="mb-2 text-lg font-bold">Note</h2>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} aria-label="Note"
              placeholder={needsExplanation ? 'Explain the difference (required)' : 'Note (optional)…'}
              className={'w-full rounded-lg border px-3 py-2 text-sm ' + (needsExplanation && !reason.trim() ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/50' : '')} />
          </section>

          <button type="button" disabled={busy || loading || !preview || phonePending > 0 || ticketsBlock || needsExplanation && !reason.trim() || (openingCombined > 0 && floatCountCombined === 0)}
            onClick={closeShift}
            className="w-full rounded-xl bg-emerald-700 px-5 py-4 text-white disabled:opacity-50">
            <span className="block text-xl font-bold">{busy ? 'Closing…' : 'Close shift'}</span>
            <span className="block text-sm">Print shift report</span>
          </button>
          {whyNotClose && <p className="text-center text-sm font-semibold text-amber-800 dark:text-amber-200" data-testid="close-why-not">{whyNotClose}</p>}
        </main>

        <aside className={'rounded-xl border-2 bg-card p-3 ' + (activeLine === 'float' ? 'border-sky-600' : 'border-emerald-600') + (ticketsBlock ? ' pointer-events-none opacity-50' : '')}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-lg font-bold">Notes in <span data-testid="counter-target" className={activeLine === 'float' ? 'text-sky-700 dark:text-sky-300' : 'text-emerald-700 dark:text-emerald-300'}>{activeLine === 'float' ? 'Float' : 'Cash on hand'}</span></h3>
            <button type="button" onClick={() => (activeLine === 'float' ? setFloatCount : setCount)(emptyCashCount())}
              className="rounded-lg border px-3 py-1 text-sm">Clear</button>
          </div>
          <div className="mb-3 grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setActiveLine('float')}
              className={'rounded-lg border-2 px-2 py-2 text-sm font-bold ' + (activeLine === 'float' ? 'border-sky-600 bg-sky-600 text-white' : 'border-sky-600 text-sky-800 dark:text-sky-300')}>Float</button>
            <button type="button" onClick={() => setActiveLine('cash')}
              className={'rounded-lg border-2 px-2 py-2 text-sm font-bold ' + (activeLine === 'cash' ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-emerald-600 text-emerald-800 dark:text-emerald-300')}>Cash on hand</button>
          </div>
          {(() => {
            const line = activeLine === 'float' ? floatCount : count;
            const setLine = activeLine === 'float' ? setFloatCount : setCount;
            // A typed line shows empty notes; tapping a note switches it back to counting notes.
            const shown = line.method === 'manual' ? emptyCashCount() : line;
            return <CashCounter value={shown} onChange={(v) => setLine({ ...v, method: 'denominations' })} rate={rate} allowManual={false} />;
          })()}
          <p className="mt-2 rounded-lg bg-muted/50 p-2 text-xs text-muted-foreground">
            Count the float that stays in the drawer first, then tap Cash on hand and count what you take out. Or type the totals into each line.
          </p>
        </aside>
      </div>
      {addingPayout && (
        <AddPayoutModal sessionId={sessionId} phone={phone} onClose={() => setAddingPayout(false)}
          onSaved={(item) => { setSpent((items) => [...items, item]); setAddingPayout(false); void loadPreview(); }} />
      )}
    </div>
  );
}

function ReceiptView({ header, onDone }: { header: (t: string) => React.ReactNode; onDone: () => void }) {
  const [mediaId, setMediaId] = useState<number | null>(null);
  const [form, setForm] = useState({ vendor: '', date: new Date().toISOString().slice(0, 10), total: '', currency: 'USD', notes: '' });
  return (
    <div className="space-y-4">
      {header('Supplier receipt')}
      <PhotoCapture kind="purchase_receipt" label="Photograph the receipt" onUploaded={setMediaId} />
      <input placeholder="Supplier" value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} className="w-full rounded-xl border px-4 py-3" />
      <input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} className="w-full rounded-xl border px-4 py-3" />
      <div className="flex gap-2">
        <input inputMode="decimal" placeholder="Total" value={form.total} onChange={(e) => setForm({ ...form, total: e.target.value.replace(/[^\d.]/g, '') })} className="flex-1 rounded-xl border px-4 py-3" />
        <select value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })} className="rounded-xl border px-3">
          <option value="USD">USD</option><option value="KHR">KHR</option>
        </select>
      </div>
      <textarea placeholder="Notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} className="w-full rounded-xl border px-4 py-3" />
      <BigButton tone="primary" disabled={!mediaId || !form.total} onClick={async () => {
        try {
          const amount = Number.parseFloat(form.total) || 0;
          await api.post('/cash-handover/purchase-receipts', {
            media_id: mediaId, vendor_name: form.vendor || null, purchase_date: form.date, currency: form.currency,
            total_minor: form.currency === 'USD' ? Math.round(amount * 100) : Math.round(amount), notes: form.notes || null,
          });
          toast.success('Receipt saved for review (stock is not changed)');
          onDone();
        } catch (error) { toast.error(errorText(error, 'Could not save receipt')); }
      }}>Save receipt</BigButton>
    </div>
  );
}

function ReviewView({ header }: { header: (t: string) => React.ReactNode }) {
  const [data, setData] = useState<{
    pending_review: { id: number; session_id: number; opened_by_name: string; cutoff_at: string; variance_usd_cents: number; variance_khr_riel: number }[];
    pending_counts: { id: number; opened_by_name: string; cutoff_at: string; overdue: number }[];
    flagged_handovers: { id: number; diff_usd_cents: number; diff_khr_riel: number; cutoff_at: string }[];
    disputed_tickets: { order_number: string; table_label: string | null; balance: number; dispute_reason: string }[];
  } | null>(null);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const load = useCallback(async () => {
    try { setData((await api.get('/cash-handover/review')).data); } catch (error) { toast.error(errorText(error, 'Could not load review')); }
  }, []);
  useEffect(() => {
    let active = true;
    api.get('/cash-handover/review')
      .then((res) => { if (active) setData(res.data); })
      .catch((error) => toast.error(errorText(error, 'Could not load review')));
    return () => { active = false; };
  }, []);
  if (!data) return <div>{header('Manager review')}Loading…</div>;
  return (
    <div className="space-y-4">
      {header('Manager review')}
      <section className="space-y-2">
        <h2 className="font-semibold">Differences to resolve</h2>
        {data.pending_review.length === 0 && <p className="text-sm text-muted-foreground">None</p>}
        {data.pending_review.map((r) => (
          <div key={r.id} className="space-y-2 rounded-xl border p-3 text-sm">
            <div><b>{r.opened_by_name}</b> — {r.cutoff_at}: <Money usd={r.variance_usd_cents} khr={r.variance_khr_riel} /></div>
            <textarea rows={2} placeholder="Manager explanation" value={notes[r.id] || ''}
              onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} className="w-full rounded-lg border px-3 py-2" />
            <button type="button" disabled={!notes[r.id]?.trim()} className="rounded-lg bg-emerald-600 px-4 py-2 text-white disabled:opacity-50"
              onClick={async () => {
                try {
                  await api.post(`/cash-handover/reconciliations/${r.id}/notes`, { kind: 'manager_acknowledgement', body: notes[r.id] });
                  toast.success('Resolved');
                  await load();
                } catch (error) { toast.error(errorText(error, 'Could not resolve')); }
              }}>Acknowledge &amp; resolve</button>
          </div>
        ))}
      </section>
      <section className="space-y-1 text-sm">
        <h2 className="font-semibold">Takings not yet counted</h2>
        {data.pending_counts.length === 0 && <p className="text-muted-foreground">None</p>}
        {data.pending_counts.map((p) => (
          <div key={p.id} className={p.overdue ? 'text-red-600 dark:text-red-300' : ''}>{p.opened_by_name} — handed over {p.cutoff_at}{p.overdue ? ' (overdue)' : ''}</div>
        ))}
      </section>
      <section className="space-y-1 text-sm">
        <h2 className="font-semibold">Float differences at handover</h2>
        {data.flagged_handovers.length === 0 && <p className="text-muted-foreground">None</p>}
        {data.flagged_handovers.map((h) => <div key={h.id}>{h.cutoff_at}: <Money usd={h.diff_usd_cents} khr={h.diff_khr_riel} /></div>)}
      </section>
      <section className="space-y-1 text-sm">
        <h2 className="font-semibold">Disputed tickets</h2>
        {data.disputed_tickets.length === 0 && <p className="text-muted-foreground">None</p>}
        {data.disputed_tickets.map((d, i) => <div key={i}>{d.order_number} {d.table_label ? `(${d.table_label})` : ''} — {d.dispute_reason}</div>)}
      </section>
    </div>
  );
}
