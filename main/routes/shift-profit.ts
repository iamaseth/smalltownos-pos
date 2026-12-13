import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { hasPermission, requireAnyPermission, requirePermission } from '../services/authorization';
import { ShiftProfitError, saveShiftSettings, setUsualShift, shiftProfit, shiftSettings, usualShifts } from '../services/shift-profit';

/**
 * Shift profit (services/shift-profit.ts): Office, and managers with "reports · shift".
 * Each person's daily cost, and who usually works which shift, only with "staff · pay".
 * Settings (shift times, food %, red line) only for Office.
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.' } }));
router.use(requireAnyPermission('office.manage', 'reports.shift'));

const userOf = (req: Request) => {
  const u = (req as unknown as { user?: { userId?: string | number } }).user;
  return u?.userId != null ? String(u.userId) : '';
};
const nameOf = (id: string) => ((getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'Owner');
function fail(res: Response, e: unknown): void {
  if (e instanceof ShiftProfitError) { res.status(e.statusCode).json({ error: e.message }); return; }
  console.error('[ShiftProfit]', e);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/', (req, res) => {
  try {
    res.json(shiftProfit({ from: req.query.from, to: req.query.to, withPeople: hasPermission(userOf(req), 'staff.pay') }));
  } catch (e) { fail(res, e); }
});
router.get('/settings', (_req, res) => { try { res.json(shiftSettings()); } catch (e) { fail(res, e); } });
router.put('/settings', requirePermission('office.manage'), (req, res) => { try { res.json(saveShiftSettings(req.body ?? {})); } catch (e) { fail(res, e); } });
router.get('/usual', requirePermission('staff.pay'), (_req, res) => { try { res.json(usualShifts()); } catch (e) { fail(res, e); } });
router.put('/usual/:id', requirePermission('staff.pay'), (req, res) => {
  try { res.json(setUsualShift(String(req.params.id), req.body ?? {}, nameOf(userOf(req)))); } catch (e) { fail(res, e); }
});

export { router as shiftProfitRoutes };
