import { Router, Request, Response } from 'express';
import QRCode from 'qrcode';
import { getDatabase } from '../db';
import { hasPermission, requireAnyPermission, requirePermission } from '../services/authorization';
import { storeCashPhoto } from './cash-handover';
import { PurchasingAiError, purchasingAiReady, understandSpoken } from '../services/purchasing-ai';
import { createVendorLink, messageLines, vendorLinkStatus } from '../services/vendor-order-link';
import { garnishGrid, garnishView, saveGarnish, saveGarnishGrid, setDishKhmerNames } from '../services/garnish';
import { hasVendorQr, payBill, paymentPhoto, paymentsOf, saveVendorQr, vendorQr } from '../services/purchase-payments';
import { PurchasingPhoneError, CODE_MINUTES as PHONE_CODE_MINUTES, allowedPeople as phoneAllowedPeople, createCode as createPhoneCode, listPhones, removePhone } from '../services/purchasing-phone';
import { arrivingOrders, doorCheck, doorPaymentOf, invoicePhoto, invoicesOf, payAtDoor } from '../services/purchase-delivery';
import { langOf, setLangOf } from '../services/purchase-list';
import { makeOrder, onHand, saveCounts, setLevels, spotCheck, suggestLevels, toOrder } from '../services/purchase-count';
import { saveTicket } from '../services/purchase-tickets';
import { addLines, areaList, areaOf, isArea, managerList, markDone, moveLine, resolveLine, returnMissingToList, sendList, setAllPicked, setAreaOf, setLineQuantity, setPicked, type Area } from '../services/purchase-list';
import {
  PurchasingError,
  addVendorItems,
  cancelPurchaseOrder,
  createMarketPurchase,
  createOtherPurchase,
  createPurchaseOrder,
  createPurchasingVendor,
  getPurchaseOrder,
  listCategories,
  listPurchaseOrders,
  listPurchasingVendors,
  listVendorItems,
  markOrdered,
  receivePurchaseOrder,
  rememberWord,
  searchPurchasableItems,
  setSupplyCategory,
  suggestFromSales,
  tillCheck,
  markPurchasePaid,
  listUnpaidBills,
  updatePurchaseOrder,
  updatePurchasingVendor,
  type TillCheck,
} from '../services/purchasing';

const router = Router();

const ANY_PURCHASING = ['purchasing.order', 'purchasing.receive', 'purchasing.vendors.manage'] as const;
const anyPurchasing = requireAnyPermission(...ANY_PURCHASING);

function userId(req: Request): string {
  const id = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
  if (!id) throw new PurchasingError(401, 'Authentication required');
  return id;
}

function orderId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new PurchasingError(400, 'Invalid order id');
  return id;
}

function till(req: Request): TillCheck {
  return tillCheck(getDatabase(), hasPermission(userId(req), 'cash.movements.manage'));
}

function send(res: Response, error: unknown): void {
  const status = typeof error === 'object' && error && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number'
    ? (error as { statusCode: number }).statusCode : 500;
  if (status >= 500) {
    console.error('[Purchasing]', error);
    res.status(500).json({ error: 'Internal server error' });
    return;
  }
  const body: Record<string, unknown> = { error: error instanceof Error ? error.message : 'Request failed' };
  if (error instanceof PurchasingError) {
    if (error.code) body.code = error.code;
    if (error.details && typeof error.details === 'object') Object.assign(body, error.details);
  }
  res.status(status).json(body);
}

function handle(fn: (req: Request, res: Response) => void) {
  return (req: Request, res: Response) => {
    try { fn(req, res); } catch (error) { send(res, error); }
  };
}

/* ── what this person may do ──────────────────────────────────────────── */

router.get('/me', anyPurchasing, handle((req, res) => {
  const me = userId(req);
  const person = getDatabase().prepare('SELECT name, role FROM users WHERE id = ?').get(me) as { name: string; role: string } | undefined;
  res.json({
    name: person?.name ?? null,
    role: person?.role ?? null,
    can_order: hasPermission(me, 'purchasing.order'),
    can_receive: hasPermission(me, 'purchasing.receive'),
    can_manage_vendors: hasPermission(me, 'purchasing.vendors.manage'),
    list_area: areaOf(me),
    lang: langOf(me),
    phone: Boolean((req as Request & { user?: { purchasingPhone?: string } }).user?.purchasingPhone),
    can_manage_phones: hasPermission(me, 'office.manage') && !(req as Request & { user?: { purchasingPhone?: string } }).user?.purchasingPhone,
    ai: purchasingAiReady(),
    till: till(req),
  });
}));

