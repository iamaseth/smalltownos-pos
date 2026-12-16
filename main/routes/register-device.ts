import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { requirePermission } from '../services/authorization';
import { getDatabase } from '../db';
import { RegisterDeviceError, approve, approvalOn, covers, deviceState, hello, listDevices, refuse, remove, turnOff, turnOn } from '../services/register-devices';

/**
 * Computer approval for the staff logins (see services/register-devices.ts).
 * /hello and /status: any staff session (the computer asks for itself).
 * /manage/*: the owner (office.manage), from Office → Computers.
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));

const deviceToken = (req: Request) => req.get('x-register-device');
type Authed = Request & { user?: { userId?: string; role?: string; registerSession?: boolean; phoneLink?: unknown; purchasingPhone?: unknown; payablesPhone?: unknown } };

function fail(res: Response, error: unknown): void {
  if (error instanceof RegisterDeviceError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[RegisterDevice]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.post('/hello', (req: Authed, res: Response) => {
  try {
    if (!req.user || !covers(req.user)) { res.json({ token: null, state: 'not_needed', approvalOn: approvalOn() }); return; }
    const name = (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(req.user.userId) as { name?: string } | undefined)?.name ?? null;
    res.json(hello(deviceToken(req), req.get('user-agent') || '', req.ip || null, name));
  } catch (e) { fail(res, e); }
});

router.get('/status', (req: Request, res: Response) => {
  try { res.json({ state: deviceState(deviceToken(req)), approvalOn: approvalOn() }); } catch (e) { fail(res, e); }
});

const owner = requirePermission('office.manage');
router.get('/manage/list', owner, (_req: Request, res: Response) => { try { res.json(listDevices()); } catch (e) { fail(res, e); } });
router.post('/manage/turn-on', owner, (req: Request, res: Response) => { try { turnOn(req.body?.ids, req.body?.labels); res.json(listDevices()); } catch (e) { fail(res, e); } });
router.post('/manage/turn-off', owner, (_req: Request, res: Response) => { try { turnOff(); res.json(listDevices()); } catch (e) { fail(res, e); } });
router.post('/manage/:id/approve', owner, (req: Request, res: Response) => { try { approve(req.params.id, req.body?.label); res.json(listDevices()); } catch (e) { fail(res, e); } });
router.post('/manage/:id/refuse', owner, (req: Request, res: Response) => { try { refuse(req.params.id); res.json(listDevices()); } catch (e) { fail(res, e); } });
router.post('/manage/:id/remove', owner, (req: Request, res: Response) => { try { remove(req.params.id); res.json(listDevices()); } catch (e) { fail(res, e); } });

export { router as registerDeviceRoutes };
