import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import {
  StaffPayError, getPay, giveAdvance, listAdvances, listPay, owedPage, payHistory, payStaff, paySalary, qrPicture, removeAdvance, salaryMonth, salaryProof, savePay, setQr, undoSalary,
  type Actor,
} from '../services/staff-pay';

/**
 * Staff pay (see services/staff-pay.ts). Only people with `staff.pay`: the owners, and whoever the
 * owner allows (Ly and Bobo). Morning managers do not have it.
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requirePermission('staff.pay'));

function actor(req: Request): Actor {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : null;
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}

function fail(res: Response, error: unknown): void {
  if (error instanceof StaffPayError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  const status = (error as { statusCode?: number })?.statusCode;
  if (status && status < 500) { res.status(status).json({ error: (error as Error).message }); return; }
  console.error('[StaffPay]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

function picture(res: Response, pic: { mime: string; bytes: Buffer }): void {
  res.set('Content-Type', pic.mime);
  res.set('Cache-Control', 'private, no-store');
  res.send(pic.bytes);
}

router.get('/people', (_req, res) => { try { res.json(listPay()); } catch (e) { fail(res, e); } });
router.get('/people/:id', (req, res) => { try { res.json({ pay: getPay(req.params.id), advances: listAdvances(req.params.id) }); } catch (e) { fail(res, e); } });
router.put('/people/:id', (req, res) => { try { res.json(savePay(req.params.id, req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.put('/people/:id/qr', (req, res) => { try { res.json(setQr(req.params.id, req.body?.photo, actor(req))); } catch (e) { fail(res, e); } });
router.get('/people/:id/qr', (req, res) => { try { picture(res, qrPicture(req.params.id)); } catch (e) { fail(res, e); } });

router.post('/advances', (req, res) => {
  try { const b = req.body ?? {}; const a = giveAdvance({ userId: b.userId, amount: b.amount, source: b.source, note: b.note, on: b.on }, actor(req)); res.json({ advance: a, pay: getPay(a.userId), advances: listAdvances(a.userId) }); } catch (e) { fail(res, e); }
});
// Staff pay mini app (also on the Payables phone): still owed, pay wages in parts or an advance, history.
router.get('/owed', (_req, res) => { try { res.json(owedPage()); } catch (e) { fail(res, e); } });
router.post('/pay', (req, res) => { try { const b = req.body ?? {}; res.json(payStaff({ userId: b.userId, amount: b.amount, source: b.source, kind: b.kind, month: b.month, note: b.note }, actor(req))); } catch (e) { fail(res, e); } });
router.get('/history/:id', (req, res) => { try { res.json(payHistory(req.params.id)); } catch (e) { fail(res, e); } });
router.post('/advances/:id/remove', (req, res) => { try { removeAdvance(Number(req.params.id), actor(req)); res.json({ ok: true }); } catch (e) { fail(res, e); } });

router.get('/salaries', (req, res) => { try { res.json(salaryMonth(String(req.query.month ?? ''))); } catch (e) { fail(res, e); } });
router.post('/salaries/paid', (req, res) => { try { res.json(paySalary(req.body ?? {}, actor(req))); } catch (e) { fail(res, e); } });
router.post('/salaries/undo', (req, res) => { try { res.json(undoSalary(String(req.body?.userId ?? ''), String(req.body?.month ?? ''))); } catch (e) { fail(res, e); } });
router.get('/salaries/proof', (req, res) => { try { picture(res, salaryProof(String(req.query.userId ?? ''), String(req.query.month ?? ''))); } catch (e) { fail(res, e); } });

export { router as staffPayRoutes };
