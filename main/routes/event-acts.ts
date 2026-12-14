import { Router, Request, Response } from 'express';
import fs from 'fs';
import { getDatabase } from '../db';
import { requireAnyPermission } from '../services/authorization';
import { ActsError, actsMonth, addAct, addPost, fileFor, markPost, removeBooking, removePost, saveBooking, saveFile } from '../services/event-acts';

/**
 * BackStreet Riverside Events → Acts (services/event-acts.ts). Mounted at /api/office/events/acts, so it
 * is behind the owner login and the Office PIN, and the Events phone app reaches it the same way as the
 * week schedule (payables-phone.ts allows /api/office/events/* with "events · manage").
 * Every change answers with the whole month again (and the warnings for what changed).
 */
function fail(res: Response, error: unknown): void {
  if (error instanceof ActsError) { res.status(error.statusCode).json({ error: error.message, code: error.code }); return; }
  console.error('[Events acts]', error);
  res.status(500).json({ error: 'Something went wrong' });
}
function actor(req: Request): { id: string; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : '';
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

const router = Router();
router.use(requireAnyPermission('office.manage', 'events.manage'));

router.get('/month', (req, res) => { try { res.json(actsMonth(req.query.month, req.query.venue, req.query.from, req.query.to)); } catch (e) { fail(res, e); } });
router.get('/file/:id', (req, res) => {
  try {
    const f = fileFor(req.params.id);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    fs.createReadStream(f.path).pipe(res);
  } catch (e) { fail(res, e); }
});

const change = (p: string, run: (b: Record<string, unknown>, who: { id: string; name: string }) => unknown) => {
  router.post(p, (req, res) => {
    try {
      const b = body(req);
      const out = run(b, actor(req));
      res.json({ result: out ?? null, page: actsMonth(b.month, b.venue, b.from, b.to) });
    } catch (e) { fail(res, e); }
  });
};
change('/act', (b) => addAct(b));
change('/booking', (b, who) => saveBooking(b.booking as Record<string, unknown> ?? {}, who.id));
change('/booking/remove', (b) => removeBooking(b));
change('/file', (b, who) => saveFile(b, who.id));
change('/post', (b, who) => addPost(b, who.id));
change('/post/remove', (b) => removePost(b));
change('/post/done', (b, who) => markPost(b, who.name));

export const eventActsRoutes = router;
