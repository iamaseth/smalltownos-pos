import { Router, Request, Response } from 'express';
import { requireAnyPermission } from '../services/authorization';
import {
  EventsError, addSuggestedTypes, cancelEvent, copyLastWeek, deleteEvent, moveEvent, restoreEvent,
  saveEvent, saveTalent, saveType, talentHistory, weekPage,
} from '../services/events';

/**
 * BackStreet Riverside Office → Events (services/events.ts). Mounted at /api/office/events, so it is
 * behind the owner login AND the Office PIN (office-pin.ts covers every /api/office path).
 * Every change answers with the whole week again, so the page never shows stale numbers.
 */
function fail(res: Response, error: unknown): void {
  if (error instanceof EventsError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[Events]', error);
  res.status(500).json({ error: 'Something went wrong' });
}
const me = (req: Request) => String((req as unknown as { user?: { userId?: string } }).user?.userId || '');
const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

const router = Router();
// The owner (Office) or the event coordinator (events · manage, from the Events phone app or the till).
router.use(requireAnyPermission('office.manage', 'events.manage'));

router.get('/week', (req, res) => { try { res.json(weekPage(req.query.start)); } catch (e) { fail(res, e); } });
router.get('/talent/:id/history', (req, res) => { try { res.json(talentHistory(req.params.id)); } catch (e) { fail(res, e); } });

const change = (path: string, run: (b: Record<string, unknown>, actor: string) => unknown) => {
  router.post(path, (req, res) => {
    try {
      const b = body(req);
      const out = run(b, me(req));
      res.json({ result: out ?? null, page: weekPage(b.week) });
    } catch (e) { fail(res, e); }
  });
};
change('/type', (b) => saveType(b));
change('/types/suggested', (b) => addSuggestedTypes(b.names));
change('/talent', (b) => saveTalent(b));
change('/event', (b, actor) => saveEvent(b, actor));
change('/move', (b, actor) => moveEvent(b, actor));
change('/cancel', (b, actor) => cancelEvent(b, actor));
change('/restore', (b, actor) => restoreEvent(b, actor));
change('/delete', (b) => deleteEvent(b));
change('/copy-last-week', (b, actor) => copyLastWeek(b.week, actor));

export const eventsRoutes = router;
