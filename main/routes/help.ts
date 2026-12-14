import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { HelpUsageError, helpReport, markHandled, recordHelp } from '../services/help-usage';

/**
 * Help tab use (services/help-usage.ts). Anyone logged in records their own help use;
 * only the owner (Office) sees the report.
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.' } }));

const who = (req: Request): { id: string | null; name: string } => {
  const id = (req as unknown as { user?: { userId?: string | number } }).user?.userId;
  if (id == null) return { id: null, name: '' };
  const row = getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(String(id)) as { name: string } | undefined;
  return { id: String(id), name: row?.name ?? 'Unknown' };
};
function fail(res: Response, e: unknown): void {
  if (e instanceof HelpUsageError) { res.status(e.statusCode).json({ error: e.message }); return; }
  console.error('[Help]', e);
  res.status(500).json({ error: 'Something went wrong' });
}

router.post('/events', (req, res) => {
  const person = who(req);
  if (!person.id) { res.status(401).json({ error: 'Authentication required', code: 'authentication_required' }); return; }
  try { res.json(recordHelp(req.body ?? {}, person)); } catch (e) { fail(res, e); }
});
router.get('/report', requirePermission('office.manage'), (req, res) => { try { res.json(helpReport(req.query.days)); } catch (e) { fail(res, e); } });
router.post('/handled', requirePermission('office.manage'), (req, res) => { try { res.json(markHandled(req.body?.query, who(req).name)); } catch (e) { fail(res, e); } });

export { router as helpRoutes };
