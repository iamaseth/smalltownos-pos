import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { DepositError, depositsPage, saveDeposit, type DepositsPage } from '../services/office-deposits';

/**
 * BackStreet bank deposit (mini app). Someone takes envelopes to the bank; when the receipt comes
 * back, a person the owner allows (cash.bank-deposits, e.g. Ly or Bobo) records it with their own
 * staff PIN: envelopes, bank, amount on the receipt and its photo. The owner checks it in Office,
 * and only Office can undo a deposit.
 */
const router = Router();

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute.', code: 'too_many' },
});

router.use(limiter);
router.use(requirePermission('cash.bank-deposits'));

function who(req: Request): { id: string | null; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number } }).user;
  const id = user?.userId != null ? String(user.userId) : null;
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name?: string } | undefined : undefined;
  return { id, name: row?.name || 'Staff' };
}

/** What staff see: the envelopes in the safe and the last few deposits (not the full history). */
function staffPage(): Pick<DepositsPage, 'inSafe' | 'today' | 'start'> & { recent: DepositsPage['deposits'] } {
  const page = depositsPage();
  return { inSafe: page.inSafe, today: page.today, start: page.start, recent: page.deposits.slice(0, 5) };
}

function fail(res: Response, error: unknown): void {
  if (error instanceof DepositError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[Deposits]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/', (_req: Request, res: Response) => {
  try {
    res.json(staffPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const went = typeof body.wentBy === 'string' ? body.wentBy.trim().slice(0, 40) : '';
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
    const fullNote = [went ? `Went to the bank: ${went}` : '', note].filter(Boolean).join(' · ') || null;
    saveDeposit({ bank: body.bank, on: body.on, usdCents: body.usdCents, khrRiel: body.khrRiel, sessionIds: body.sessionIds, photo: body.photo, receipts: body.receipts, note: fullNote }, who(req));
    res.json(staffPage());
  } catch (error) {
    fail(res, error);
  }
});

export const depositRoutes = router;