/** What was said → lines matched to the inventory, by AI. Saves nothing. */
router.post('/understand', anyPurchasing, (req: Request, res: Response) => {
  understandSpoken(getDatabase(), { text: req.body?.text, withPrice: req.body?.with_price === true, userId: userId(req) })
    .then((result) => res.json(result))
    .catch((error) => {
      if (error instanceof PurchasingAiError) res.status(error.statusCode).json({ error: error.message });
      else { console.error('[purchasing] understand failed', error); res.status(500).json({ error: 'Internal server error' }); }
    });
});

/* ── orders ───────────────────────────────────────────────────────────── */

router.get('/orders', anyPurchasing, handle((req, res) => {
  res.json({ orders: listPurchaseOrders(getDatabase(), { status: req.query.status, kind: req.query.kind, limit: req.query.limit, payment: req.query.payment, vendor_id: req.query.vendor_id }) });
}));

router.get('/orders/:id', anyPurchasing, handle((req, res) => {
  const id = orderId(req.params.id);
  const db = getDatabase();
  const order = getPurchaseOrder(db, id) as ReturnType<typeof getPurchaseOrder> & { door_checked_at?: string | null; door_checked_by?: string | null };
  const doorBy = order.door_checked_by ? (db.prepare('SELECT name FROM users WHERE id = ?').get(order.door_checked_by) as { name?: string } | undefined)?.name ?? null : null;
  res.json({ order, vendor_link: vendorLinkStatus(db, id), invoices: invoicesOf(db, id), door: order.door_checked_at ? { checked_at: order.door_checked_at, by_name: doorBy } : null, door_payment: doorPaymentOf(db, id), payments: paymentsOf(db, id), vendor_qr: hasVendorQr(db, (order as { vendor_id?: string | null }).vendor_id ?? null) });
}));

/** A new 7-day link the vendor opens without a login (older links for this order stop working). */
router.post('/orders/:id/vendor-link', requirePermission('purchasing.order'), handle((req, res) => {
  const id = orderId(req.params.id);
  const link = createVendorLink(getDatabase(), id);
  // TELEGRAM_ORDER_APP = "bot_username/app_name" (a Telegram Mini App): the supplier gets a t.me link and the
  // order opens inside Telegram, so our web address is not in the message.
  const app = (process.env.TELEGRAM_ORDER_APP || '').trim();
  const telegram_url = /^[A-Za-z0-9_]{3,64}\/[A-Za-z0-9_]{1,64}$/.test(app) ? `https://t.me/${app}?startapp=${link.token}` : null;
  res.status(201).json({ path: `/vendor-order?t=${link.token}`, telegram_url, expires_at: link.expires_at, order: getPurchaseOrder(getDatabase(), id), message_lines: messageLines(getDatabase(), id) });
}));

router.post('/orders', requirePermission('purchasing.order'), handle((req, res) => {
  res.status(201).json({ order: createPurchaseOrder(getDatabase(), req.body || {}, userId(req)) });
}));

router.put('/orders/:id', requirePermission('purchasing.order'), handle((req, res) => {
  res.json({ order: updatePurchaseOrder(getDatabase(), orderId(req.params.id), req.body || {}, userId(req)) });
}));

router.post('/orders/:id/ordered', requirePermission('purchasing.order'), handle((req, res) => {
  res.json({ order: markOrdered(getDatabase(), orderId(req.params.id), (req.body || {}).sent_via) });
}));

router.post('/orders/:id/cancel', requirePermission('purchasing.order'), handle((req, res) => {
  const id = orderId(req.params.id);
  const order = cancelPurchaseOrder(getDatabase(), id, userId(req));
  res.json({ order, back_on_list: returnMissingToList(getDatabase(), id, userId(req)) });
}));

router.post('/orders/:id/receive', requirePermission('purchasing.receive'), handle((req, res) => {
  const id = orderId(req.params.id);
  const order = receivePurchaseOrder(getDatabase(), id, req.body || {}, till(req), userId(req));
  // Short or not delivered: back on the next list (kitchen or bar), so nobody has to remember it.
  const back = returnMissingToList(getDatabase(), id, userId(req));
  res.json({ order, back_on_list: back });
}));

router.post('/orders/:id/pay', requirePermission('purchasing.receive'), handle((req, res) => {
  res.json({ order: markPurchasePaid(getDatabase(), orderId(req.params.id), req.body || {}, till(req), userId(req)) });
}));

