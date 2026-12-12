import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import QRCode from 'qrcode';
import { requirePermission } from '../services/authorization';

/**
 * BackStreet Settings → Apps and devices: QR codes to install each app on a phone or tablet.
 * Owner and managers. The QR only holds the app's address on this server; signing in still needs
 * the app's own check (staff PIN, a phone approved by the owner, the owner's approved computer).
 */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.', code: 'too_many' } }));
router.use(requirePermission('settings.manage'));

export const INSTALL_APPS = [
  { key: 'riverside', name: 'BackStreet Riverside (all my apps)', path: '/home', signIn: 'Nothing extra: shows the apps this phone is connected to', where: 'Anywhere', ownerOnly: false },
  { key: 'pos', name: 'POS', path: '/pos', signIn: 'Staff PIN', where: 'Shop Wi-Fi', ownerOnly: false },
  { key: 'phone', name: 'Phone POS', path: '/phone', signIn: 'Staff phone card + PIN', where: 'Shop Wi-Fi', ownerOnly: false },
  { key: 'kitchen', name: 'Kitchen', path: '/kds-standalone', signIn: 'Kitchen screen code', where: 'Shop Wi-Fi', ownerOnly: false },
  { key: 'purchasing', name: 'Purchasing', path: '/purchasing', signIn: 'Phone approved by the owner, then PIN', where: 'Anywhere', ownerOnly: false },
  { key: 'payables', name: 'Payables', path: '/payables-app', signIn: 'Phone connected by the owner, then PIN', where: 'Anywhere', ownerOnly: false },
  { key: 'deposit', name: 'Bank deposit', path: '/deposit', signIn: 'Phone connected by the owner, then PIN', where: 'Anywhere', ownerOnly: true },
  { key: 'office', name: 'Office', path: '/office', signIn: 'Owner login on an approved computer', where: 'Anywhere', ownerOnly: true },
];

const origin = (req: Request) => `${req.protocol}://${req.get('host')}`;

router.get('/install', async (req: Request, res: Response) => {
  try {
    const role = (req as unknown as { user?: { role?: string } }).user?.role;
    const apps = INSTALL_APPS.filter((a) => !a.ownerOnly || role === 'owner');
    const out = await Promise.all(apps.map(async (a) => {
      const url = `${origin(req)}${a.path}`;
      return { ...a, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 240 }) };
    }));
    res.json({ apps: out });
  } catch (error) {
    console.error('[Apps]', error);
    res.status(500).json({ error: 'Could not make the QR codes' });
  }
});

/** The Register iPad's private link as a QR (only links to this server's iPad page). */
router.post('/ipad-qr', async (req: Request, res: Response) => {
  try {
    const link = typeof req.body?.link === 'string' ? req.body.link : '';
    if (!link.startsWith(`${origin(req)}/mini.html#t=`) || link.length > 400) {
      res.status(400).json({ error: 'Not a Register iPad link', code: 'bad_link' });
      return;
    }
    res.json({ qr: await QRCode.toDataURL(link, { margin: 1, width: 280 }) });
  } catch (error) {
    console.error('[Apps]', error);
    res.status(500).json({ error: 'Could not make the QR code' });
  }
});

export { router as appsRoutes };
