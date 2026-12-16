import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { getJWTSecret } from '../security/jwt-secret';
import { PurchasingPhoneError, enrollPhone, lock, phonePeople, unlock } from '../services/purchasing-phone';
import { recordPhoneFailure, recordSignIn, tokenUser } from '../services/sign-in-log';

/**
 * BackStreet Purchasing on an approved phone (/purchasing, phone mode). Not behind the staff login:
 * the phone's own token ("Authorization: Device <token>") approves it, then a PIN gives a staff PIN
 * session that the server limits to /api/purchasing (services/purchasing-phone.ts, server.ts).
 */
const router = Router();

const strict = rateLimit({
  windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many tries. Wait a minute.', code: 'too_many' },
});
const normal = rateLimit({
  windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute.', code: 'too_many' },
});

function deviceToken(req: Request): string | null {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Device ') ? header.slice(7).trim() : null;
}

function fail(res: Response, error: unknown): void {
  if (error instanceof PurchasingPhoneError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[PurchasingApp]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.post('/enroll', strict, (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(enrollPhone(body.code, body.label));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/people', normal, (req: Request, res: Response) => {
  try {
    res.json(phonePeople(deviceToken(req)));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/unlock', strict, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const out = await unlock(deviceToken(req), body.pin, body.userId, getJWTSecret());
    recordSignIn(req, { kind: 'purchasing', ok: true, userId: tokenUser(out.access_token) });
    res.json(out);
  } catch (error) {
    recordPhoneFailure(req, 'purchasing', error);
    fail(res, error);
  }
});

/** Locks the phone: ends this PIN session (the bearer token of a Purchasing phone). */
router.post('/lock', normal, (req: Request, res: Response) => {
  try {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ')) {
      const decoded = jwt.verify(header.slice(7), getJWTSecret()) as { purchasingPhone?: string; jti?: string; userId?: string };
      if (decoded.purchasingPhone) lock(decoded.jti, decoded.userId);
    }
  } catch { /* already ended */ }
  res.json({ ok: true });
});

export const purchasingAppRoutes = router;

/** Exact paths only (method + path), so a lookalike path cannot skip the staff login. */
const PUBLIC: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/api/purchasing-app/enroll'],
  ['POST', '/api/purchasing-app/people'],
  ['POST', '/api/purchasing-app/unlock'],
  ['POST', '/api/purchasing-app/lock'],
];
export function isPurchasingAppPath(method: string, path: string): boolean {
  return PUBLIC.some(([m, p]) => m === String(method || '').toUpperCase() && p === path);
}
