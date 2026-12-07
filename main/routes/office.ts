import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { requireRole } from '../middleware/security';
import { OfficeError, officeDay, officeToday } from '../services/office-day';

/**
 * BackStreet Office (/office): the owner's money pages. Owner only, checked here on the server for
 * every request: the shared till login, managers, cashiers and staff phones are refused.
 */
const router = Router();

const officeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute.', code: 'too_many' },
});

router.use(officeLimiter);
router.use(requireRole('owner'));
router.use((req: Request, res: Response, next) => {
  // Staff phones (QR card links) never reach Office, even for an owner's own phone link.
  if ((req as unknown as { user?: { phoneLink?: unknown } }).user?.phoneLink) {
    res.status(403).json({ error: 'Office is not available on a staff phone link', code: 'phone_link' });
    return;
  }
  next();
});

function fail(res: Response, error: unknown): void {
  if (error instanceof OfficeError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[Office]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/me', (req: Request, res: Response) => {
  const user = (req as unknown as { user?: { name?: string; role?: string } }).user;
  res.json({ ok: true, role: user?.role ?? null, today: officeToday() });
});

router.get('/day', (req: Request, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
    res.json(officeDay(date));
  } catch (error) {
    fail(res, error);
  }
});

export const officeRoutes = router;
