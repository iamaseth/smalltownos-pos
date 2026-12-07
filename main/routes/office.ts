import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requireRole } from '../middleware/security';
import { OfficeError, explainLine, officeDay, officeToday, officeWeek } from '../services/office-day';
import { undoExplanation } from '../services/office-explain';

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

function who(req: Request): { id: string | null; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : null;
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name?: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}

router.get('/week', (req: Request, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
    res.json(officeWeek(date));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/explain', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(explainLine({ date: body.date, key: body.key, reason: body.reason, note: body.note, withLinks: body.withLinks }, who(req)));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/explain/:id/undo', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OfficeError(400, 'bad_id', 'Choose an explanation.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) || null : null;
    if (!undoExplanation(id, who(req), note)) throw new OfficeError(404, 'not_found', 'That explanation was already undone.');
    const date = typeof body.date === 'string' ? body.date : officeToday();
    res.json(officeDay(date));
  } catch (error) {
    fail(res, error);
  }
});

export const officeRoutes = router;
