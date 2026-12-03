import { Router, Request, Response } from 'express';
import { getDatabase } from '../db';
import { rateLimit } from '../middleware/security';
import { saveVendorAnswer, vendorOrderView } from '../services/vendor-order-link';

/**
 * Public vendor page for one order. No login: the 7-day link we post in the vendor's
 * Telegram group is the only credential, and it can only read and answer that order.
 */
const router = Router();
router.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 120, message: 'Too many requests. Please try again later.', bypassPrivateIp: false }));

function send(res: Response, error: unknown, fallback: string): void {
  const status = typeof error === 'object' && error && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number'
    ? (error as { statusCode: number }).statusCode : 500;
  if (status >= 500) {
    console.error('[VendorOrder]', error);
    res.status(500).json({ error: fallback });
    return;
  }
  res.status(status).json({ error: error instanceof Error ? error.message : fallback });
}

router.get('/', (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ order: vendorOrderView(getDatabase(), req.query.t) });
  } catch (error) { send(res, error, 'Could not open the order'); }
});

router.post('/', (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    res.setHeader('Cache-Control', 'no-store');
    res.json({ order: saveVendorAnswer(getDatabase(), body.t, body) });
  } catch (error) { send(res, error, 'Could not save'); }
});

export const vendorOrderRoutes = router;
