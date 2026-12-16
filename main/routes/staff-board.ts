import { Router, Request, Response } from 'express';
import { getDatabase } from '../db';
import { hasPermission, requirePermission } from '../services/authorization';
import { StaffBoardError, addDayOff, board, daysOff, pastDaysOff, removeDayOff, saveHours, saveSalary } from '../services/staff-board';

/**
 * BackStreet Riverside Staff → Staff tab and Days off (services/staff-board.ts). For whoever runs the
 * staff (staff · operational · manage: owners and managers). Salaries only with staff · pay: a manager
 * never gets them from here, and cannot change them.
 */
const router = Router();
router.use(requirePermission('staff.operational.manage'));

function fail(res: Response, error: unknown): void {
  if (error instanceof StaffBoardError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[Staff board]', error);
  res.status(500).json({ error: 'Something went wrong' });
}
function who(req: Request): { id: string; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : '';
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}
const canPay = (req: Request) => { const me = who(req).id; return !!me && hasPermission(me, 'staff.pay'); };
/** Managers never see the owners on the staff board; owners see everyone. */
const seesOwners = (req: Request) => { const me = who(req).id; return !!me && hasPermission(me, 'staff.privileged.manage'); };
const boardFor = (req: Request) => { const b = board(canPay(req)); return seesOwners(req) ? b : { ...b, rows: b.rows.filter((r) => r.role !== 'owner') }; };

router.get('/', (req, res) => { try { res.json(boardFor(req)); } catch (e) { fail(res, e); } });
router.put('/:id/hours', (req, res) => { try { saveHours(req.params.id, req.body ?? {}, who(req).name); res.json(boardFor(req)); } catch (e) { fail(res, e); } });
router.put('/:id/salary', (req, res) => {
  try {
    if (!canPay(req)) { res.status(403).json({ error: 'Only the owner (or whoever may pay staff) can change salaries.', code: 'no_salary' }); return; }
    saveSalary(req.params.id, req.body?.salaryCents, who(req).name);
    res.json(board(true));
  } catch (e) { fail(res, e); }
});
router.get('/days-off', (req, res) => { try { res.json({ daysOff: req.query.past ? pastDaysOff() : daysOff(req.query.from, req.query.to) }); } catch (e) { fail(res, e); } });
router.post('/days-off', (req, res) => { try { addDayOff(req.body ?? {}, who(req).name); res.json({ daysOff: daysOff() }); } catch (e) { fail(res, e); } });
router.post('/days-off/:id/remove', (req, res) => { try { removeDayOff(req.params.id); res.json({ daysOff: daysOff() }); } catch (e) { fail(res, e); } });

export const staffBoardRoutes = router;
