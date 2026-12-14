import { Router, Request, Response } from 'express';
import { hasPermission, requirePermission } from '../services/authorization';
import { TopSellersError, topSellers } from '../services/top-sellers';

/** Reports → Top sellers (services/top-sellers.ts). Profit only for people who may see financial reports. */
const router = Router();

router.get('/', requirePermission('reports.view'), (req: Request, res: Response) => {
  try {
    const userId = String((req as Request & { user?: { userId?: string } }).user?.userId || '');
    res.json(topSellers({ start: req.query.start, end: req.query.end, group: req.query.group, combine: req.query.combine }, hasPermission(userId, 'reports.financial.view')));
  } catch (e) {
    if (e instanceof TopSellersError) { res.status(e.statusCode).json({ error: e.message }); return; }
    console.error('[Top sellers]', e);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

export { router as topSellersRoutes };
