import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { notifyOrderUpdated } from '../services/kds';
import { PaymentChangeError, changePayment, openShiftPayments, type PayKind } from '../services/payment-change';

/** Change how a paid ticket of the open shift was paid (see services/payment-change.ts). Till only: phones are refused. */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requirePermission('payments.take'));

function fail(res: Response, error: unknown): void {
  if (error instanceof PaymentChangeError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[API] Payment change failed:', error);
  res.status(500).json({ error: 'Could not change the payment' });
}

const KINDS = new Set(['cash', 'card', 'qr']);

// GET /api/payment-changes/shift?kind=qr: this shift's paid lines (newest first).
router.get('/shift', (req: Request, res: Response) => {
  try {
    const kind = typeof req.query.kind === 'string' && KINDS.has(req.query.kind) ? req.query.kind as PayKind : undefined;
    res.json(openShiftPayments(getDatabase(), kind));
  } catch (error) { fail(res, error); }
});

// POST /api/payment-changes { bill_id, line_index, from, to, riel? }
router.post('/', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
    if (!userId) { res.status(401).json({ error: 'Sign in first' }); return; }
    const result = changePayment(getDatabase(), {
      billId: Number(body.bill_id), lineIndex: Number(body.line_index),
      from: String(body.from) as PayKind, to: String(body.to) as PayKind,
      riel: body.riel === true, userId,
    });
    notifyOrderUpdated();
    res.json(result);
  } catch (error) { fail(res, error); }
});

export { router as paymentChangeRoutes };
