import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { PayeeError, getPayee, listPayees, payeeQr, removePayee, savePayee, setPayeeQr, type Actor } from '../services/payees';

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

router.get('/', (_req, res) => { try { res.json(listPayees()); } catch (e) { fail(res, e); } });
router.post('/', (req, res) => { try { res.json(savePayee(null, req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.get('/:key', (req, res) => { try { res.json(getPayee(req.params.key)); } catch (e) { fail(res, e); } });
router.put('/:key', (req, res) => { try { res.json(savePayee(req.params.key, req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.put('/:key/qr', (req, res) => { try { res.json(setPayeeQr(req.params.key, req.body?.photo, actor(req))); } catch (e) { fail(res, e); } });
router.get('/:key/qr', (req, res) => {
  try { const pic = payeeQr(req.params.key); res.set('Content-Type', pic.mime); res.set('Cache-Control', 'private, no-store'); res.send(pic.bytes); } catch (e) { fail(res, e); }
});
router.post('/:key/remove', (req, res) => { try { removePayee(req.params.key); res.json({ ok: true }); } catch (e) { fail(res, e); } });

export { router as payeeRoutes };
