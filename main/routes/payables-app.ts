import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { getJWTSecret } from '../security/jwt-secret';
import QRCode from 'qrcode';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { CODE_MINUTES, PayablesPhoneError, allowedPeople, createCode, enrollPhone, listPhones, lock, phonePeople, removePhone, unlock } from '../services/payables-phone';
import { recordPhoneFailure, recordSignIn, tokenUser } from '../services/sign-in-log';

/**
 * BackStreet Riverside Payables on an approved phone (/payables-app). enroll/people/unlock/lock are
 * not behind the staff login: the phone's own token ("Authorization: Device <token>") approves it,
 * then a PIN gives a staff PIN session that the server limits to /api/payees
 * (services/payables-phone.ts, server.ts). /phones… are for the owner (normal login).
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
  if (error instanceof PayablesPhoneError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[PayablesApp]', error);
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
    recordSignIn(req, { kind: 'payables', ok: true, userId: tokenUser(out.access_token) });
    res.json(out);
  } catch (error) {
    recordPhoneFailure(req, 'payables', error);
    fail(res, error);
  }
});

/** Locks the phone: ends this PIN session (the bearer token of a Payables phone). */
router.post('/lock', normal, (req: Request, res: Response) => {
  try {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ')) {
      const decoded = jwt.verify(header.slice(7), getJWTSecret()) as { payablesPhone?: string; jti?: string; userId?: string };
      if (decoded.payablesPhone) lock(decoded.jti, decoded.userId);
    }
  } catch { /* already ended */ }
  res.json({ ok: true });
});

/* owner: approve a phone for one person, list, disconnect */
const owner = requirePermission('office.manage');
const page = () => ({ people: allowedPeople(), phones: listPhones(), minutes: CODE_MINUTES });
router.get('/phones', owner, (_req: Request, res: Response) => { try { res.json(page()); } catch (error) { fail(res, error); } });
router.post('/phones/code', owner, async (req: Request, res: Response) => {
  try {
    const me = (req as unknown as { user?: { userId?: string } }).user?.userId;
    const ownerName = (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(me) as { name?: string } | undefined)?.name || 'Owner';
    const made = createCode((req.body ?? {}).userId, ownerName);
    const link = `${req.protocol}://${req.get('host')}/payables-app#p=${made.code}`;
    const qr = await QRCode.toDataURL(link, { margin: 1, width: 320 });
    res.json({ code: `${made.code.slice(0, 4)}-${made.code.slice(4)}`, link, qr, expiresMs: made.expiresMs, name: made.name });
  } catch (error) { fail(res, error); }
});
router.post('/phones/:id/remove', owner, (req: Request, res: Response) => { try { removePhone(req.params.id); res.json(page()); } catch (error) { fail(res, error); } });

export const payablesAppRoutes = router;

/** Exact paths only (method + path), so a lookalike path cannot skip the staff login. */
const PUBLIC: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/api/payables-app/enroll'],
  ['POST', '/api/payables-app/people'],
  ['POST', '/api/payables-app/unlock'],
  ['POST', '/api/payables-app/lock'],
];
export function isPayablesAppPath(method: string, path: string): boolean {
  return PUBLIC.some(([m, p]) => m === String(method || '').toUpperCase() && p === path);
}
