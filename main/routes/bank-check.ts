import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { requirePermission } from '../services/authorization';
import { BankCheckError, addDeposits, bankCheck, clearDeposits } from '../services/bank-check';

/**
 * BackStreet bank check: paste the bank's QR payment messages, then see them matched against the
 * POS QR payments. Only dates, amounts and the bank's reference are kept (see bank-check.ts).
 */
const router = Router();

const MAX_TEXT = 8 * 1024 * 1024;

const pasteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many pastes. Wait a few minutes.', code: 'too_many' },
});

function fail(res: Response, error: unknown): void {
  if (error instanceof BankCheckError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[BankCheck]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/', requirePermission('reports.financial.view'), (req: Request, res: Response) => {
  try {
    res.json(bankCheck(String(req.query.from || ''), String(req.query.to || '')));
  } catch (error) { fail(res, error); }
});

router.post('/paste', pasteLimiter, requirePermission('reports.financial.view'), (req: Request, res: Response) => {
  try {
    const text = (req.body as { text?: unknown } | undefined)?.text;
    if (typeof text !== 'string') { res.status(400).json({ error: 'Paste the bank messages first.', code: 'empty' }); return; }
    if (text.length > MAX_TEXT) { res.status(413).json({ error: 'That is too much at once. Paste one month at a time.', code: 'too_big' }); return; }
    const userId = (req as Request & { user?: { userId?: string } }).user?.userId || null;
    res.json(addDeposits(text, userId));
  } catch (error) { fail(res, error); }
});

router.delete('/deposits', pasteLimiter, requirePermission('settings.manage'), (_req: Request, res: Response) => {
  try {
    res.json({ removed: clearDeposits() });
  } catch (error) { fail(res, error); }
});

export const bankCheckRoutes = router;
