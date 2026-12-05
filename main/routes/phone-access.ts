import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { buildLocalTenant } from './auth';
import {
  PhoneAccessError, approvePhone, changeCard, checkCard, currentShiftPhones, getCard,
} from '../services/phone-access';

/**
 * BackStreet staff phones (QR card). /check and /approve are open (the card key is the credential,
 * plus the cashier's PIN for /approve) and limited to a few wrong tries; the rest need a login.
 */
const router = Router();

const tryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many tries. Wait 15 minutes, or ask the manager.', code: 'too_many_tries' },
});

function ipOf(req: Request): string {
  return req.ip || req.socket.remoteAddress || '';
}

function fail(res: Response, error: unknown): void {
  if (error instanceof PhoneAccessError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[PhoneAccess]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.post('/check', tryLimiter, (req: Request, res: Response) => {
  try {
    res.json(checkCard(req.body?.key, ipOf(req)));
  } catch (error) { fail(res, error); }
});

router.post('/approve', tryLimiter, async (req: Request, res: Response) => {
  try {
    const result = await approvePhone({ key: req.body?.key, pin: req.body?.pin, ip: ipOf(req) });
    const db = getDatabase();
    res.json({ ...result, tenant: buildLocalTenant(db, 'staff-phone', 'cashier') });
  } catch (error) { fail(res, error); }
});

/** A phone asks "may I go on?" (the shift, card and network checks run in requireAuth). */
router.get('/status', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

/** The key goes after # so the browser never sends it to the server (not in any web log). */
function cardUrl(req: Request, secret: string): string {
  return `${req.protocol}://${req.get('host')}/phone/#k=${encodeURIComponent(secret)}`;
}

async function cardResponse(req: Request) {
  const card = getCard();
  const url = cardUrl(req, card.secret);
  return {
    url,
    qr_data_url: await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 480 }),
    version: card.version,
    changed_at: card.changed_at,
    phones: currentShiftPhones(),
  };
}

router.get('/card', requirePermission('settings.manage'), async (req: Request, res: Response) => {
  try { res.json(await cardResponse(req)); } catch (error) { fail(res, error); }
});

router.post('/card/change', requirePermission('settings.manage'), async (req: Request, res: Response) => {
  try {
    changeCard(String((req as Request & { user?: { userId?: string } }).user?.userId || ''));
    res.json(await cardResponse(req));
  } catch (error) { fail(res, error); }
});

export const phoneAccessRoutes = router;
