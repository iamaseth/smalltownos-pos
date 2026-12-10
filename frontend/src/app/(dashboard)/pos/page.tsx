'use client';

import { useRouter } from 'next/navigation';
import { isSpecialItemProduct, specialCartProduct, specialItemFields, type SpecialItemsConfig } from '@/lib/special-items';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';
import { useCartStore } from '@/store/cart';
import { useHeldOrdersStore } from '@/store/held-orders';
import { usePosSettingsStore } from '@/store/pos-settings';
import toast from 'react-hot-toast';
import { Send, ShoppingCart, X } from 'lucide-react';
import type { Addon, Category, Product, Table, Bill, Order, CartItem } from '@/lib/types';
import { useConfirm } from '@/hooks/use-confirm';
import {
  Drawer, DrawerContent, DrawerTrigger,
} from '@/components/ui/drawer';

import ProductGrid from '@/components/pos/ProductGrid';
import CartPanel, { type OrderDestination } from '@/components/pos/CartPanel';
import AddonModal from '@/components/pos/AddonModal';
import { CartItemPanel, CartNoteDialog, ChangeItemDialog } from '@/components/pos/BillItemActions';
import CustomerSearch from '@/components/pos/CustomerSearch';
import TablePickerModal from '@/components/pos/TablePickerModal';
import TabChoiceModal from '@/components/pos/TabChoiceModal';
import ToGoModal, { type ToGoChoice } from '@/components/pos/ToGoModal';
import { receiptMessage, telegramChatLink, withReadyTime } from '@/lib/togo';
import TableCheckoutModal from '@/components/pos/TableCheckoutModal';
import PaymentModal from '@/components/pos/PaymentModal';
import OpenTabsModal from '@/components/pos/OpenTabsModal';
import PrepaidCheckoutModal, { type PrepaidPayment, type PrepaidDiscount } from '@/components/pos/PrepaidCheckoutModal';
import PosTopbar from '@/components/pos/PosTopbar';
import { useCashSession } from '@/hooks/useCashSession';
import { OvernightShiftOverlay, ShiftRequiredOverlay, useShiftGate } from '@/components/pos/ShiftRequiredOverlay';
import { tenantCan } from '@/lib/permissions';
import { CashDrawerMovementModal } from '@/components/dashboard/CashDrawerMovementModal';
import { useCashDrawerMovements } from '@/hooks/useCashDrawerMovements';
import { PrintSkippedError } from '@/lib/printer/print-jobs';
import { usePrinterStore } from '@/hooks/usePrinter';
import { showPrintWarningsToast } from '@/lib/printer/warnings-toast';
import { formatKotErrorToast, formatReceiptErrorToast } from '@/lib/printer/warnings';
import { AI_HELP_PROVIDERS, copyPrinterDiagnostic } from '@/lib/printer/ai-help';
import { useBarcodeScanner } from '@/hooks/useBarcodeScanner';
import { useTranslations } from 'use-intl';
import { Ltr } from '@/components/layout/Ltr';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useSupportTicketStatus } from '@/hooks/useSupportTicketStatus';
import { useSupportDiagnosticsPreview } from '@/hooks/useSupportDiagnosticsPreview';
import { getCurrencySymbol, getCountryByCode } from '@/lib/countries';
import { resolveScannedProduct } from '@/lib/scale-barcode';
import {
  buildAppendItemsFingerprint,
  clearAppendAttempt,
  createSafeAppendAttemptStorage,
  getOrCreateAppendAttemptSettling,
  isFinalAppendRefusal,
  LEGACY_POSTPAID_ATTEMPT_STORAGE_KEY,
  getPostpaidOrderAttemptStorageKey,
  migrateLegacyAppendAttempt,
  readAppendAttempt,
  type AppendAttempt,
  type AppendAttemptStorage,
} from '@/lib/append-attempt';
import {
  PREPAID_ATTEMPT_STORAGE_KEY,
  OrderAttemptStorageError,
  classifyOrderRequestFailure,
  orderRejectionReason,
  clearOrderAttempt,
  getPrepaidOrderAttemptStorageKey,
  persistOrderAttempt,
  readOrderAttempt,
} from '@/lib/order-attempt';

const POSTPAID_ATTEMPT_STORAGE_KEY = 'flo.postpaid.order.attempt';
const DESTINATION_PROMPT = 'Select a table, tab or To Go to continue.';

interface PostpaidAttempt {
  userId: string;
  fingerprint: string;
  idempotencyKey: string;
  order?: Order;
}

interface PrepaidAttempt {
  userId: string;
  cartFingerprint: string;
  paymentFingerprint: string;
  discount: PrepaidDiscount | null;
  order?: Order;
  bill?: Bill;
  orderIdempotencyKey: string;
  paymentIdempotencyKey: string;
}

/** A stored attempt missing any of these is damaged, not absent: replacing it
 * with a fresh idempotency key could duplicate an order whose response was lost. */
const isUsablePostpaidAttempt = (attempt: PostpaidAttempt): boolean =>
  typeof attempt.fingerprint === 'string' && !!attempt.idempotencyKey;

const isUsablePrepaidAttempt = (attempt: PrepaidAttempt): boolean =>
  typeof attempt.cartFingerprint === 'string'
  && typeof attempt.paymentFingerprint === 'string'
  && !!attempt.orderIdempotencyKey
  && !!attempt.paymentIdempotencyKey;