/** Pay a bill still owed: QR (screenshot) or cash from the till (cashier PIN, bill photo). */
router.post('/orders/:id/pay-bill', requirePermission('purchasing.receive'), (req: Request, res: Response) => {
  let id: number;
  try { id = orderId(req.params.id); } catch (error) { send(res, error); return; }
  const body = req.body ?? {};
  payBill(getDatabase(), id, { method: body.method, reference: body.reference, photo: body.photo, pin: body.pin }, userId(req))
    .then((payment) => res.json({ payment, order: getPurchaseOrder(getDatabase(), id) }))
    .catch((error) => send(res, error));
});

router.get('/orders/:id/payments/:payment/photo', anyPurchasing, handle((req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ photo: paymentPhoto(getDatabase(), orderId(req.params.id), req.params.payment) });
}));

/** Each supplier's QR code to pay them (a photo of their QR sign), saved once. */
router.get('/vendors/:id/pay-qr', anyPurchasing, handle((req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ qr: vendorQr(getDatabase(), String(req.params.id)) });
}));
router.put('/vendors/:id/pay-qr', requirePermission('purchasing.receive'), handle((req, res) => {
  saveVendorQr(getDatabase(), String(req.params.id), req.body?.photo, userId(req));
  res.json({ ok: true });
}));

router.get('/bills/unpaid', anyPurchasing, handle((req, res) => {
  const vendor = typeof req.query.vendor_id === 'string' && req.query.vendor_id ? req.query.vendor_id : null;
  res.json({ bills: listUnpaidBills(getDatabase(), vendor) });
}));

router.post('/market', requirePermission('purchasing.receive'), handle((req, res) => {
  res.status(201).json({ order: createMarketPurchase(getDatabase(), req.body || {}, till(req), userId(req)) });
}));

router.post('/other', requirePermission('purchasing.receive'), handle((req, res) => {
  res.status(201).json({ order: createOtherPurchase(getDatabase(), req.body || {}, till(req), userId(req)) });
}));

/** Bought: one receipt = one ticket (Market / Staff food / Other), finished with the cashier's PIN. */
router.post('/ticket', anyPurchasing, (req: Request, res: Response) => {
  saveTicket(getDatabase(), req.body || {}, userId(req))
    .then((order) => res.status(201).json({ order }))
    .catch((error) => send(res, error));
});

router.post('/photos', anyPurchasing, handle((req, res) => {
  const body = req.body || {};
  res.status(201).json({ media: storeCashPhoto(getDatabase(), { kind: 'purchase_receipt', data: body.data, sessionId: null, userId: userId(req), idempotencyKey: null }) });
}));

router.get('/suggestions', anyPurchasing, handle((req, res) => {
  res.json(suggestFromSales(getDatabase(), { days: req.query.days, cover: req.query.cover, area: req.query.area }));
}));

/* ── items ────────────────────────────────────────────────────────────── */

router.get('/items', anyPurchasing, handle((req, res) => {
  res.json(searchPurchasableItems(getDatabase(), req.query.q, userId(req)));
}));

router.post('/words', anyPurchasing, handle((req, res) => {
  const body = req.body || {};
  rememberWord(getDatabase(), body.word, body.supply_id, userId(req));
  res.json({ ok: true });
}));

router.get('/categories', anyPurchasing, handle((_req, res) => {
  res.json({ categories: listCategories(getDatabase()) });
}));

router.put('/items/:id/category', requirePermission('purchasing.vendors.manage'), handle((req, res) => {
  setSupplyCategory(getDatabase(), String(req.params.id), (req.body || {}).category);
  res.json({ ok: true });
}));

/* ── vendors ──────────────────────────────────────────────────────────── */

router.get('/vendors', anyPurchasing, handle((req, res) => {
  res.json({ vendors: listPurchasingVendors(getDatabase(), req.query.q) });
}));

router.post('/vendors', requirePermission('purchasing.vendors.manage'), handle((req, res) => {
  res.status(201).json({ vendor: createPurchasingVendor(getDatabase(), req.body || {}) });
}));

router.put('/vendors/:id', requirePermission('purchasing.vendors.manage'), handle((req, res) => {
  res.json({ vendor: updatePurchasingVendor(getDatabase(), String(req.params.id), req.body || {}) });
}));

