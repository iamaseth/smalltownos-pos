import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { StaffMessageError, cancelMessage, createMessage, listMessages, markRead, myMessages, recipients } from '../services/staff-messages';

/**
 * Messages from the owner to staff (services/staff-messages.ts).
 * - officeMessageRoutes at /api/office/messages: the owner's page (behind the Office PIN, office.manage).
 * - staffMessageRoutes at /api/staff-messages: the logged-in person's own messages only.
 */
function fail(res: Response, e: unknown): void {
  if (e instanceof StaffMessageError) { res.status(e.statusCode).json({ error: e.message }); return; }
  console.error('[StaffMessages]', e);
  res.status(500).json({ error: 'Something went wrong' });
}
const me = (req: Request) => String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
const myName = (req: Request) => (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(me(req)) as { name?: string } | undefined)?.name || 'Owner';

const office = Router();
office.use(requirePermission('office.manage'));
office.get('/', (_req, res) => { try { res.json({ messages: listMessages(), people: recipients() }); } catch (e) { fail(res, e); } });
office.post('/', (req, res) => { try { createMessage(req.body ?? {}, { id: me(req), name: myName(req) }); res.json({ messages: listMessages(), people: recipients() }); } catch (e) { fail(res, e); } });
office.post('/:id/cancel', (req, res) => { try { cancelMessage(req.params.id); res.json({ messages: listMessages(), people: recipients() }); } catch (e) { fail(res, e); } });

const staff = Router();
staff.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.' } }));
staff.get('/mine', (req, res) => { try { const id = me(req); res.json({ messages: id ? myMessages(id) : [] }); } catch (e) { fail(res, e); } });
staff.post('/:id/read', (req, res) => { try { markRead(me(req), req.params.id); res.json({ ok: true }); } catch (e) { fail(res, e); } });

export { office as officeMessageRoutes, staff as staffMessageRoutes };
