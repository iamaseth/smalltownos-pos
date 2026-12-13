import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { StaffAccessError, cancelCode, makeCodes, myApps, peek, redeem, removePhones, setHidden, setApp, staffAccessPage } from '../services/staff-access';

/**
 * BackStreet Riverside Office → Staff access (services/staff-access.ts).
 * - staffAccessRoutes: the owner's page, mounted at /api/office/staff-access, so it is behind the
 *   owner login AND the Office PIN (office-pin.ts covers every /api/office path).
 * - staffJoinRoutes: the phone side at /api/staff-join, not behind the staff login: the one-time
 *   code plus that person's own PIN is the check. Exact paths only (isStaffJoinPath), strict limits.
 */
function fail(res: Response, error: unknown): void {
  if (error instanceof StaffAccessError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[StaffAccess]', error);
  res.status(500).json({ error: 'Something went wrong' });
}
const me = (req: Request) => String((req as unknown as { user?: { userId?: string } }).user?.userId || '');
const myName = (req: Request) => (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(me(req)) as { name?: string } | undefined)?.name || 'Owner';
const origin = (req: Request) => `${req.protocol}://${req.get('host')}`;

const owner = Router();
owner.use(requirePermission('office.manage'));
owner.get('/', (_req, res) => { try { res.json(staffAccessPage()); } catch (e) { fail(res, e); } });
owner.post('/app', (req, res) => {
  try { const b = req.body ?? {}; setApp(b.userId, b.app, b.on, me(req)); res.json(staffAccessPage()); } catch (e) { fail(res, e); }
});
owner.post('/codes', async (req, res) => {
  try {
    const b = req.body ?? {};
    const out = makeCodes(b.userIds, b.days, { id: me(req), name: myName(req) }, origin(req));
    const made = await Promise.all(out.made.map(async (m) => ({ ...m, qr: await QRCode.toDataURL(m.link, { margin: 1, width: 320 }) })));
    res.json({ made, skipped: out.skipped, page: staffAccessPage() });
  } catch (e) { fail(res, e); }
});
owner.post('/cancel-code', (req, res) => { try { cancelCode((req.body ?? {}).userId); res.json(staffAccessPage()); } catch (e) { fail(res, e); } });
owner.post('/hide', (req, res) => { try { const b = req.body ?? {}; setHidden(b.userId, b.hide); res.json(staffAccessPage()); } catch (e) { fail(res, e); } });
owner.post('/remove-phones', (req, res) => { try { removePhones((req.body ?? {}).userId); res.json(staffAccessPage()); } catch (e) { fail(res, e); } });
export const staffAccessRoutes = owner;

const strict = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many tries. Wait a minute.', code: 'too_many' } });
const normal = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } });
const phone = Router();
phone.post('/peek', strict, (req, res) => { try { res.json(peek((req.body ?? {}).code)); } catch (e) { fail(res, e); } });
phone.post('/redeem', strict, async (req, res) => {
  try { const b = req.body ?? {}; res.json(await redeem(b.code, b.pin, b.label)); } catch (e) { fail(res, e); }
});
phone.post('/my-apps', normal, (req, res) => { try { res.json({ apps: myApps((req.body ?? {}).tokens) }); } catch (e) { fail(res, e); } });
export const staffJoinRoutes = phone;

const PUBLIC: ReadonlyArray<readonly [string, string]> = [
  ['POST', '/api/staff-join/peek'],
  ['POST', '/api/staff-join/redeem'],
  ['POST', '/api/staff-join/my-apps'],
];
export function isStaffJoinPath(method: string, path: string): boolean {
  return PUBLIC.some(([m, p]) => m === String(method || '').toUpperCase() && p === path);
}
