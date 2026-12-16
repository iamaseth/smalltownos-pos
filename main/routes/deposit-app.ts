import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { DepositAppError, checkSession, enrollPhone, lockSession, unlock } from '../services/deposit-app';
import { DepositError, depositsPage, saveDeposit } from '../services/office-deposits';
import { recordPhoneFailure, recordSignIn } from '../services/sign-in-log';

/**
 * BackStreet bank deposit app on a person's own phone (/deposit). Not behind the staff login:
 * the phone's device token ("Authorization: Device <token>") and the person's own PIN session
 * ("X-Deposit-Session") are checked on every request (services/deposit-app.ts). It can only add the
 * phone with a one-time code, unlock with a PIN, see the envelopes in the safe and record a deposit.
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
const sessionToken = (req: Request) => String(req.headers['x-deposit-session'] || '');

function fail(res: Response, error: unknown): void {
  if (error instanceof DepositAppError || error instanceof DepositError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[DepositApp]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

function staffPage() {
  const page = depositsPage();
  return { inSafe: page.inSafe, today: page.today, start: page.start, rate: page.rate, recent: page.deposits.slice(0, 5) };
}

router.post('/enroll', strict, (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(enrollPhone(body.code, body.label));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/unlock', strict, async (req: Request, res: Response) => {
  try {
    const out = await unlock(deviceToken(req), (req.body ?? {}).pin);
    recordSignIn(req, { kind: 'deposit', ok: true, userId: (() => { try { return checkSession(deviceToken(req), out.session).userId; } catch { return null; } })() });
    res.json(out);
  } catch (error) {
    recordPhoneFailure(req, 'deposit', error);
    fail(res, error);
  }
});

router.post('/lock', normal, (req: Request, res: Response) => {
  lockSession(sessionToken(req));
  res.json({ ok: true });
});

router.get('/deposits', normal, (req: Request, res: Response) => {
  try {
    const me = checkSession(deviceToken(req), sessionToken(req));
    res.json({ ...staffPage(), name: me.name });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/deposits', normal, (req: Request, res: Response) => {
  try {
    const me = checkSession(deviceToken(req), sessionToken(req));
    const body = (req.body ?? {}) as Record<string, unknown>;
    const went = typeof body.wentBy === 'string' ? body.wentBy.trim().slice(0, 40) : '';
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '';
    const fullNote = [went ? `Went to the bank: ${went}` : '', note, 'Recorded on the deposit app'].filter(Boolean).join(' · ');
    saveDeposit({ bank: body.bank, on: body.on, usdCents: body.usdCents, khrRiel: body.khrRiel, sessionIds: body.sessionIds, photo: body.photo, receipts: body.receipts, note: fullNote }, { id: me.userId, name: me.name });
    res.json({ ...staffPage(), name: me.name });
  } catch (error) {
    fail(res, error);
  }
});

export const depositAppRoutes = router;

/** Exact paths only (method + path), so a lookalike path cannot skip the staff login. */
export const DEPOSIT_APP_PUBLIC: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/api/deposit-app/enroll'],
  ['POST', '/api/deposit-app/unlock'],
  ['POST', '/api/deposit-app/lock'],
  ['GET', '/api/deposit-app/deposits'],
  ['POST', '/api/deposit-app/deposits'],
];
export function isDepositAppPath(method: string, path: string): boolean {
  return DEPOSIT_APP_PUBLIC.some(([m, p]) => m === String(method || '').toUpperCase() && p === path);
}
