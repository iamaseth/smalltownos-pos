import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { requirePermission } from '../services/authorization';
import { OwnerDeviceError, approve, approvalOn, deviceState, hello, listDevices, newRecoveryCodes, recover, refuse, remove, turnOff, turnOn } from '../services/owner-devices';

/**
 * Computer approval for the owner login (see services/owner-devices.ts). Owner only. While a
 * computer waits, only /hello and /status get through the auth middleware; everything else here
 * needs an approved computer once approval is on.
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requirePermission('office.manage'));

const deviceToken = (req: Request) => req.get('x-owner-device');

function fail(res: Response, error: unknown): void {
  if (error instanceof OwnerDeviceError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[OwnerDevice]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.post('/hello', (req: Request, res: Response) => {
  try { res.json(hello(deviceToken(req), req.get('user-agent') || '')); } catch (e) { fail(res, e); }
});

router.get('/status', (req: Request, res: Response) => {
  try { res.json({ state: deviceState(deviceToken(req)), approvalOn: approvalOn() }); } catch (e) { fail(res, e); }
});

router.get('/list', (req: Request, res: Response) => {
  try { res.json(listDevices(deviceToken(req))); } catch (e) { fail(res, e); }
});

router.post('/turn-on', (req: Request, res: Response) => {
  try { const codes = turnOn(deviceToken(req), req.body?.label); res.json({ ...listDevices(deviceToken(req)), codes }); } catch (e) { fail(res, e); }
});

// While waiting: type a paper recovery code to approve this computer.
router.post('/recover', (req: Request, res: Response) => {
  try { recover(deviceToken(req), req.body?.code); res.json({ state: deviceState(deviceToken(req)) }); } catch (e) { fail(res, e); }
});

// From an approved computer: a new set of codes (the old unused ones stop working).
router.post('/codes', (req: Request, res: Response) => {
  try {
    if (!approvalOn()) throw new OwnerDeviceError(409, 'off', 'Turn on computer approval first.');
    const codes = newRecoveryCodes();
    res.json({ ...listDevices(deviceToken(req)), codes });
  } catch (e) { fail(res, e); }
});

router.post('/turn-off', (req: Request, res: Response) => {
  try { turnOff(); res.json(listDevices(deviceToken(req))); } catch (e) { fail(res, e); }
});

router.post('/:id/approve', (req: Request, res: Response) => {
  try { approve(Number(req.params.id), req.body?.label); res.json(listDevices(deviceToken(req))); } catch (e) { fail(res, e); }
});

router.post('/:id/refuse', (req: Request, res: Response) => {
  try { refuse(Number(req.params.id)); res.json(listDevices(deviceToken(req))); } catch (e) { fail(res, e); }
});

router.post('/:id/remove', (req: Request, res: Response) => {
  try { remove(Number(req.params.id), deviceToken(req)); res.json(listDevices(deviceToken(req))); } catch (e) { fail(res, e); }
});

export { router as ownerDeviceRoutes };
