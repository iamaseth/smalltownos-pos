import { Router, Request, Response } from 'express';
import fs from 'fs';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requireAnyPermission } from '../services/authorization';
import { ActsError, invoiceFile, markPaid, payInvoice, payLater, payList, undoPaid } from '../services/event-acts';

/**
 * BackStreet Riverside Talent pay (services/event-acts.ts): paying the acts. Only people with
 * events · pay (the owner, and whoever she allows) or the Office. Outside /api/office on purpose, so
 * the payers never need the Office or its PIN; on their phone it rides on the Payables phone approval
 * (payables-phone.ts allows /api/talent-pay with events · pay).
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requireAnyPermission('office.manage', 'events.pay'));

function fail(res: Response, error: unknown): void {
  if (error instanceof ActsError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  const status = (error as { statusCode?: number })?.statusCode;
  if (status && status < 500) { res.status(status).json({ error: (error as Error).message }); return; }
  console.error('[Talent pay]', error);
  res.status(500).json({ error: 'Something went wrong' });
}
function actor(req: Request): { id: string; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : '';
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}

router.get('/', (req, res) => { try { res.json(payList()); } catch (e) { fail(res, e); } });
router.get('/invoice/:id', (req, res) => {
  try {
    const f = invoiceFile(req.params.id);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    fs.createReadStream(f.path).pipe(res);
  } catch (e) { fail(res, e); }
});
router.post('/paid', (req, res) => {
  try { const b = (req.body ?? {}) as Record<string, unknown>; const r = markPaid(b, actor(req)); res.json({ ...r, page: payList() }); } catch (e) { fail(res, e); }
});
router.post('/invoice', (req, res) => {
  try { const b = (req.body ?? {}) as Record<string, unknown>; payInvoice(b, actor(req)); res.json({ page: payList() }); } catch (e) { fail(res, e); }
});
router.post('/later', (req, res) => {
  try { const b = (req.body ?? {}) as Record<string, unknown>; payLater(b, actor(req)); res.json({ page: payList() }); } catch (e) { fail(res, e); }
});
router.post('/undo', (req, res) => {
  try { const b = (req.body ?? {}) as Record<string, unknown>; undoPaid(b, actor(req)); res.json({ page: payList() }); } catch (e) { fail(res, e); }
});

export const talentPayRoutes = router;
