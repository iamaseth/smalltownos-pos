import { Router, Request, Response } from 'express';
import { requirePermission } from '../services/authorization';
import { PromotionsReportError, promotionsReport } from '../services/promotions-report';

/** Office → Reports → Promotions and free items. Mounted at /api/office/promotions: owner login + Office PIN. */
const router = Router();
router.use(requirePermission('office.manage'));
router.get('/', (req: Request, res: Response) => {
  try { res.json(promotionsReport({ from: req.query.from, to: req.query.to })); } catch (error) {
    if (error instanceof PromotionsReportError) { res.status(error.statusCode).json({ error: error.message }); return; }
    console.error('[Promotions]', error);
    res.status(500).json({ error: 'Could not make the report' });
  }
});
export const promotionsReportRoutes = router;
