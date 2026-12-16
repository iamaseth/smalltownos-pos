import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { hasPermission } from '../services/authorization';
import { payablesOverview } from '../services/payables-overview';
import { PayeeError, getPayee, listPayees, payeeQr, removePayee, savePayee, setPayeeQr, type Actor } from '../services/payees';
import { importWhoWePay, rowsFromTable, tableFromXlsx } from '../services/payee-import';
import { OwedBillError, addOwedBill, listOwedBills, owedBillPhoto } from '../services/owed-bills';

/** Who we pay (see services/payees.ts). Only people with `payables.manage`: owners, and whoever the owner allows (Ly). */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requirePermission('payables.manage'));

function actor(req: Request): Actor {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : null;
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined : undefined;
  return { name: row?.name || user?.email || 'Owner' };
}

function fail(res: Response, error: unknown): void {
  if (error instanceof PayeeError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[Payees]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

// Everyone we pay on one page; staff salaries only for people who may see them (staff.pay).
router.get('/overview', (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const month = typeof req.query.month === 'string' ? req.query.month : today.slice(0, 7);
    const userId = String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
    res.json(payablesOverview(month, today, !!userId && hasPermission(userId, 'staff.pay')));
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code) { res.status(code).json({ error: (e as Error).message }); return; }
    fail(res, e);
  }
});
router.get('/', (_req, res) => { try { res.json(listPayees()); } catch (e) { fail(res, e); } });
// Import from a sheet: preview (dry_run, the default), then confirm. Body: { table: [[…headers], […], …] } or { xlsx: base64 }.
router.post('/import', async (req, res) => {
  try {
    const body = req.body ?? {};
    const table = body.xlsx ? await tableFromXlsx(String(body.xlsx)) : (Array.isArray(body.table) ? body.table : []);
    const userId = String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
    const can = (p: Parameters<typeof hasPermission>[1]) => !!userId && hasPermission(userId, p);
    res.json(importWhoWePay(rowsFromTable(table), {
      dryRun: body.dry_run !== false, actorName: actor(req).name,
      rights: { vendors: can('supplies.manage'), payables: true, events: can('events.manage') },
    }));
  } catch (e) {
    const err = e as { statusCode?: number; message?: string; result?: unknown };
    if (err.statusCode) { res.status(err.statusCode).json({ error: err.message, result: err.result }); return; }
    fail(res, e);
  }
});
router.post('/', (req, res) => { try { res.json(savePayee(null, req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.get('/:key', (req, res) => { try { res.json(getPayee(req.params.key)); } catch (e) { fail(res, e); } });
router.put('/:key', (req, res) => { try { res.json(savePayee(req.params.key, req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.put('/:key/qr', (req, res) => { try { res.json(setPayeeQr(req.params.key, req.body?.photo, actor(req))); } catch (e) { fail(res, e); } });
router.get('/:key/qr', (req, res) => {
  try { const pic = payeeQr(req.params.key); res.set('Content-Type', pic.mime); res.set('Cache-Control', 'private, no-store'); res.send(pic.bytes); } catch (e) { fail(res, e); }
});
router.post('/:key/remove', (req, res) => { try { removePayee(req.params.key); res.json({ ok: true }); } catch (e) { fail(res, e); } });

// A vendor's bills, and "Add a bill we owe" (date, number, amount, photo; no stock). Vendors only: key "v:<vendor id>".
function vendorIdOf(key: string): string {
  if (!key.startsWith('v:') || key.length < 3) throw new OwedBillError(400, 'Bills are only for vendors');
  return key.slice(2);
}
function billFail(res: Response, e: unknown): void {
  if (e instanceof OwedBillError) { res.status(e.statusCode).json({ error: e.message }); return; }
  fail(res, e);
}
router.get('/:key/bills', (req, res) => { try { res.json({ bills: listOwedBills(getDatabase(), vendorIdOf(req.params.key)) }); } catch (e) { billFail(res, e); } });
router.post('/:key/bills', (req, res) => {
  try {
    const userId = String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
    res.status(201).json({ bill: addOwedBill(getDatabase(), vendorIdOf(req.params.key), req.body ?? {}, userId) });
  } catch (e) { billFail(res, e); }
});
router.get('/:key/bills/:id/photo/:invoice', (req, res) => {
  try { res.set('Cache-Control', 'private, no-store'); res.json({ photo: owedBillPhoto(getDatabase(), vendorIdOf(req.params.key), req.params.id, req.params.invoice) }); } catch (e) { billFail(res, e); }
});

export { router as payeeRoutes };