router.get('/vendors/:id/items', anyPurchasing, handle((req, res) => {
  res.json({ items: listVendorItems(getDatabase(), String(req.params.id)) });
}));

router.post('/vendors/:id/items', requirePermission('purchasing.vendors.manage'), handle((req, res) => {
  res.json({ added: addVendorItems(getDatabase(), String(req.params.id), req.body || {}) });
}));

/* ── the day's list: kitchen / bar add and change, the manager tidies and sends ── */

const listStaff = requirePermission('purchasing.order');
const listManager = requirePermission('purchasing.vendors.manage');

/** Staff work on their own area; a manager may pick either. */
function listArea(req: Request, asked: unknown): Area {
  const me = userId(req);
  if (isArea(asked) && hasPermission(me, 'purchasing.vendors.manage')) return asked;
  const own = areaOf(me);
  if (!own) throw new PurchasingError(409, 'Choose kitchen or bar first', 'choose_area');
  return own;
}

/** Garnish: one item at an amount per plate on many dishes (the chef ticks the dishes). */
router.get('/garnish', listStaff, handle((req, res) => {
  const supply = typeof req.query.supply === 'string' && req.query.supply ? req.query.supply : null;
  res.json(garnishView(getDatabase(), supply));
}));
router.post('/garnish', listStaff, handle((req, res) => {
  const db = getDatabase();
  const result = saveGarnish(db, req.body ?? {});
  res.json({ ...result, ...garnishView(db, String(req.body?.supply_id ?? '')) });
}));

/** The garnish grid (Products → Recipes): every dish against every garnish, for the owner or a manager. */
router.get('/garnish-grid', requirePermission('catalog.manage'), handle((req, res) => {
  const extra = typeof req.query.add === 'string' && req.query.add ? [req.query.add] : [];
  res.json(garnishGrid(getDatabase(), extra));
}));
router.post('/garnish-grid', requirePermission('catalog.manage'), handle((req, res) => {
  const db = getDatabase();
  const result = saveGarnishGrid(db, req.body ?? {});
  res.json({ ...result, ...garnishGrid(db) });
}));
/** Khmer names for dishes. */
router.put('/dish-khmer', requirePermission('catalog.manage'), handle((req, res) => {
  res.json(setDishKhmerNames(getDatabase(), req.body?.items));
}));

router.get('/list', listStaff, handle((req, res) => {
  const me = userId(req);
  if (!isArea(req.query.area) && !areaOf(me)) { res.json({ needs_area: true }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json(areaList(getDatabase(), listArea(req, req.query.area), me));
}));

router.post('/lang', anyPurchasing, handle((req, res) => {
  res.json({ lang: setLangOf(userId(req), req.body?.lang) });
}));

router.post('/list/area', listStaff, handle((req, res) => {
  res.json({ area: setAreaOf(userId(req), req.body?.area) });
}));

router.post('/list/lines', listStaff, handle((req, res) => {
  const area = listArea(req, req.body?.area);
  addLines(getDatabase(), area, req.body?.lines, userId(req));
  res.json(areaList(getDatabase(), area, userId(req)));
}));

router.put('/list/lines/:id', listStaff, handle((req, res) => {
  const me = userId(req);
  const manager = hasPermission(me, 'purchasing.vendors.manage');
  setLineQuantity(getDatabase(), req.params.id, req.body?.quantity, me, manager ? null : listArea(req, undefined));
  res.json({ ok: true });
}));

/** Tick a line to order it today (or untick it: it stays on the list and adds up). */
router.put('/list/lines/:id/pick', listStaff, handle((req, res) => {
  const me = userId(req);
  const manager = hasPermission(me, 'purchasing.vendors.manage');
  setPicked(getDatabase(), req.params.id, req.body?.picked === true, me, manager ? null : listArea(req, undefined));
  res.json({ ok: true });
}));

/** Tick (or untick) everything on the area's list. */
router.post('/list/pick-all', listStaff, handle((req, res) => {
  const area = listArea(req, req.body?.area);
  setAllPicked(getDatabase(), area, req.body?.picked === true);
  res.json(areaList(getDatabase(), area, userId(req)));
}));

/* ── stock on hand and counts (phone) ── */

router.get('/count/on-hand', listStaff, handle((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(onHand(getDatabase(), listArea(req, req.query.area)));
}));

router.get('/count/spot', listStaff, handle((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(spotCheck(getDatabase(), listArea(req, req.query.area)));
}));

router.get('/count/to-order', listStaff, handle((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(toOrder(getDatabase(), listArea(req, req.query.area)));
}));

router.post('/count/make-order', listStaff, handle((req, res) => {
  res.status(201).json({ order: makeOrder(getDatabase(), listArea(req, req.body?.area), req.body?.vendor_id, userId(req)) });
}));

router.get('/count/suggest', listManager, handle((req, res) => {
  res.json(suggestLevels(getDatabase(), req.query.area, req.query.supply_id));
}));

router.put('/count/levels', listManager, handle((req, res) => {
  res.json({ item: setLevels(getDatabase(), req.body || {}) });
}));

router.post('/count', listStaff, handle((req, res) => {
  res.json(saveCounts(getDatabase(), { ...(req.body || {}), area: listArea(req, req.body?.area) }, userId(req)));
}));

router.post('/list/done', listStaff, handle((req, res) => {
  markDone(getDatabase(), listArea(req, req.body?.area), userId(req));
  res.json({ ok: true });
}));

router.get('/list/all', listManager, handle((_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(managerList(getDatabase()));
}));

router.post('/list/lines/:id/resolve', listManager, handle((req, res) => {
  res.json(resolveLine(getDatabase(), req.params.id, req.body || {}, userId(req)));
}));

router.post('/list/lines/:id/move', listManager, handle((req, res) => {
  moveLine(getDatabase(), req.params.id, req.body?.vendor, req.body?.always === true, userId(req));
  res.json({ ok: true });
}));

router.post('/list/send', listManager, handle((req, res) => {
  res.json(sendList(getDatabase(), userId(req), req.body?.vendor));
}));

/* ── deliveries: the kitchen counts at the door; invoice photos and links ── */

router.get('/door', requirePermission('purchasing.order'), handle((_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ orders: arrivingOrders(getDatabase()) });
}));