function newIdempotencyKey(): string {
  return typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `payment-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}


/** The server's own words when it refused (e.g. "Open a shift first"); otherwise the usual message. */
function addItemsErrorText(error: unknown, fallback: string): string {
  const server = (error as { response?: { data?: { error?: unknown } } } | null)?.response?.data?.error;
  if (typeof server === 'string' && server.trim()) return server;
  if (!(error as { response?: unknown } | null)?.response) return `${fallback} (no connection, try again)`;
  return fallback;
}

export default function POSPage() {
  const { currentTenant, user } = useAuthStore();
  const router = useRouter();
  const isRestaurant = (currentTenant?.business_type ?? 'restaurant') === 'restaurant';
  const cart = useCartStore();
  const heldOrders = useHeldOrdersStore();
  const { customerMandatory, autoPrintKot, autoPrintBill, billingType, tablesRequired, kotPrintingEnabled, setBillingType, setTablesRequired, setKotPrintingEnabled } = usePosSettingsStore();
  const t = useTranslations('pos');
  const tSupport = useTranslations('support');
  const currencyFmt = useFormatCurrency();
  const { confirm, ConfirmDialog } = useConfirm();
  const cashDrawer = useCashDrawerMovements();
  const shift = useCashSession();
  // Shift actions follow the same owner/manager/cashier group as the
  // backend route gates (backend still enforces; this only hides the entry).
  const canUseShift = tenantCan(currentTenant, 'cash.shifts.view');
  const shiftGate = useShiftGate();

  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [specials, setSpecials] = useState<{ prices: Record<string, { price: number; eventId: string; eventName: string }>; active: { id: string; name: string; show_banner: boolean; show_on_buttons: boolean }[] }>({ prices: {}, active: [] });
  const [tables, setTables] = useState<Table[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  // Modal state
  const [showTablePicker, setShowTablePicker] = useState(false);
  const [showTabChoice, setShowTabChoice] = useState(false);
  const [showToGo, setShowToGo] = useState(false);
  const [payAfterToGo, setPayAfterToGo] = useState(false);
  const [telegramReceipt, setTelegramReceipt] = useState<{ bill: Bill; phone: string; name: string } | null>(null);
  const [showDestinationChoice, setShowDestinationChoice] = useState(false);
  const [pendingDestination, setPendingDestination] = useState<Exclude<OrderDestination, 'togo'> | null>(null);
  const [addonProduct, setAddonProduct] = useState<Product | null>(null);
  const [editingCartItem, setEditingCartItem] = useState<CartItem | null>(null);
  const [cartAction, setCartAction] = useState<'change' | 'note' | 'options' | null>(null);
  const [checkoutTable, setCheckoutTable] = useState<Table | null>(null);
  const [paymentBill, setPaymentBill] = useState<Bill | null>(null);
  const [showCustomerPrompt, setShowCustomerPrompt] = useState(false);
  const [showPrepaidCheckout, setShowPrepaidCheckout] = useState(false);
  const [payNow, setPayNow] = useState(false);
  const [payAfterDestination, setPayAfterDestination] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<Order | null>(null);
  const destination: OrderDestination | null = cart.tableId
    ? 'table'
    : cart.orderType === 'takeaway'
      ? 'togo'
      : cart.tabName || (pendingOrder && !pendingOrder.table_id)
        ? 'tab'
        : pendingDestination;
  const [openTabs, setOpenTabs] = useState<Order[]>([]);
  const [showOpenTabs, setShowOpenTabs] = useState(false);
  const [payingTabId, setPayingTabId] = useState<number | null>(null);
  const [tabsNow, setTabsNow] = useState(() => Date.now());
  const refreshOpenTabs = useCallback(async () => {
    try {
      const { data } = await api.get('/orders', { params: { status: 'pending,preparing,ready,served', per_page: 500 } });
      // Named tabs, plus To Go orders sent to the kitchen before paying: without this they
      // vanished from the POS and staff re-rang them (e.g. #0002 → #0003), leaving a duplicate.
      const settled = (o: Order) => ['paid', 'refunded', 'partially_refunded'].includes(String(o.bill?.payment_status ?? ''));
      setOpenTabs(((data.orders || []) as Order[]).filter((o) => !o.table_id && (o.tab_name || (o.type === 'takeaway' && !settled(o)))));
      setTabsNow(Date.now());
    } catch { /* the tab list is optional */ }
  }, []);
  useEffect(() => {
    const first = setTimeout(() => { void refreshOpenTabs(); }, 0);
    const timer = setInterval(() => { void refreshOpenTabs(); }, 15000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [refreshOpenTabs]);
  const [supportError, setSupportError] = useState<{ title: string; subject: string; code: string; message: string; payload: Record<string, unknown> } | null>(null);
  const [sentTicketId, setSentTicketId] = useState<string | null>(null);
  const delivery = useSupportTicketStatus(sentTicketId);
  const diagnosticsPreview = useSupportDiagnosticsPreview(
    supportError ? String(supportError.payload.category || 'general') : null,
  );
  const activeUserId = user?.id == null ? null : String(user.id);
  const prepaidAttemptRef = useRef<PrepaidAttempt | null>(null);
  const prepaidAttemptKeyRef = useRef<string | null>(null);
  const postpaidAttemptRef = useRef<PostpaidAttempt | null>(null);
  const postpaidAttemptKeyRef = useRef<string | null>(null);
  const postpaidAttemptWasLegacyRef = useRef(false);
  const addItemsAttemptRef = useRef<AppendAttempt | null>(null);
  const appendRecoveryStartedUsersRef = useRef<Set<string>>(new Set());
  const appendAttemptStorageRef = useRef<AppendAttemptStorage | null>(null);

  const getAppendAttemptStorage = (): AppendAttemptStorage => {
    if (appendAttemptStorageRef.current) return appendAttemptStorageRef.current;
    let browserStorage: AppendAttemptStorage | null = null;
    let sessionStorage: AppendAttemptStorage | null = null;
    try {
      if (typeof window !== 'undefined') browserStorage = window.localStorage;
    } catch {
      // Private/restricted renderers may throw while reading localStorage.
    }
    try {
      if (typeof window !== 'undefined') sessionStorage = window.sessionStorage;
    } catch {
      // Session storage may also be restricted.
    }
    appendAttemptStorageRef.current = createSafeAppendAttemptStorage(
      browserStorage,
      sessionStorage,
    );
    return appendAttemptStorageRef.current;
  };

  const readPostpaidAttempt = () => {
    if (typeof window === 'undefined') return null;
    const storage = getAppendAttemptStorage();
    let sharedLegacyAppendRetained = false;
    try {
      const migratedAppend = migrateLegacyAppendAttempt(storage, { userId: activeUserId || undefined });
      sharedLegacyAppendRetained = migratedAppend !== null
        && storage.getItem(LEGACY_POSTPAID_ATTEMPT_STORAGE_KEY) !== null;
    } catch {
      throw new OrderAttemptStorageError();
    }
    if (postpaidAttemptRef.current?.userId === activeUserId) return postpaidAttemptRef.current;
    postpaidAttemptRef.current = null;
    postpaidAttemptKeyRef.current = null;
    postpaidAttemptWasLegacyRef.current = false;
    if (activeUserId) {
      const userStorageKey = getPostpaidOrderAttemptStorageKey(activeUserId);
      const scoped = readOrderAttempt<PostpaidAttempt>(storage, userStorageKey, activeUserId, { isValid: isUsablePostpaidAttempt });
      if (scoped) {
        postpaidAttemptRef.current = scoped;
        postpaidAttemptKeyRef.current = userStorageKey;
        return scoped;
      }
    }
    const legacy = sharedLegacyAppendRetained
      ? null
      : readOrderAttempt<PostpaidAttempt>(storage, POSTPAID_ATTEMPT_STORAGE_KEY, activeUserId || '', {
        sharedKey: true,
        isValid: isUsablePostpaidAttempt,
      });
    if (legacy) {
      postpaidAttemptRef.current = legacy;
      postpaidAttemptKeyRef.current = POSTPAID_ATTEMPT_STORAGE_KEY;
      postpaidAttemptWasLegacyRef.current = true;
    }
    return postpaidAttemptRef.current;
  };
  /** Only advance the in-memory attempt after a verified write: keys that never
   * reached a backend must not be executed from memory either. */
  const savePostpaidAttempt = (attempt: PostpaidAttempt): boolean => {
    const previous = postpaidAttemptRef.current;
    if (!activeUserId) return false;
    const storageKey = getPostpaidOrderAttemptStorageKey(activeUserId);
    try {
      persistOrderAttempt(getAppendAttemptStorage(), storageKey, attempt);
    } catch {
      postpaidAttemptRef.current = previous;
      return false;
    }
    postpaidAttemptRef.current = attempt;
    postpaidAttemptKeyRef.current = storageKey;
    return true;
  };
  const clearPostpaidAttempt = () => {
    const completedAttempt = postpaidAttemptRef.current;
    const storageKeys = [
      postpaidAttemptKeyRef.current,
      postpaidAttemptWasLegacyRef.current ? POSTPAID_ATTEMPT_STORAGE_KEY : null,
    ];
    postpaidAttemptRef.current = null;
    postpaidAttemptKeyRef.current = null;
    postpaidAttemptWasLegacyRef.current = false;
    if (!completedAttempt) return;
    const storage = getAppendAttemptStorage();
    for (const storageKey of storageKeys) {
      // The order is already placed: report a cleanup problem without turning a
      // completed sale into a failure.
      if (storageKey && !clearOrderAttempt(storage, storageKey, completedAttempt)) {
        console.error('Failed to close the postpaid retry attempt after the order was placed');
      }
    }
  };

  const stripPrepaidDiscountPin = (attempt: PrepaidAttempt): PrepaidAttempt => {
    if (!attempt.discount || !('override_pin' in attempt.discount)) return attempt;
    const safeDiscount = { ...attempt.discount };
    delete safeDiscount.override_pin;
    return { ...attempt, discount: safeDiscount };
  };

  const readPrepaidAttempt = (): PrepaidAttempt | null => {
    if (prepaidAttemptRef.current?.userId === activeUserId) return prepaidAttemptRef.current;
    prepaidAttemptRef.current = null;
    prepaidAttemptKeyRef.current = null;
    if (typeof window === 'undefined' || !activeUserId) return null;
    const storage = getAppendAttemptStorage();
    const scopedKey = getPrepaidOrderAttemptStorageKey(activeUserId);
    const scoped = readOrderAttempt<PrepaidAttempt>(storage, scopedKey, activeUserId, { isValid: isUsablePrepaidAttempt });
    if (scoped) {
      const safeAttempt = stripPrepaidDiscountPin(scoped);
      if (safeAttempt !== scoped) {
        if (!savePrepaidAttempt(safeAttempt)) throw new OrderAttemptStorageError();
      } else {
        prepaidAttemptRef.current = safeAttempt;
        prepaidAttemptKeyRef.current = scopedKey;
      }
      return safeAttempt;
    }
    // Builds before user-scoped attempts shared one global prepaid record.
    // Adopt it only for its owner and leave a foreign record untouched: clearing
    // another cashier's pending retry is what forced fresh keys onto a request
    // that may already have committed.
    const legacy = readOrderAttempt<PrepaidAttempt>(storage, PREPAID_ATTEMPT_STORAGE_KEY, activeUserId, {
      sharedKey: true,
      isValid: isUsablePrepaidAttempt,
    });
    if (!legacy) return null;
    const migrated = stripPrepaidDiscountPin(legacy);
    if (!savePrepaidAttempt(migrated)) throw new OrderAttemptStorageError();
    clearOrderAttempt(storage, PREPAID_ATTEMPT_STORAGE_KEY, migrated);
    return migrated;
  };
  const savePrepaidAttempt = (attempt: PrepaidAttempt): boolean => {
    const previous = prepaidAttemptRef.current;
    if (!activeUserId) return false;
    const storageKey = getPrepaidOrderAttemptStorageKey(activeUserId);
    const safeAttempt = stripPrepaidDiscountPin(attempt);
    try {
      persistOrderAttempt(getAppendAttemptStorage(), storageKey, safeAttempt);
    } catch {
      prepaidAttemptRef.current = previous;
      return false;
    }
    prepaidAttemptRef.current = safeAttempt;
    prepaidAttemptKeyRef.current = storageKey;
    return true;
  };
  /** Intermediate prepaid states are persisted too: a request that runs under a
   * key the next run cannot replay can capture the same payment twice. */
  const requirePrepaidAttemptSaved = (attempt: PrepaidAttempt) => {
    if (!savePrepaidAttempt(attempt)) throw new OrderAttemptStorageError();
  };
  const clearPrepaidAttempt = () => {
    const completedAttempt = prepaidAttemptRef.current;
    const storageKey = prepaidAttemptKeyRef.current;
    prepaidAttemptRef.current = null;
    prepaidAttemptKeyRef.current = null;
    if (!completedAttempt || !storageKey) return;
    // The payment is already captured: report a cleanup problem without turning
    // a completed sale into a failure.
    if (!clearOrderAttempt(getAppendAttemptStorage(), storageKey, completedAttempt)) {
      console.error('Failed to close the prepaid retry attempt after the payment was captured');
    }
  };

  /** Records a payload-free order failure for the support-ticket flow. */
  const reportOrderFailure = (entry: { code: string; title: string; message: string; detail: string; status: number | null }) => {
    setSupportError({
      title: entry.title,
      subject: 'FloCafe order problem',
      code: entry.code,
      message: entry.message,
      payload: {
        event_code: entry.code,
        message: entry.detail,
        category: 'bug',
        diagnostics: { stage: 'order_place', http_status: entry.status, message: entry.detail },
      },
    });
    // Fire-and-forget remote diagnostics: a dismissed support prompt must still
    // leave a record. Swallow every failure so telemetry never surfaces a toast.
    void api.post('/diagnostics/event', {
      event_code: entry.code,
      severity: 'error',
      message: entry.detail,
      metadata: { detail: entry.detail, status: entry.status, stage: 'order_place' },
    }).catch(() => {});
    toast.error(entry.message);
  };

  const reportOrderStorageFailure = (title: string) => {
    const message = t('orderStorageUnavailable');
    reportOrderFailure({
      code: 'order.place.storage_unavailable',
      title,
      message,
      detail: 'New-order attempt could not be persisted before the request was sent',
      status: null,
    });
  };

  const reportOrderRequestFailure = (error: unknown, title: string) => {
    const { code, detail, status } = classifyOrderRequestFailure(error);
    const reason = orderRejectionReason(error);
    reportOrderFailure({ code, title, message: reason ? `${title}: ${reason}` : title, detail, status });
  };

  const currency = getCurrencySymbol(currentTenant?.currency || '', getCountryByCode(currentTenant?.country ?? '')?.locale);
  const { printBill, printKot } = usePrinterStore();
  const billingIsPrepaid = billingType === 'prepaid';
  const shouldTakePaymentNow = billingIsPrepaid;

  const printKotIfEnabled = async (order: Order) => {
    // Master kot_printing_enabled check gates both manual and automatic prints.
    if (!kotPrintingEnabled) return;
    if (!autoPrintKot) return;

    try {
      const printWarnings = await printKot(order, order.items ? { items: order.items } : undefined);
      showPrintWarningsToast(printWarnings);
    } catch (err) {
      if (err instanceof PrintSkippedError) { toast(err.message, { icon: '🖨️' }); return; }
      console.error('[POS] KOT print failed:', err);
      const msg = err instanceof Error ? err.message : 'print failed';
      const code = `print.kot.${msg.toLowerCase().includes('spool') ? 'spooler_timeout' : 'failed'}`;
      setSupportError({
        title: t('printingFailed'),
        subject: 'FloCafe printing problem',
        code,
        message: t('kotPrintFailed'),
        payload: { event_code: code, message: msg, category: 'printer', diagnostics: { order_id: order.id, stage: 'kot_print' } },
      });
      toast.error(formatKotErrorToast(msg, t('kotPrintFailed')));
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (window.electronAPI?.getWindowState) {
      window.electronAPI
        .getWindowState()
        .then((state) => {
          if (state && typeof state === 'object' && 'isMaximized' in state) {
            setFullscreen(Boolean(state.isMaximized || state.isFullScreen));
          }
        })
        .catch(() => {});

      if (window.electronAPI.onWindowStateChanged) {
        return window.electronAPI.onWindowStateChanged((state) => {
          setFullscreen(Boolean(state?.isMaximized || state?.isFullScreen));
        });
      }
      return;
    }

    const syncFullscreen = () => setFullscreen(document.fullscreenElement != null);
    syncFullscreen();
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (typeof window === 'undefined') return;

    if (window.electronAPI?.windowAction) {
      try {
        await window.electronAPI.windowAction('toggle-maximize');
      } catch {
        toast.error(t('fullscreenUnavailable'));
      }
      return;
    }

    if (typeof document === 'undefined') return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      toast.error(t('fullscreenUnavailable'));
    }
  }, [t]);

  const fetchLatestBill = async (billId: number): Promise<Bill> => {
    const { data } = await api.get(`/bills/${billId}`);
    return data.bill as Bill;
  };

  const printBillForTenant = async (bill: Bill, force = false, userRequested = false) => {
    if (!currentTenant) return;
    if (!force && !autoPrintBill) return;

    try {
      const printWarnings = await printBill(bill, currentTenant, userRequested ? { userRequested: true } : undefined);
      showPrintWarningsToast(printWarnings);
    } catch (err) {
      if (err instanceof PrintSkippedError) { toast(err.message, { icon: '🖨️' }); return; }
      // Non-fatal: print failure should not block the checkout flow.
      const msg = err instanceof Error ? err.message : 'print failed';
      const supportMessage = msg.startsWith('Receipt not printed:')
        ? 'Receipt not printed: unsupported financial row'
        : msg;
      const code = 'print.receipt.failed';
      setSupportError({
        title: t('printingFailed'),
        subject: 'FloCafe printing problem',
        code,
        message: t('receiptPrintFailed'),
        payload: { event_code: code, message: supportMessage, category: 'printer', diagnostics: { bill_id: bill.id, stage: 'receipt_print' } },
      });
      toast.error(formatReceiptErrorToast(msg, t('receiptPrintFailed')));
    }
  };

  const refreshTables = async () => {
    if (!isRestaurant || !tablesRequired) return;
    try {
      const { data } = await api.get('/tables?active=1');
      setTables(data.tables || []);
    } catch { /* ignore */ }
  };

  // Replay persisted append attempt on reload to recover lost in-flight responses.
  useEffect(() => {
    if (!activeUserId || appendRecoveryStartedUsersRef.current.has(activeUserId)) return;

    let pendingAttempt: AppendAttempt | null = null;
    try {
      pendingAttempt = readAppendAttempt(getAppendAttemptStorage(), { userId: activeUserId });
    } catch {
      return;
    }
    if (!pendingAttempt) return;

    appendRecoveryStartedUsersRef.current.add(activeUserId);
    addItemsAttemptRef.current = pendingAttempt;
    api.post(
      `/orders/${pendingAttempt.orderId}/items`,
      {
        items: pendingAttempt.items,
        special_instructions: pendingAttempt.specialInstructions,
      },
      { headers: { 'Idempotency-Key': pendingAttempt.idempotencyKey } },
    ).then(() => {
      const storage = getAppendAttemptStorage();
      if (!clearAppendAttempt(storage, pendingAttempt!)) throw new Error('Unable to clear append retry state');
      if (addItemsAttemptRef.current?.idempotencyKey !== pendingAttempt!.idempotencyKey) return;
      addItemsAttemptRef.current = null;
      // Do not clear cart or checkout state that may have been started while
      // recovery was in flight. A reload starts empty; any current UI is newer.
      toast.success(t('itemsAddedToOrder', { number: pendingAttempt!.orderNumber || pendingAttempt!.orderId }));
      refreshTables();
    }).catch((error: unknown) => {
      // A replay the server refused for good (bill closed, order gone) can never succeed:
      // forget it so it does not block this till; only a connection problem keeps it.
      if (isFinalAppendRefusal(error)) {
        clearAppendAttempt(getAppendAttemptStorage(), pendingAttempt!);
        if (addItemsAttemptRef.current?.idempotencyKey === pendingAttempt!.idempotencyKey) addItemsAttemptRef.current = null;
        return;
      }
      toast.error(t('addItemsFailed'));
    });
  // Runs once per user session to recover persisted append state.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeUserId]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        // 1. Fetch business settings first
        const settingsRes = await api.get('/settings/business');
        const d = settingsRes.data;
        setBillingType(d.billing_type === 'prepaid' ? 'prepaid' : 'postpaid');
        const isTablesRequired = typeof d.tables_required === 'boolean' ? d.tables_required : true;
        setTablesRequired(isTablesRequired);

        api.get('/settings/kot_printing_enabled')
          .then((res) => setKotPrintingEnabled(res.data.setting?.value !== 'false'))
          .catch(() => {});

        // 2. Fetch other menu data
        const requests: Promise<{ data: Record<string, unknown> }>[] = [
          api.get('/categories?active=1'),
          api.get('/products?active=1'),
        ];
        
        if (isRestaurant && isTablesRequired) {
          requests.push(api.get('/tables?active=1'));
        }
        
        const [catRes, prodRes, tableRes] = await Promise.all(requests);
        setCategories((catRes.data.categories as Category[]) || []);
        setProducts((prodRes.data.products as Product[]) || []);
        
        if (tableRes) {
          setTables((tableRes.data.tables as Table[]) || []);
        } else {
          setTables([]);
        }

        // 3. Fetch held orders conditionally
        if (isTablesRequired) {
          await heldOrders.fetchHeldOrders();
        }
      } catch {
        toast.error(t('menuLoadFailed'));
      }
    };
    fetchData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRestaurant, setBillingType, setTablesRequired, setKotPrintingEnabled]);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      api.get('/special-prices')
        .then(({ data }) => { if (!cancelled) setSpecials({ prices: data.prices || {}, active: data.active || [] }); })
        .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  // BackStreet: Special items (cashier types the name and price). Off until set up in Settings.
  const [specialItems, setSpecialItems] = useState<SpecialItemsConfig | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.get<SpecialItemsConfig>('/special-items')
      .then(({ data }) => { if (!cancelled) setSpecialItems(data); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const addSpecialItem = (station: 'kitchen' | 'bar', name: string, price: number) => {
    const productId = specialItems?.[station]?.productId;
    const hidden = products.find((p) => String(p.id) === String(productId));
    if (!hidden) { toast.error('Special items are not set up. Ask the owner (Settings → Special items).'); return; }
    cart.addItem(specialCartProduct(hidden, { name, price }), 1, [], '');
  };

  const shownProducts = useMemo(() => products.filter((p) => !isSpecialItemProduct(p)).map((p) => {
    const sp = specials.prices[String(p.id)];
    if (!sp) return p;
    const event = specials.active.find((a) => a.id === sp.eventId);
    return { ...p, price: sp.price, special_normal_price: Number(p.price), special_event: sp.eventName, special_show: event?.show_on_buttons !== false };
  }), [products, specials]);
  const specialBanner = specials.active.filter((a) => a.show_banner).map((a) => a.name);

  const handleProductClick = (product: Product) => {
    // Always open modal so user can add notes and adjust quantity
    setAddonProduct(product);
  };

  const handleQuickAdd = (product: Product) => {
    const requiredGroups = (product.addon_groups || []).filter(
      group => group.is_active && (group.is_required || group.min_selection > 0)
    );
    if (requiredGroups.length > 0) {
      setAddonProduct(product);
      return;
    }
    cart.addItem(product, 1, [], '');
  };

  const handleAddonAdd = (product: Product, quantity: number, addons: Addon[], instructions: string) => {
    cart.addItem(product, quantity, addons, instructions);
  };

  const handleEditItemSave = (_product: Product, quantity: number, addons: Addon[], instructions: string) => {
    if (!editingCartItem) return;
    cart.updateItemDetails(editingCartItem.id, quantity, addons, instructions);
  };

  // A modal already open means the scan (if one lands) isn't meant for the
  // product grid — e.g. it could be a barcode field inside that modal.
  const anyModalOpen = showTablePicker || showTabChoice || showToGo || showDestinationChoice || !!addonProduct || !!editingCartItem || !!checkoutTable
    || !!paymentBill || showCustomerPrompt || showPrepaidCheckout || cashDrawer.open
    || shift.openModalOpen || shift.closeModalOpen;

  useBarcodeScanner((code) => {
    const scan = resolveScannedProduct(code, products);
    if (scan) {
      if (scan.scaleBarcode) cart.addItem(scan.product, scan.quantity);
      else handleProductClick(scan.product);
    } else {
      toast.error(t('barcodeNotFound', { code }));
    }
  }, !anyModalOpen);

  const destinationMissing = () => isRestaurant && cart.orderType === 'dine_in' && tablesRequired
    && !cart.tableId && !cart.tabName && !pendingOrder;

  const promptForDestination = () => {
    if (destination === 'table') {
      toast(DESTINATION_PROMPT);
      setShowTablePicker(true);
    } else if (destination === 'tab') {
      toast(DESTINATION_PROMPT);
      setShowTabChoice(true);
    } else {
      setShowDestinationChoice(true);
    }
  };

  const handlePayNow = () => {
    if (pendingOrder) return;
    void placeOrder(true);
  };

  const handlePlaceOrder = () => placeOrder(false);

  // thenPay: send the order, then open the payment screen for its bill.
  // forceToGo: the cashier just chose To Go from the Pay prompt, before the cart state has re-rendered.
  const placeOrder = async (thenPay: boolean, forceToGo = false, thenPrintBill = false) => {
    if (submitting) return;
    if (cart.items.length === 0) {
      toast.error(t('cartEmpty'));
      return;
    }
    if (customerMandatory && !cart.customerId) {
      setShowCustomerPrompt(true);
      return;
    }
    if (!forceToGo && !pendingOrder && cart.orderType === 'takeaway' && !cart.tabName.trim()) {
      setPayAfterToGo(thenPay);
      setShowToGo(true);
      return;
    }
    if (!forceToGo && destinationMissing()) {
      setPayAfterDestination(thenPay);
      promptForDestination();
      return;
    }

    // Prepaid stores collect payment before finishing the order.
    if (shouldTakePaymentNow) {
      setShowPrepaidCheckout(true);
      return;
    }

    // Postpaid store / unpaid order → place order, kitchen gets the ticket, payment collected later
    setSubmitting(true);
    try {
      let orderForKot: Order;
      let createdOrder: Order | null = null;

      if (pendingOrder) {
        // Add new items to an existing order with a durable retry key.
        const newItems = cart.items.map((item) => ({
          product_id: item.product.id,
          ...specialItemFields(item.product),
          quantity: item.quantity,
          addons: item.addons.length > 0
            ? item.addons.map((a) => ({ id: a.id, name: a.name, price: a.price, quantity: a.quantity || 1 }))
            : null,
          special_instructions: item.special_instructions || null,
        }));
        const specialInstructions = cart.orderNotes || undefined;
        const itemFingerprint = buildAppendItemsFingerprint(pendingOrder.id, newItems, specialInstructions);
        const storage = getAppendAttemptStorage();
        const itemAttempt = await getOrCreateAppendAttemptSettling(storage, {
          userId: activeUserId || '',
          orderId: pendingOrder.id,
          fingerprint: itemFingerprint,
          createKey: newIdempotencyKey,
          items: newItems,
          specialInstructions,
          orderNumber: pendingOrder.order_number,
        }, (prior) => api.post(`/orders/${prior.orderId}/items`, { items: prior.items, special_instructions: prior.specialInstructions }, { headers: { 'Idempotency-Key': prior.idempotencyKey } }).then(() => undefined));
        addItemsAttemptRef.current = itemAttempt;
        const { data } = await api.post(
          `/orders/${pendingOrder.id}/items`,
          { items: newItems, special_instructions: specialInstructions },
          { headers: { 'Idempotency-Key': itemAttempt.idempotencyKey } },
        );
        toast.success(t('itemsAddedToOrder', { number: pendingOrder.order_number }));
        const updatedOrder = data.order as Order;
        const existingItemIds = new Set((pendingOrder.items || []).map((item) => Number(item.id)));
        const appendedItems = (updatedOrder.items || []).filter((item) => !existingItemIds.has(Number(item.id)));
        orderForKot = appendedItems.length > 0 ? { ...updatedOrder, items: appendedItems } : updatedOrder;
        if (!clearAppendAttempt(storage, itemAttempt)) throw new Error('Unable to clear append retry state');
        addItemsAttemptRef.current = null;
        setPendingOrder(null);
      } else {
        const orderPayload = {
          table_id: forceToGo ? null : cart.tableId,
          tab_name: (forceToGo ? useCartStore.getState().tabName : cart.tabName) || undefined,
          customer_id: forceToGo ? useCartStore.getState().customerId : cart.customerId,
          type: forceToGo ? 'takeaway' : cart.orderType,
          guest_count: cart.guestCount,
          special_instructions: (forceToGo || cart.orderType === 'takeaway'
            ? withReadyTime(forceToGo ? useCartStore.getState().togoReady : cart.togoReady, cart.orderNotes)
            : cart.orderNotes) || undefined,
          online_platform: cart.orderType === 'online' ? cart.onlinePlatform || undefined : undefined,
          external_order_id: cart.orderType === 'online' ? cart.externalOrderId || undefined : undefined,
          items: cart.items.map((item) => ({
            product_id: item.product.id,
            ...specialItemFields(item.product),
            quantity: item.quantity,
            addons: item.addons.length > 0
              ? item.addons.map((a) => ({ id: a.id, name: a.name, price: a.price, quantity: a.quantity || 1 }))
              : null,
            special_instructions: item.special_instructions || null,
          })),
        };
        const orderFingerprint = JSON.stringify(orderPayload);
        const priorOrderAttempt = readPostpaidAttempt();
        const orderAttempt: PostpaidAttempt = priorOrderAttempt?.userId === activeUserId && priorOrderAttempt.fingerprint === orderFingerprint
          ? priorOrderAttempt
          : { userId: activeUserId || '', fingerprint: orderFingerprint, idempotencyKey: newIdempotencyKey() };
        if (!savePostpaidAttempt(orderAttempt)) throw new OrderAttemptStorageError();
        const { data } = orderAttempt.order
          ? { data: { order: orderAttempt.order } }
          : await api.post('/orders', orderPayload, { headers: { 'Idempotency-Key': orderAttempt.idempotencyKey } });
        if (!orderAttempt.order && !savePostpaidAttempt({ ...orderAttempt, order: data.order as Order })) {
          throw new OrderAttemptStorageError();
        }
        if (!thenPay) toast.success(t('orderPlaced', { number: data.order.order_number }));
        orderForKot = data.order as Order;
        createdOrder = orderForKot;
        clearPostpaidAttempt();
      }

      if (cart.tableId) {
        try {
          const deleted = await heldOrders.removeHeldOrder(cart.tableId, cart.heldOrderId || undefined);
          if (!deleted) await heldOrders.fetchHeldOrders();
        } catch (heldOrderError) {
          // The order has already been placed. Do not turn a cleanup failure
          // into a failed sale or leave an unhandled promise in the console.
          console.error('Failed to clear held order after placing order', heldOrderError);
        }
      }
      cart.clearCart();
      setPendingDestination(null);
      setMobileCartOpen(false);
      await refreshTables();

      await printKotIfEnabled(orderForKot);
      if (thenPrintBill) await printCustomerBill(orderForKot.id);

      if (thenPay && createdOrder) {
        try {
          const { data: billData } = await api.post('/bills/generate', { order_id: createdOrder.id });
          setPaymentBill(billData.bill);
        } catch {
          toast.error(`${t('orderPlaced', { number: createdOrder.order_number })} ${t('generateBillFailed')}`);
        }
      }
    } catch (error) {
      if (error instanceof OrderAttemptStorageError) reportOrderStorageFailure(t('placeOrderFailed'));
      else if (await switchToOpenTableOrder(error)) { /* items kept; staff confirms with Add to … */ }
      else reportOrderRequestFailure(error, t('placeOrderFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * BackStreet: the table already has an open order (another device started it, or the table
   * list was stale). Keep the cart, open that order, and let staff add the items to it with one
   * more tap — instead of a second, hidden bill on the same table.
   */
  const switchToOpenTableOrder = async (error: unknown): Promise<boolean> => {
    const body = (error as { response?: { status?: number; data?: { code?: string; order_id?: number; table_number?: string } } })?.response;
    if (body?.status !== 409 || body.data?.code !== 'table_has_open_order' || !body.data.order_id) return false;
    try {
      clearPostpaidAttempt();
      const { data } = await api.get(`/orders/${body.data.order_id}`);
      const order = data.order as Order;
      cart.setOrderType('dine_in');
      setPendingDestination('table');
      cart.setGuestCount(order.guest_count || 1);
      setPendingOrder(order);
      await refreshTables();
      toast(`Table ${body.data.table_number ?? ''} already has an open order (#${String(order.order_number).split('-').pop()}). Your items are still in the cart: tap Add to add them to it.`, { icon: 'ℹ️', duration: 8000 });
      return true;
    } catch {
      return false;
    }
  };

  // Handle prepaid checkout - place order and pay in one step
  const handlePrepaidCheckout = async (payments: PrepaidPayment[], walletAmount: number, discount: PrepaidDiscount | null, partial = false) => {
    const isPrepaidCheckout = shouldTakePaymentNow || payNow;
    setPayNow(false);
    setShowPrepaidCheckout(false);
    setSubmitting(true);
    const orderItems = cart.items.map((item) => ({
      product_id: item.product.id,
      ...specialItemFields(item.product),
      quantity: item.quantity,
      addons: item.addons.length > 0
        ? item.addons.map((a) => ({ id: a.id, name: a.name, price: a.price, quantity: a.quantity || 1 }))
        : null,
      special_instructions: item.special_instructions || null,
    }));
    const paymentLines = payments
      .filter((p) => p.amount > 0)
      .map((p) => ({
        method: p.method,
        ...(p.payment_method_id !== undefined ? { payment_method_id: p.payment_method_id } : {}),
        amount: p.amount,
      }));
    if (walletAmount > 0) paymentLines.push({ method: 'wallet', amount: walletAmount });
    const paymentFingerprint = JSON.stringify({ payments: paymentLines, customer_id: cart.customerId });
    const cartFingerprint = JSON.stringify({
      table_id: cart.tableId,
      customer_id: cart.customerId,
      type: cart.orderType,
      guest_count: cart.guestCount,
      special_instructions: cart.orderNotes,
      online_platform: cart.orderType === 'online' ? cart.onlinePlatform : undefined,
      external_order_id: cart.orderType === 'online' ? cart.externalOrderId : undefined,
      items: orderItems,
    });
    let storedAttempt: PrepaidAttempt | null;
    try {
      storedAttempt = readPrepaidAttempt();
    } catch (error) {
      // An unreadable attempt cannot be safely replaced with a fresh key.
      if (!(error instanceof OrderAttemptStorageError)) throw error;
      reportOrderStorageFailure(t('processOrderFailed'));
      setSubmitting(false);
      return;
    }
    const existingAttempt = storedAttempt && storedAttempt.userId === activeUserId && storedAttempt.cartFingerprint === cartFingerprint
      && storedAttempt.orderIdempotencyKey && storedAttempt.paymentIdempotencyKey
      ? storedAttempt
      : null;
    const currentDiscount = discount && discount.value > 0 ? discount : null;
    const discountFingerprint = (value: PrepaidDiscount | null | undefined) => JSON.stringify(
      value ? { type: value.type, value: value.value, reason: value.reason } : null,
    );
    const discountChanged = !!existingAttempt
      && discountFingerprint(existingAttempt.discount) !== discountFingerprint(currentDiscount);
    const retryDiscount = currentDiscount;
    let attempt: PrepaidAttempt = existingAttempt
      ? {
        ...existingAttempt,
        discount: retryDiscount,
        bill: discountChanged ? undefined : existingAttempt.bill,
        paymentFingerprint,
        paymentIdempotencyKey: existingAttempt.paymentFingerprint === paymentFingerprint && !discountChanged
          ? existingAttempt.paymentIdempotencyKey
          : newIdempotencyKey(),
      }
      : {
        userId: activeUserId || '',
        cartFingerprint,
        paymentFingerprint,
        discount: discount && discount.value > 0 ? discount : null,
        orderIdempotencyKey: newIdempotencyKey(),
        paymentIdempotencyKey: newIdempotencyKey(),
      };
    // A lost payment response wins over a later UI edit: an already-settled or
    // unreadable bill must replay the original request. Resolving that before
    // the attempt is stored keeps the persisted keys identical to the keys the
    // request carries, even when a later write fails.
    let paymentMustBeReplayed = false;
    if (existingAttempt?.bill && discountChanged) {
      try {
        const { data: currentBillData } = await api.get(`/bills/${existingAttempt.bill.id}`);
        paymentMustBeReplayed = currentBillData.bill?.payment_status === 'paid';
      } catch {
        paymentMustBeReplayed = true;
      }
    }
    if (paymentMustBeReplayed && existingAttempt) {
      attempt = {
        ...attempt,
        discount: existingAttempt.discount,
        bill: existingAttempt.bill,
        paymentFingerprint: existingAttempt.paymentFingerprint,
        paymentIdempotencyKey: existingAttempt.paymentIdempotencyKey,
      };
    }
    // Persist the keys before the first order mutation. The server replays the
    // order response if this renderer loses the response or restarts.
    if (!savePrepaidAttempt(attempt)) {
      reportOrderStorageFailure(t('processOrderFailed'));
      setSubmitting(false);
      return;
    }
    let orderData: { order: Order };
    let billData: { bill: Bill };
    try {
      if (attempt.order) {
        orderData = { order: attempt.order };
      } else {
        const { data } = await api.post('/orders', {
          table_id: cart.tableId,
          customer_id: cart.customerId,
          type: cart.orderType,
          guest_count: cart.guestCount,
          special_instructions: cart.orderNotes || undefined,
          online_platform: cart.orderType === 'online' ? cart.onlinePlatform || undefined : undefined,
          external_order_id: cart.orderType === 'online' ? cart.externalOrderId || undefined : undefined,
          items: orderItems,
        }, { headers: { 'Idempotency-Key': attempt.orderIdempotencyKey } });
        orderData = data;
        requirePrepaidAttemptSaved({ ...attempt, order: data.order });
      }
      const orderId = orderData.order.id;

      // Apply discount before bill generation so bill totals reflect discounted net amounts.
      const effectiveDiscount = attempt.discount;
      const discountForRequest = effectiveDiscount && currentDiscount
        && discountFingerprint(effectiveDiscount) === discountFingerprint(currentDiscount)
        ? { ...effectiveDiscount, override_pin: currentDiscount.override_pin }
        : effectiveDiscount;
      let discountAlreadyApplied = false;
      if (!attempt.bill && (discountChanged || (effectiveDiscount && effectiveDiscount.value > 0)) && attempt.order) {
        try {
          const { data: currentOrderData } = await api.get(`/orders/${orderId}`);
          const serverDiscount = currentOrderData.order?.discount_type && Number(currentOrderData.order.discount_value) > 0
            ? {
              type: currentOrderData.order.discount_type,
              value: Number(currentOrderData.order.discount_value),
              reason: currentOrderData.order.discount_reason || undefined,
            }
            : null;
          discountAlreadyApplied = discountFingerprint(serverDiscount) === discountFingerprint(effectiveDiscount);
        } catch {
          // If the order cannot be read, retain the safe retry behavior below;
          // an approval PIN may be required to reapply an uncertain discount.
        }
      }
      if (!attempt.bill && !discountAlreadyApplied && (discountChanged || (effectiveDiscount && effectiveDiscount.value > 0))) {
        await api.patch(`/orders/${orderId}/discount`, {
          discount_type: discountForRequest?.type || 'percentage',
          discount_value: discountForRequest?.value || 0,
          discount_reason: discountForRequest?.reason,
          override_pin: discountForRequest?.override_pin,
        });
      }

      if (attempt.bill) {
        billData = { bill: attempt.bill };
      } else {
        const { data: generatedBill } = await api.post('/bills/generate', { order_id: orderId });
        billData = generatedBill;
        requirePrepaidAttemptSaved({ ...attempt, order: orderData.order, bill: generatedBill.bill });
      }

      // Record every split in one atomic request. The persisted bill/key pair
      // makes a lost response safe to retry without creating a second order.
      const paymentResponse = await api.post(
        `/bills/${billData.bill.id}/payments`,
        { payments: paymentLines, customer_id: billData.bill.customer_id ?? orderData.order.customer_id ?? null },
        { headers: { 'Idempotency-Key': attempt.paymentIdempotencyKey } },
      );
      const paidBill: Bill = paymentResponse.data?.bill || billData.bill;
      const pointsEarned = paymentResponse.data?.loyaltyPointsEarned > 0
        ? paymentResponse.data.loyaltyPointsEarned
        : 0;

      const keepBillOpen = partial && paidBill.payment_status === 'partial';
      if (paidBill.payment_status !== 'paid' && !keepBillOpen) {
        toast.error(t('paymentIncomplete', {
          amount: currencyFmt(Number(paidBill.balance) || 0),
        }));
        return;
      }

      const successMsg = keepBillOpen
        ? `Payment recorded. ${currencyFmt(Number(paidBill.balance) || 0)} left to pay.`
        : pointsEarned > 0
          ? t('orderPaidWithPoints', { number: orderData.order.order_number, points: pointsEarned })
          : t('orderPaid', { number: orderData.order.order_number });
      toast.success(successMsg);
      if (cart.tableId) {
        try {
          const deleted = await heldOrders.removeHeldOrder(cart.tableId, cart.heldOrderId || undefined);
          if (!deleted) await heldOrders.fetchHeldOrders();
        } catch (heldOrderError) {
          // The payment is complete; clearing the held-order record is cleanup.
          console.error('Failed to clear held order after payment', heldOrderError);
        }
      }
      cart.clearCart();
      clearPrepaidAttempt();
      setMobileCartOpen(false);
      await refreshTables();

      await printKotIfEnabled(orderData.order);

      if (keepBillOpen) {
        setPaymentBill(paidBill);
        return;
      }
      await printBillForTenant(paidBill, isPrepaidCheckout);
    } catch (error) {
      if (error instanceof OrderAttemptStorageError) reportOrderStorageFailure(t('processOrderFailed'));
      else reportOrderRequestFailure(error, t('processOrderFailed'));
    } finally {
      setSubmitting(false);
    }
  };


  const handleSelectAvailableTable = (tableId: string, customer?: { id: string; name: string; phone: string } | null) => {
    const cartCustomerWasInherited = cart.customerSource === 'reservation';

    if (pendingOrder && String(pendingOrder.table_id) !== String(tableId)) setPendingOrder(null);
    cart.setOrderType('dine_in');
    setPendingDestination('table');
    cart.setTableId(tableId);
    if (customer && (!cart.customerId || cartCustomerWasInherited)) {
      cart.setReservationCustomer({ ...customer, email: null, visits_count: 0, total_spent: 0, last_visit_at: null, country_code: '' });
    } else if (!customer && cartCustomerWasInherited) {
      cart.setCustomer(null);
    }
    setShowTablePicker(false);
  };

  const fetchActiveTableOrder = async (table: Table): Promise<Order | null> => {
    const known = table.current_order || table.activeOrder;
    if (known) {
      const { data } = await api.get(`/orders/${known.id}`);
      if (data.order && !['completed', 'cancelled'].includes(data.order.status)) return data.order as Order;
    }
    const { data } = await api.get(`/tables/${table.id}`);
    const active = data.table?.activeOrder || data.table?.current_order;
    if (!active) return null;
    const res = await api.get(`/orders/${active.id}`);
    return (res.data.order as Order) || null;
  };

  const handleSelectOccupiedTable = async (table: Table, openDirectly = false) => {
    const activeOrder = table.current_order || table.activeOrder || null;
    const activeCustomerId = activeOrder?.customer_id;
    const activeCustomerName = activeOrder?.customer?.name || t('anotherCustomer');

    if (
      cart.customerId != null &&
      activeCustomerId != null &&
      String(cart.customerId) !== String(activeCustomerId)
    ) {
      const shouldProceed = await confirm(
        t('customerMismatchWarning', { customer: activeCustomerName }),
        {
          title: t('customerMismatchTitle'),
          confirmLabel: t('proceedAnyway'),
        },
      );

      if (!shouldProceed) return;
    }

    setShowTablePicker(false);
    if (openDirectly) {
      try {
        const order = await fetchActiveTableOrder(table);
        if (order) {
          handleAddItemsToOrder(table, order);
          return;
        }
      } catch {
        toast.error(t('loadOrderFailed'));
        return;
      }
    }
    setCheckoutTable(table);
  };

  const [tableFromLink, setTableFromLink] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('table');
    if (!id) return;
    window.history.replaceState(null, '', window.location.pathname);
    queueMicrotask(() => setTableFromLink(id));
  }, []);
  useEffect(() => {
    if (!tableFromLink) return;
    const table = tables.find((tb) => String(tb.id) === tableFromLink);
    if (!table) return;
    queueMicrotask(() => { setTableFromLink(null); setCheckoutTable(table); });
  }, [tableFromLink, tables]);

  const handleNewTab = (name: string) => {
    setPendingOrder(null);
    cart.setTableId(null);
    cart.setOrderType('dine_in');
    cart.setTabName(name);
    setPendingDestination('tab');
    setShowTabChoice(false);
  };

  const handleOpenTab = (order: Order) => {
    cart.setTableId(null);
    cart.setOrderType('dine_in');
    cart.setTabName(order.tab_name || '');
    setPendingOrder(order);
    setPendingDestination('tab');
    setShowTabChoice(false);
  };

  const leaveExistingOrder = () => {
    if (pendingOrder) setPendingOrder(null);
  };

  const handleChooseTableMode = () => {
    if (destination !== 'table') {
      leaveExistingOrder();
      cart.setOrderType('dine_in');
      cart.setTabName('');
      cart.setTogoReady('');
    }
    setPendingDestination('table');
    setShowTablePicker(true);
  };

  const handleChooseTabMode = () => {
    if (destination !== 'tab') {
      leaveExistingOrder();
      cart.setTableId(null);
      cart.setOrderType('dine_in');
      cart.setTabName('');
      cart.setTogoReady('');
    }
    setPendingDestination('tab');
    setShowTabChoice(true);
  };

  // BackStreet: To Go asks for the name, phone and ready time first.
  const handleChooseToGo = () => {
    if (destination === 'togo' && pendingOrder) return;
    setShowToGo(true);
  };

  const handleStartToGo = ({ name, customer, ready }: ToGoChoice) => {
    if (destination !== 'togo') leaveExistingOrder();
    cart.setTableId(null);
    cart.setOrderType('takeaway');
    cart.setTabName(name);
    cart.setTogoReady(ready);
    cart.setCustomer(customer);
    setPendingDestination(null);
    setShowToGo(false);
    // "Pay" chose To Go: send the order now and open payment. The cart has not re-rendered
    // yet, so placeOrder reads the To Go details straight from the store.
    if (payAfterToGo) {
      setPayAfterToGo(false);
      void placeOrder(true, true);
    }
  };

  const handleAddToTab = (order: Order) => {
    cart.setTableId(null);
    cart.setOrderType(order.type === 'takeaway' ? 'takeaway' : 'dine_in');
    cart.setTabName(order.tab_name || '');
    setPendingOrder(order);
    setShowOpenTabs(false);
    toast.success(order.tab_name
      ? `Adding to tab: ${order.tab_name}. Pick items, then tap Add to tab.`
      : `Adding to To Go #${String(order.order_number).split('-').pop()}. Pick items, then send them.`);
  };

  const handlePayTab = async (order: Order) => {
    setPayingTabId(order.id);
    try {
      const { data } = await api.post('/bills/generate', { order_id: order.id });
      setShowOpenTabs(false);
      setPaymentBill(data.bill);
    } catch {
      toast.error(t('generateBillFailed'));
    } finally {
      setPayingTabId(null);
    }
  };

  const handleSelectHeldTable = async (tableId: string) => {
    try {
      const held = await heldOrders.restoreOrder(tableId);
      if (held) {
        setPendingOrder(null);
        cart.loadItems(held.items, tableId, held.customerId, held.guestCount, held.orderNotes, held.id);
        cart.setOrderType('dine_in');
      } else {
        await heldOrders.fetchHeldOrders();
        toast.error(t('loadOrderFailed'));
      }
    } catch {
      toast.error(t('loadOrderFailed'));
    } finally {
      setShowTablePicker(false);
      await refreshTables();
    }
  };

  const handleHoldTable = async (tableId: string) => {
    if (cart.items.length === 0) {
      toast.error(t('cartEmpty'));
      return;
    }
    const tableName = tables.find((t) => t.id === tableId)?.name || tableId;
    try {
      await heldOrders.holdOrder(tableId, cart.items, cart.customerId, cart.guestCount, cart.orderNotes);
      cart.clearCart();
      setShowTablePicker(false);
      toast.success(t('orderHeld', { tableName }));
      await refreshTables();
    } catch {
      toast.error(t('holdOrderFailed'));
    }
  };

  const handleAddItemsToOrder = (table: Table, order: Order) => {
    setCheckoutTable(null);
    cart.setTableId(table.id);
    cart.setOrderType('dine_in');
    setPendingDestination('table');
    cart.setGuestCount(order.guest_count || 1);
    cart.setOrderNotes(order.special_instructions || '');
    setPendingOrder(order);
    toast(`${t('addingItemsToOrder', { number: order.order_number })} ${t('placeOrderReady')}`, { icon: 'ℹ️' });
  };

  // Add cart items directly to existing order
  const handleAddCartToOrder = async (table: Table, order: Order) => {
    if (cart.items.length === 0) {
      toast.error(t('cartEmpty'));
      return;
    }
    setSubmitting(true);
    try {
      const items = cart.items.map((item) => ({
        product_id: item.product.id,
        ...specialItemFields(item.product),
        quantity: item.quantity,
        addons: item.addons.length > 0
          ? item.addons.map((a) => ({ id: a.id, name: a.name, price: a.price, quantity: a.quantity || 1 }))
          : null,
        special_instructions: item.special_instructions || null,
      }));
      const specialInstructions = order.special_instructions || undefined;
      const fingerprint = buildAppendItemsFingerprint(order.id, items, specialInstructions);
      const storage = getAppendAttemptStorage();
      const itemAttempt = await getOrCreateAppendAttemptSettling(storage, {
        userId: activeUserId || '',
        orderId: order.id,
        fingerprint,
        createKey: newIdempotencyKey,
        items,
        specialInstructions,
        orderNumber: order.order_number,
      }, (prior) => api.post(`/orders/${prior.orderId}/items`, { items: prior.items, special_instructions: prior.specialInstructions }, { headers: { 'Idempotency-Key': prior.idempotencyKey } }).then(() => undefined));
      addItemsAttemptRef.current = itemAttempt;
      const { data } = await api.post(`/orders/${order.id}/items`, {
        items,
        special_instructions: specialInstructions,
      }, { headers: { 'Idempotency-Key': itemAttempt.idempotencyKey } });
      // A resolved response is the confirmation boundary. Keep the durable
      // attempt through all network errors so a lost response can replay it.
      if (!clearAppendAttempt(storage, itemAttempt)) throw new Error('Unable to clear append retry state');
      addItemsAttemptRef.current = null;
      toast.success(t('itemsAddedToOrder', { number: order.order_number }));
      const updatedOrder = data.order as Order;
      const existingItemIds = new Set((order.items || []).map((item) => Number(item.id)));
      const appendedItems = (updatedOrder.items || []).filter((item) => !existingItemIds.has(Number(item.id)));
      await printKotIfEnabled(appendedItems.length > 0 ? { ...updatedOrder, items: appendedItems } : updatedOrder);
      cart.clearCart();
      setCheckoutTable(null);
      refreshTables();
    } catch (error: unknown) {
      toast.error(addItemsErrorText(error, t('addItemsFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  /** Bill for the customer to check before paying; creates the bill if the order has none yet. */
  const printCustomerBill = async (orderId: number | string) => {
    try {
      const { data } = await api.post('/bills/generate', { order_id: Number(orderId) });
      await printBillForTenant(await fetchLatestBill(data.bill.id), true, true);
    } catch {
      toast.error(t('receiptPrintFailed'));
    }
  };

  const printSplitBill = async (billId: number) => {
    try {
      await printBillForTenant(await fetchLatestBill(billId), true, true);
    } catch {
      toast.error(t('receiptPrintFailed'));
    }
  };

  const handlePaymentComplete = async () => {
    const bill = paymentBill; // capture before clearing state
    setPaymentBill(null);
    if (bill && pendingOrder && Number(bill.order_id) === Number(pendingOrder.id)) {
      setPendingOrder(null);
      if (cart.items.length === 0) {
        cart.setTableId(null);
        cart.setTabName('');
      }
    }
    setCheckoutTable(null);
    refreshTables();
    void refreshOpenTabs();

    if (bill) {
      let latest: Bill | null = null;
      try {
        latest = await fetchLatestBill(bill.id);
        await printBillForTenant(latest);
      } catch {
        toast.error(t('receiptPrintFailed'));
      }
      // BackStreet To Go: offer the receipt on Telegram when the customer gave a phone.
      const customer = (latest as (Bill & { customer?: { name?: string; phone?: string } | null }) | null)?.customer;
      if (latest && latest.order?.type === 'takeaway' && customer?.phone) {
        setTelegramReceipt({ bill: latest, phone: customer.phone, name: latest.order.tab_name || customer.name || 'the customer' });
      }
    }
  };

  const sendTelegramReceipt = async () => {
    if (!telegramReceipt) return;
    const text = receiptMessage(telegramReceipt.bill, currentTenant?.business_name || 'BackStreet');
    // Copy and open on the same tap, so the browser allows both.
    const copied = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'));
    window.open(telegramChatLink(telegramReceipt.phone), '_blank', 'noopener');
    setTelegramReceipt(null);
    try {
      await copied;
      toast.success('Receipt copied. In Telegram, tap the message box, paste, send.');
    } catch {
      toast.error('Could not copy the receipt. Print it instead.');
    }
  };

  const cartPanelProps = {
    tables,
    currency,
    submitting,
    onPlaceOrder: handlePlaceOrder,
    onPayNow: handlePayNow,
    destination,
    showTableOption: tablesRequired,
    onSelectTable: handleChooseTableMode,
    onSelectTab: handleChooseTabMode,
    onSelectToGo: handleChooseToGo,
    onClearCart: () => setPendingOrder(null),
    onPayExisting: () => {
      if (!pendingOrder) return;
      const table = pendingOrder.table_id ? tables.find((tb) => tb.id === pendingOrder.table_id) : null;
      if (table) setCheckoutTable(table);
      else void handlePayTab(pendingOrder);
    },
    onShowTabs: () => { void refreshOpenTabs(); void refreshTables(); setShowOpenTabs(true); },
    openTabCount: openTabs.length + tables.filter((tb) => tb.current_order || tb.activeOrder).length,
    onEditItem: setEditingCartItem,
    existingOrder: pendingOrder,
    onPrintBill: pendingOrder ? () => { void printCustomerBill(pendingOrder.id); } : undefined,
    onSendAndPrintBill: () => { void placeOrder(false, false, true); },
  };

  const itemCount = cart.itemCount();

  return (
    <>
      {supportError && (
        <div className="fixed bottom-4 start-4 z-50 w-[min(28rem,calc(100vw-2rem))] rounded-xl border border-red-200 bg-card p-4 shadow-xl">
          {sentTicketId ? (
            <>
              <p className="font-semibold text-red-800">{tSupport('requestQueued')}</p>
              {delivery.status === 'delivered' && delivery.supportCode ? (
                <>
                  <p className="mt-1 text-sm font-semibold text-foreground">{tSupport('supportCode')}: <Ltr as="span" className="font-mono">{delivery.supportCode}</Ltr></p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{tSupport('supportCodeHint')}</p>
                </>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {delivery.status === 'failed' ? tSupport('stillQueuedLocally') : tSupport('confirmingDelivery')}
                </p>
              )}
              <div className="mt-3">
                <button className="rounded border px-3 py-2 text-sm" onClick={() => { setSupportError(null); setSentTicketId(null); }}>{tSupport('dismiss')}</button>
              </div>
            </>
          ) : (
            <>
              <p className="font-semibold text-red-800">{supportError.title}</p>
              <p className="mt-1 text-sm text-muted-foreground">{supportError.message}</p>
              {typeof supportError.payload.diagnostics === 'object' && supportError.payload.diagnostics && 'message' in (supportError.payload.diagnostics as Record<string, unknown>) ? (
                <p className="mt-1 text-xs text-muted-foreground">{String((supportError.payload.diagnostics as Record<string, unknown>).message)}</p>
              ) : null}
              <details className="mt-2 text-xs text-muted-foreground">
                <summary className="cursor-pointer">{tSupport('showPayload')}</summary>
                <Ltr as="pre" className="mt-2 max-h-32 overflow-auto rounded bg-muted p-2">{JSON.stringify(
                  diagnosticsPreview
                    ? { ...supportError.payload, diagnostics: { ...(supportError.payload.diagnostics as Record<string, unknown> | undefined), ...diagnosticsPreview } }
                    : supportError.payload,
                  null, 2,
                )}</Ltr>
              </details>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  className="rounded bg-brand px-3 py-2 text-sm font-medium text-white"
                  onClick={async () => {
                    const clientTicketId = crypto.randomUUID();
                    try {
                      await api.post('/support-ticket', {
                        ...supportError.payload,
                        subject: supportError.subject,
                        correlation_id: crypto.randomUUID(),
                        client_ticket_id: clientTicketId,
                      });
                      toast.success(tSupport('queued'));
                      setSentTicketId(clientTicketId);
                    } catch {
                      toast.error(t('supportRequestQueueFailed'));
                    }
                  }}
                >{tSupport('getHelp')}</button>
                {AI_HELP_PROVIDERS.map((provider) => (
                  <button
                    key={provider.id}
                    className="rounded border px-3 py-2 text-sm"
                    onClick={() => {
                      window.open(provider.url, '_blank', 'noopener,noreferrer');
                      void (async () => {
                        const diagnosticsMessage = typeof supportError.payload.message === 'string'
                          ? supportError.payload.message
                          : undefined;
                        const copied = await copyPrinterDiagnostic(supportError.message, diagnosticsMessage);
                        toast(copied ? tSupport('askAiCopied', { provider: provider.label }) : tSupport('askAiCopyFailed', { provider: provider.label }), { icon: copied ? '📋' : 'ℹ️' });
                      })();
                    }}
                  >{tSupport('askAi')} · {provider.label}</button>
                ))}
                <button className="rounded border px-3 py-2 text-sm" onClick={() => setSupportError(null)}>{tSupport('dismiss')}</button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Main content area */}
      <div className="pos-reference-font pos-cashier-preview flex flex-1 min-h-0 overflow-hidden bg-[#0b0f17] gap-0 text-slate-100">
        <div className="flex min-w-0 flex-1 flex-col">
      <PosTopbar
        tables={tables}
        onShowTablePicker={() => setShowTablePicker(true)}
        onShowCashMovement={cashDrawer.openModal}
        // Re-fetch on entry: the mount snapshot can be hours stale on a
        // multi-terminal POS (backend still guards stale operations). On a
        // load failure offer nothing — unknown state is not "no shift".
        onShowShift={async () => {
          const result = await shift.refresh();
          if (result.status !== 'ok') return;
          if (result.error) {
            toast.error(result.error || shift.shiftLoadFailedMessage);
            return;
          }
          router.push(result.session ? '/cash?go=close' : '/cash?go=open');
        }}
        shiftHasOpenSession={!!shift.session}
        shiftLoading={shift.loading}
        shiftError={shift.error}
        canUseShift={canUseShift}
        fullscreen={fullscreen}
        onToggleFullscreen={toggleFullscreen}
        canArrange={tenantCan(currentTenant, 'catalog.manage')}
        onOpenSearch={() => setSearchOpen(true)}
      />
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!shiftGate.blocked && <OvernightShiftOverlay gate={shiftGate.gate} canClose={tenantCan(currentTenant, 'cash.shifts.close')} />}
        {shiftGate.blocked && (
          <ShiftRequiredOverlay canOpenShift={tenantCan(currentTenant, 'cash.shifts.open')} recentlyClosed={shiftGate.gate?.recently_closed ?? null} onCheckAgain={() => { void shiftGate.refresh(); }} />
        )}
        {/* Product Grid — full width on mobile, flex-1 on desktop */}
        <div className="flex-1 min-w-0 h-full flex flex-col">
          {specialBanner.length > 0 && (
            <div role="status" className="mx-3 mt-2 rounded-xl bg-amber-400 px-4 py-2 text-center text-lg font-black text-black">
              🎉 {specialBanner.join(' + ')} on now: special prices
            </div>
          )}
          <ProductGrid
            categories={categories}
            products={shownProducts}
            selectedCategory={selectedCategory}
            setSelectedCategory={setSelectedCategory}
            search={search}
            setSearch={setSearch}
            searchOpen={searchOpen}
            setSearchOpen={setSearchOpen}
            currency={currency}
            canArrange={tenantCan(currentTenant, 'catalog.manage')}
            onOrderSaved={async () => { const response = await api.get('/products?active=1'); setProducts((response.data.products as Product[]) || []); }}
            onProductClick={handleProductClick}
            onQuickAdd={handleQuickAdd}
            specialItems={specialItems?.enabled && specialItems.can_add ? specialItems : null}
            onAddSpecial={addSpecialItem}
          />
        </div>

        </div>
        </div>

        {/* Desktop Cart — always open, hidden on mobile */}
        <div className="hidden md:flex md:w-[25%] md:min-w-[220px] md:max-w-[320px] md:shrink-0 h-full min-h-0 overflow-hidden border-l border-[#1e293b] bg-[#131d31]">
          <CartPanel {...cartPanelProps} />
        </div>
      </div>

      {/* Mobile: Floating Cart Button + Bottom Sheet — outside flex container */}
      <Drawer open={mobileCartOpen} onOpenChange={setMobileCartOpen}>
        <DrawerTrigger asChild>
          <button className="touch-target fixed bottom-5 end-5 z-40 w-14 h-14 bg-brand text-white rounded-full shadow-lg hover:bg-brand-hover active:bg-brand-hover transition-colors md:hidden" aria-label={t('cart')}>
            <ShoppingCart size={22} />
            {itemCount > 0 && (
              <span className="absolute -top-0.5 -end-0.5 bg-red-500 text-white text-xs w-5 h-5 rounded-full flex items-center justify-center font-bold">
                {itemCount}
              </span>
            )}
          </button>
        </DrawerTrigger>
        <DrawerContent className="max-h-[85vh]">
          <div className="overflow-y-auto max-h-[80vh] px-2 pb-2">
            <CartPanel {...cartPanelProps} variant="drawer" />
          </div>
        </DrawerContent>
      </Drawer>

      {/* Modals */}
      <CashDrawerMovementModal model={cashDrawer} />
      {isRestaurant && showTabChoice && (
        <TabChoiceModal
          initialName={pendingOrder ? '' : cart.tabName}
          onNewTab={handleNewTab}
          onOpenTab={handleOpenTab}
          onClose={() => setShowTabChoice(false)}
        />
      )}

      {showToGo && (
        <ToGoModal
          initialName={pendingOrder ? '' : cart.tabName}
          initialCustomer={pendingOrder ? null : cart.customer}
          initialReady={pendingOrder ? '' : cart.togoReady}
          onStart={handleStartToGo}
          onClose={() => setShowToGo(false)}
        />
      )}

      {telegramReceipt && (
        <div className="fixed inset-x-0 bottom-4 z-50 flex justify-center px-4" data-testid="telegram-receipt">
          <div className="flex w-full max-w-md items-center gap-3 rounded-2xl border-2 border-[#3b73f0] bg-[#0f1729] p-3 text-[#e5e9f2] shadow-xl">
            <Send size={22} className="shrink-0 text-[#60a5fa]" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[16px] font-black text-white">Receipt for {telegramReceipt.name}</p>
              <p className="text-[13px] text-[#a9b9dd]">Opens their Telegram chat. Tap paste, then send.</p>
            </div>
            <button type="button" onClick={() => { void sendTelegramReceipt(); }}
              className="h-12 shrink-0 rounded-xl bg-[#2563eb] px-4 text-[16px] font-black text-white">Telegram</button>
            <button type="button" onClick={() => setTelegramReceipt(null)} aria-label="Skip the Telegram receipt"
              className="flex h-12 w-10 shrink-0 items-center justify-center rounded-xl border-2 border-[#3d4f7c] bg-[#22325a]"><X size={18} /></button>
          </div>
        </div>
      )}

      {isRestaurant && showDestinationChoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => { setShowDestinationChoice(false); setPayAfterDestination(false); }}>
          <div role="dialog" aria-modal="true" aria-labelledby="destination-choice-title" data-testid="destination-choice"
            className="w-full max-w-md rounded-2xl border-2 border-[#3d4f7c] bg-[#0f1729] p-5 text-[#e5e9f2]" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 flex items-start justify-between gap-3">
              <h3 id="destination-choice-title" className="text-[20px] font-black leading-tight text-white">{DESTINATION_PROMPT}</h3>
              <button type="button" onClick={() => { setShowDestinationChoice(false); setPayAfterDestination(false); }} aria-label={t('close')}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[#3d4f7c] bg-[#22325a]"><X size={20} /></button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {([
                ...(tablesRequired ? [['Table', handleChooseTableMode] as const] : []),
                ['Tab', handleChooseTabMode] as const,
                ['To Go', handleChooseToGo] as const,
              ]).map(([label, choose]) => (
                <button key={label} type="button" onClick={() => {
                  setShowDestinationChoice(false);
                  choose();
                  if (label === 'To Go' && payAfterDestination) setPayAfterToGo(true);
                  setPayAfterDestination(false);
                }}
                  className="flex h-16 items-center justify-center rounded-xl border-2 border-[#4a5f92] bg-[#22325a] text-[18px] font-black uppercase text-white hover:bg-[#2b3d68] active:scale-95">
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-3 text-[14px] font-semibold text-[#a9b9dd]">Your cart stays as it is.</p>
          </div>
        </div>
      )}

      {isRestaurant && showTablePicker && (
        <TablePickerModal
          tables={tables}
          selectedTableId={cart.tableId}
          onSelectAvailable={handleSelectAvailableTable}
          onSelectOccupied={(table) => { void handleSelectOccupiedTable(table, true); }}
          onSelectHeld={handleSelectHeldTable}
          onPlaceOrder={handlePlaceOrder}
          onHoldTable={handleHoldTable}
          onClose={() => setShowTablePicker(false)}
        />
      )}

      {addonProduct && (
        <AddonModal
          product={addonProduct}
          currency={currency}
          onAdd={handleAddonAdd}
          onClose={() => setAddonProduct(null)}
        />
      )}

      {editingCartItem && cartAction === null && (
        <CartItemPanel item={editingCartItem} hasOptions={(editingCartItem.product.addon_groups || []).some((g) => g.is_active)}
          onClose={() => setEditingCartItem(null)}
          onQuantity={(q) => {
            if (q <= 0) { cart.removeItem(editingCartItem.id); setEditingCartItem(null); return; }
            cart.updateQuantity(editingCartItem.id, q);
            setEditingCartItem({ ...editingCartItem, quantity: q });
          }}
          onPick={(action) => {
            if (action === 'remove') { cart.removeItem(editingCartItem.id); setEditingCartItem(null); return; }
            setCartAction(action);
          }} />
      )}
      {editingCartItem && cartAction === 'note' && (
        <CartNoteDialog name={`${editingCartItem.quantity} × ${editingCartItem.product.name}`} initial={editingCartItem.special_instructions}
          onClose={() => setCartAction(null)}
          onSave={(note) => {
            cart.updateItemDetails(editingCartItem.id, editingCartItem.quantity, editingCartItem.addons, note);
            setEditingCartItem(null); setCartAction(null);
          }} />
      )}
      {editingCartItem && cartAction === 'change' && (
        <ChangeItemDialog notSent item={{ quantity: editingCartItem.quantity, product_name: editingCartItem.product.name }}
          onClose={() => setCartAction(null)}
          onChange={async (product, note) => {
            const old = editingCartItem;
            cart.removeItem(old.id);
            setEditingCartItem(null); setCartAction(null);
            if ((product.addon_groups || []).some((g) => g.is_active)) { setAddonProduct(product); return; }
            cart.addItem(product, old.quantity, [], note || old.special_instructions);
          }} />
      )}
      {editingCartItem && cartAction === 'options' && (
        <AddonModal
          product={editingCartItem.product}
          currency={currency}
          mode="edit"
          initialQuantity={editingCartItem.quantity}
          initialAddons={editingCartItem.addons}
          initialInstructions={editingCartItem.special_instructions}
          onAdd={handleEditItemSave}
          onClose={() => { setEditingCartItem(null); setCartAction(null); }}
        />
      )}

      {checkoutTable && (
        <TableCheckoutModal
          table={checkoutTable}
          currency={currency}
          cartItemCount={cart.itemCount()}
          onClose={() => setCheckoutTable(null)}
          onAddItems={handleAddItemsToOrder}
          onPayment={(bill) => { setCheckoutTable(null); setPaymentBill(bill); }}
          onAddCartToOrder={handleAddCartToOrder}
          onPrintBill={(order, bill) => (bill ? printSplitBill(bill.id) : printCustomerBill(order.id))}
          tables={tables}
          onTablesChanged={() => { void refreshTables(); }}
        />
      )}

      {showOpenTabs && (
        <OpenTabsModal
          tabs={openTabs}
          tables={tables}
          onOpenTable={(table) => { setShowOpenTabs(false); void handleSelectOccupiedTable(table); }}
          now={tabsNow}
          payingOrderId={payingTabId}
          onAddItems={handleAddToTab}
          onPay={handlePayTab}
          onClose={() => setShowOpenTabs(false)}
        />
      )}

      {paymentBill && (
        <PaymentModal
          bill={paymentBill}
          currency={currency}
          onClose={() => setPaymentBill(null)}
          onPaid={handlePaymentComplete}
          onBillUpdate={(updated) => setPaymentBill(updated)}
        />
      )}

      {showCustomerPrompt && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-card rounded-2xl p-5 w-full max-w-sm">
            <div className="flex justify-between items-center mb-4">
              <h3 className="text-lg font-bold">{t('selectCustomer')}</h3>
              <button onClick={() => setShowCustomerPrompt(false)} className="touch-target rounded-full text-gray-400 hover:text-muted-foreground active:bg-muted" aria-label={t('close')}>
                <X size={20} />
              </button>
            </div>
            <p className="text-sm text-muted-foreground mb-4">{t('customerRequiredBeforeOrder')}</p>
            <CustomerSearch onSelected={() => setShowCustomerPrompt(false)} />
          </div>
        </div>
      )}

      {ConfirmDialog}

      {/* Prepaid Checkout Modal - Payment BEFORE order is placed */}
      {showPrepaidCheckout && (
        <PrepaidCheckoutModal
          currency={currency}
          onClose={() => { setShowPrepaidCheckout(false); setPayNow(false); }}
          onConfirm={handlePrepaidCheckout}
        />
      )}

    </>
  );
}
