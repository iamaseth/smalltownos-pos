import { Router, Request, Response } from 'express';
import { getDatabase } from '../db';
import { hasPermission, requireAnyPermission, requirePermission } from '../services/authorization';
import { storeCashPhoto } from './cash-handover';
import { PurchasingAiError, purchasingAiReady, understandSpoken } from '../services/purchasing-ai';
import { createVendorLink, vendorLinkStatus } from '../services/vendor-order-link';
import { addLines, areaList, areaOf, isArea, managerList, markDone, moveLine, resolveLine, sendList, setAreaOf, setLineQuantity, type Area } from '../services/purchase-list';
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
  res.json({ order: getPurchaseOrder(db, id), vendor_link: vendorLinkStatus(db, id) });
}));

/** A new 7-day link the vendor opens without a login (older links for this order stop working). */
router.post('/orders/:id/vendor-link', requirePermission('purchasing.order'), handle((req, res) => {
  const id = orderId(req.params.id);
  const link = createVendorLink(getDatabase(), id);
  res.status(201).json({ path: `/vendor-order?t=${link.token}`, expires_at: link.expires_at, order: getPurchaseOrder(getDatabase(), id) });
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
  res.json({ order: cancelPurchaseOrder(getDatabase(), orderId(req.params.id), userId(req)) });
}));

router.post('/orders/:id/receive', requirePermission('purchasing.receive'), handle((req, res) => {
  res.json({ order: receivePurchaseOrder(getDatabase(), orderId(req.params.id), req.body || {}, till(req), userId(req)) });
}));

router.post('/orders/:id/pay', requirePermission('purchasing.receive'), handle((req, res) => {
  res.json({ order: markPurchasePaid(getDatabase(), orderId(req.params.id), req.body || {}, till(req), userId(req)) });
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

router.get('/list', listStaff, handle((req, res) => {
  const me = userId(req);
  if (!isArea(req.query.area) && !areaOf(me)) { res.json({ needs_area: true }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json(areaList(getDatabase(), listArea(req, req.query.area), me));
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
  res.json(sendList(getDatabase(), userId(req)));
}));

export const purchasingRoutes = router;