router.post('/door/:id', requirePermission('purchasing.order'), handle((req, res) => {
  const body = req.body ?? {};
  res.json({ order: doorCheck(getDatabase(), orderId(req.params.id), { lines: body.lines, photo: body.photo, url: body.url, goods_photos: body.goods_photos, invoice_number: body.invoice_number }, userId(req)) });
}));

/** Paid on arrival with cash from the till: the cashier's PIN puts it in the open shift under their name. */
router.post('/door/:id/pay', requirePermission('purchasing.order'), (req: Request, res: Response) => {
  let id: number;
  try { id = orderId(req.params.id); } catch (error) { send(res, error); return; }
  const body = req.body ?? {};
  payAtDoor(getDatabase(), id, { usd_cents: body.usd_cents, khr_riel: body.khr_riel, pin: body.pin, photo: body.photo }, userId(req))
    .then((payment) => res.json({ payment }))
    .catch((error) => send(res, error));
});

router.get('/orders/:id/invoices/:invoice', anyPurchasing, handle((req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ photo: invoicePhoto(getDatabase(), orderId(req.params.id), req.params.invoice) });
}));

/* ── phones (owner): approve once with a QR, then just a PIN ───────────────── */

const phonesOwner = requirePermission('office.manage');
function phonesFail(res: Response, error: unknown): void {
  if (error instanceof PurchasingPhoneError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  send(res, error);
}
const phonesPage = () => ({ people: phoneAllowedPeople(), phones: listPhones(), minutes: PHONE_CODE_MINUTES });

router.get('/phones', phonesOwner, (_req: Request, res: Response) => {
  try { res.json(phonesPage()); } catch (error) { phonesFail(res, error); }
});

/** A one-time code (10 minutes) for one person's phone, or for a shared phone (userId "shared"). */
router.post('/phones/code', phonesOwner, async (req: Request, res: Response) => {
  try {
    const me = userId(req);
    const ownerName = (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(me) as { name?: string } | undefined)?.name || 'Owner';
    const made = createPhoneCode((req.body ?? {}).userId, ownerName);
    const link = `${req.protocol}://${req.get('host')}/purchasing#p=${made.code}`;
    const qr = await QRCode.toDataURL(link, { margin: 1, width: 320 });
    res.json({ code: `${made.code.slice(0, 4)}-${made.code.slice(4)}`, link, qr, expiresMs: made.expiresMs, name: made.name });
  } catch (error) {
    phonesFail(res, error);
  }
});

router.post('/phones/:id/remove', phonesOwner, (req: Request, res: Response) => {
  try { removePhone(req.params.id); res.json(phonesPage()); } catch (error) { phonesFail(res, error); }
});

export const purchasingRoutes = router;
