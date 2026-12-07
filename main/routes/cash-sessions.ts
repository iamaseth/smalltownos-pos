/**
 * Cash sessions / shift lifecycle (issue #279, approach A).
 *
 * Open state lives in `cash_sessions`; closes persist as `cash_closures`
 * rows with scope='session' (the extension door documented in
 * main/routes/cash-closures.ts). Day close is untouched.
 *
 * Session expected cash prefers explicit cash_session_id ownership, with
 * timestamp windows only for legacy rows, so sessions crossing midnight work.
 * The opening float lives on the session
 * row and is mirrored as the day's opening_float movement (once per day)
 * so day close reconciles the same drawer; session math excludes in-window
 * float movements and cannot double-count.
 */
import { Router, Request, Response } from 'express';
import {
  getDatabase, getSettingValue, localDateInTimezone, now, withTxn,
  tenantBusinessDayStartTime, nextZNumber,
} from '../db';
import { requirePermission } from '../services/authorization';
import { notifyTelegram } from '../services/telegram';
import {
  getOpenSession, isShiftRequired, type CashSessionRow,
} from '../services/shift-session-gate';
import {
  computePeriodAggregates, sessionExpectedCash, sessionFinancialTotals,
  listCashDrawerMovementsForSession, tenantTimezone,
} from './cash-closures';

const router = Router();

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function errorStatus(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return 500;
  return typeof error.statusCode === 'number' ? error.statusCode || 500 : 500;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message || fallback;
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message || fallback;
  return fallback;
}

function validateCents(raw: unknown, field: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw httpError(`${field} must be an integer number of cents >= 0`, 400);
  }
  return raw;
}

// req.user is attached by the auth middleware, which has no typed declaration.
// Exported so cash-closures.ts can reuse it instead of adding another cast.
export interface AuthedRequest extends Request { user?: { userId: string; role: string } }

function actorId(req: AuthedRequest): string {
  const id = String(req.user?.userId || '');
  if (!id) throw httpError('Authentication required', 401);
  return id;
}

function actorRole(req: AuthedRequest): string {
  return String(req.user?.role || '');
}

function daysAgoUtc(days: number): string {
  return new Date(Date.now() - days * 86400_000).toISOString().replace('T', ' ').replace(/\..*$/, '');
}

/**
 * Shared close transaction used by the close endpoint and by stale
 * auto-close on open. Computes window aggregates, writes the
 * scope='session' closure row, and marks the session closed.
 * Human closes are blocked by unpaid in-window bills; system auto-close
 * skips that guard (cleanup path — the bills stay for day close).
 */
export function closeSessionTxn(
  db: ReturnType<typeof getDatabase>,
  session: CashSessionRow,
  countedCashCents: number,
  closerId: string,
  notes: string | null,
  skipUnpaidBlock = false,
  options: { periodEnd?: string; alreadyClosed?: boolean } = {},
): { closure_id: number; variance_cents: number; expected_cash_cents: number; counted_cash_cents: number } {
  // A busy-time handover freezes the session at its cutoff; the closure is
  // written later (from a phone) for the cutoff window, not for "now".
  const closedAt = options.periodEnd ?? now();
  if (!skipUnpaidBlock) {
    // 'partial' counts: a short tender leaves an outstanding balance
    // (bills.ts settles to 'paid' only at zero balance).
    const unpaid = db.prepare(`
      SELECT COUNT(*) AS c
      FROM bills b
      JOIN orders o ON o.id = b.order_id
      WHERE b.payment_status NOT IN ('paid', 'refunded', 'partially_refunded')
        AND o.status != 'cancelled'
        AND COALESCE(b.balance, b.total, 0) > 0
        AND b.created_at >= ? AND b.created_at < ?
    `).get(session.opened_at, closedAt) as { c: number };
    if (Number(unpaid.c) > 0) {
      throw httpError(`Cannot close: ${unpaid.c} unpaid bill(s) in this shift`, 409);
    }
  }
  const sessionMovements = listCashDrawerMovementsForSession(db, session.id, session.opened_at, closedAt, false);
  const aggregates = {
    ...computePeriodAggregates(db, session.opened_at, closedAt,
      sessionMovements, Number(session.opening_float_cents || 0)),
    // Drawer and tender totals follow ownership; staff/tax remain settlement-based.
    ...sessionFinancialTotals(db, session, closedAt),
  };
  const expectedCashCents = sessionExpectedCash(db, session, closedAt, sessionMovements);
  const varianceCents = countedCashCents - expectedCashCents;
  let zNumber: number;
  try {
    zNumber = nextZNumber();
  } catch (err: unknown) {
    throw httpError(`Could not allocate Z number: ${errorMessage(err, 'sequence failure')}`, 500);
  }
  const businessDate = localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db));
  const insert = db.prepare(`
    INSERT INTO cash_closures (
      scope, business_date, period_start, period_end,
      opening_float_cents, expected_cash_cents, counted_cash_cents, variance_cents,
      gross_collected_cents, refunded_cents, net_collected_cents,
      bill_count, refund_count,
      payment_methods_json, staff_sales_json, tax_components_json,
      pay_in_cents, pay_out_cents, safe_drop_cents, cash_movements_json,
      z_number, closed_by, notes, created_at
    ) VALUES (
      'session', ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `).run(
    businessDate, session.opened_at, closedAt,
    Number(session.opening_float_cents || 0), expectedCashCents, countedCashCents, varianceCents,
    aggregates.grossCollectedCents, aggregates.refundedCents, aggregates.netCollectedCents,
    aggregates.billCount, aggregates.refundCount,
    JSON.stringify(aggregates.paymentMethods),
    JSON.stringify(aggregates.staffSales),
    JSON.stringify(aggregates.taxComponents),
    aggregates.payInCents, aggregates.payOutCents, aggregates.safeDropCents,
    JSON.stringify(aggregates.cashMovements),
    zNumber, closerId, notes, closedAt,
  );
  const closureId = Number(insert.lastInsertRowid);
  if (options.alreadyClosed) {
    db.prepare(`UPDATE cash_sessions SET closure_id = ? WHERE id = ?`).run(closureId, session.id);
  } else {
    db.prepare(`UPDATE cash_sessions SET status = 'closed', closed_at = ?, closed_by = ?, closure_id = ? WHERE id = ?`)
      .run(closedAt, closerId, closureId, session.id);
  }
  return { closure_id: closureId, variance_cents: varianceCents, expected_cash_cents: expectedCashCents, counted_cash_cents: countedCashCents };
}

router.post('/open', requirePermission('cash.shifts.open'), (req: Request, res: Response) => {
  try {
    const openingFloatCents = validateCents((req.body || {}).opening_float_cents ?? 0, 'opening_float_cents');
    const db = getDatabase();
    const openedBy = actorId(req);
    const result = withTxn(() => openSessionTxn(db, openedBy, openingFloatCents));
    res.json(result);
    notifyTelegram('shift_open', { sessionId: Number((result as { id?: number } | undefined)?.id) });
  } catch (error: unknown) {
    const status = errorStatus(error);
    res.status(status).json({ error: status >= 500 ? 'Failed to open shift' : errorMessage(error, 'Failed to open shift') });
  }
});

/**
 * Opens a shift inside the caller's transaction (stale auto-close, single
 * open session rule, day float mirror). Shared by the classic open endpoint
 * and the dual-currency Cash Counter flows in cash-handover.ts.
 */
export function openSessionTxn(db: ReturnType<typeof getDatabase>, openedBy: string, openingFloatCents: number): CashSessionRow {
  const openedByRow = db.prepare(`SELECT name FROM users WHERE id = ?`).get(openedBy) as { name: string } | undefined;
  // Stale auto-close: an open session older than the threshold with no
  // store activity since is system-closed (zero count, flagged) so a new
  // shift can open. Matches Square's stale-drawer rule.
  const thresholdDays = Math.max(1, parseInt(getSettingValue('stale_session_days') || '7', 10) || 7);
  const cutoff = daysAgoUtc(thresholdDays);
  const stale = db.prepare(`SELECT * FROM cash_sessions WHERE status = 'open' AND opened_at < ?`).all(cutoff) as CashSessionRow[];
  if (stale.length > 0) {
    const activity = db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM bills WHERE paid_at >= ?)
        OR EXISTS(
          SELECT 1 FROM bills b
          JOIN json_each(CASE
            WHEN json_valid(b.payment_details) AND json_type(b.payment_details) = 'array' THEN b.payment_details
            WHEN json_valid(b.payment_details) THEN json_array(b.payment_details)
            ELSE '[]'
          END) je
          WHERE json_type(je.value) = 'object'
            AND datetime(COALESCE(NULLIF(json_extract(je.value, '$.timestamp'), ''), b.paid_at, b.created_at)) >= datetime(?)
        )
        OR EXISTS(SELECT 1 FROM cash_drawer_movements WHERE created_at >= ?)
        OR EXISTS(SELECT 1 FROM refunds WHERE created_at >= ?) AS active
    `).get(cutoff, cutoff, cutoff, cutoff) as { active: number };
    if (!activity.active) {
      for (const s of stale) {
        closeSessionTxn(db, s, 0, openedBy, 'System auto-close: stale session, flagged for manager review', true);
      }
    }
  }
  if (getOpenSession(db)) throw httpError('A shift is already open', 409);
  const openedAt = now();
  const insert = db.prepare(`
    INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status)
    VALUES (?, ?, ?, ?, 'open')
  `).run(openedBy, openedByRow?.name ?? openedBy, openedAt, openingFloatCents);
  const sessionId = Number(insert.lastInsertRowid);
  // Keep day close reconciling the same physical drawer: mirror the
  // float as the day's opening_float movement. Session math ignores
  // in-window float movements (openingFloatOverride), so this cannot
  // double-count there. One movement per day (schema constraint): a
  // second shift reuses the first float for day-close purposes.
  if (openingFloatCents > 0) {
    const openBusinessDate = localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db));
    const existingFloat = db.prepare(
      `SELECT id FROM cash_drawer_movements WHERE business_date = ? AND movement_type = 'opening_float' AND voided_at IS NULL LIMIT 1`,
    ).get(openBusinessDate);
    if (!existingFloat) {
      db.prepare(`
        INSERT INTO cash_drawer_movements (
          business_date, movement_type, amount_cents, reason, created_by, created_at, cash_session_id
        ) VALUES (?, 'opening_float', ?, 'Shift opening float', ?, ?, ?)
      `).run(openBusinessDate, openingFloatCents, openedBy, openedAt, sessionId);
    }
  }
  return db.prepare(`SELECT * FROM cash_sessions WHERE id = ?`).get(sessionId) as CashSessionRow;
}

/** Morning hour after which a shift opened before it counts as "last night's shift". */
const OVERNIGHT_CHECK_TIME = '06:00';

/**
 * BackStreet: true when the open shift started before this morning's check time (06:00) and it
 * is now past it, i.e. last night's shift was never closed and the day shift is about to sell on
 * it. Not true during a late night close (01:00 is still the same night).
 */
export function isOvernightSession(session: { opened_at: string } | undefined | null, nowDate: Date = new Date()): boolean {
  if (!session?.opened_at) return false;
  const opened = new Date(`${String(session.opened_at).replace(' ', 'T')}Z`);
  if (Number.isNaN(opened.getTime())) return false;
  const tz = tenantTimezone();
  return localDateInTimezone(opened, tz, OVERNIGHT_CHECK_TIME) < localDateInTimezone(nowDate, tz, OVERNIGHT_CHECK_TIME);
}

/**
 * Lightweight shift gate for every till and waiter device: is a shift required,
 * and is one open? Only needs orders.create so waiters without cash permissions
 * can show "Ask the cashier to open the shift" instead of failing on send.
 */
const RECENT_CLOSE_HOURS = 8;
/** A close counts as the night close when it happens between 22:00 and 06:00 local time. */
const NIGHT_CLOSE_FROM_HOUR = 22;
const NIGHT_CLOSE_UNTIL_HOUR = 6;

/** Local hour (0-23) of a server time ("YYYY-MM-DD HH:MM:SS" UTC) in the tenant's time zone. */
function localHour(serverTime: string, timeZone: string): number | null {
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(serverTime) ? serverTime : `${serverTime.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(d);
    return Number(hour);
  } catch { return null; }
}

/**
 * The last closed shift, when it was the night close (22:00-06:00 local) and less than
 * RECENT_CLOSE_HOURS ago. A day-time close returns null, so the normal Open shift cover shows.
 */
export function recentlyClosedShift(db: ReturnType<typeof getDatabase>, timeZone = tenantTimezone()): { id: number; closed_at: string; closed_by_name: string } | null {
  const row = db.prepare(`
    SELECT s.id, s.closed_at, COALESCE(u.name, '') AS closed_by_name
    FROM cash_sessions s LEFT JOIN users u ON u.id = s.closed_by
    WHERE s.status = 'closed' AND s.closed_at IS NOT NULL
      AND julianday('now') - julianday(s.closed_at) BETWEEN 0 AND ? / 24.0
    ORDER BY s.closed_at DESC, s.id DESC LIMIT 1
  `).get(RECENT_CLOSE_HOURS) as { id: number; closed_at: string; closed_by_name: string } | undefined;
  if (!row) return null;
  const hour = localHour(row.closed_at, timeZone);
  if (hour === null) return null;
  const night = hour >= NIGHT_CLOSE_FROM_HOUR || hour < NIGHT_CLOSE_UNTIL_HOUR;
  return night ? row : null;
}

router.get('/gate', requirePermission('orders.create'), (_req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const session = getOpenSession(db);
    res.json({
      required: isShiftRequired(),
      open: !!session,
      session: session ? { id: session.id, opened_by_name: session.opened_by_name, opened_at: session.opened_at } : null,
      overnight: isOvernightSession(session),
      // BackStreet: no shift open and the night close was in the last 8 hours, so the POS tells staff
      // the day is closed instead of only offering "Open shift" (staff opened empty shifts at
      // closing time just to get past the cover).
      recently_closed: session ? null : recentlyClosedShift(db),
    });
  } catch (error: unknown) {
    const status = errorStatus(error);
    res.status(status).json({ error: status >= 500 ? 'Failed to read shift status' : errorMessage(error, 'Failed to read shift status') });
  }
});

router.get('/current', requirePermission('cash.shifts.view'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const session = getOpenSession(db);
    if (!session) return res.status(404).json({ error: 'No open shift' });
    // Single timestamp for the whole snapshot: now() has second granularity,
    // so two evaluations could straddle a second boundary and disagree.
    // Lightweight path: the snapshot only needs expected cash, none of the
    // display sections (payment breakdown, staff sales, tax hydration).
    const asOf = now();
    const expectedCashCents = sessionExpectedCash(db, session, asOf);
    res.json({ ...session, expected_cash_cents: expectedCashCents });
  } catch (error: unknown) {
    const status = errorStatus(error);
    res.status(status).json({ error: status >= 500 ? 'Failed to read current shift' : errorMessage(error, 'Failed to read current shift') });
  }
});

router.post('/:id/close', requirePermission('cash.shifts.close'), (req: Request, res: Response) => {
  try {
    const sessionId = Number(req.params.id);
    if (!Number.isInteger(sessionId)) throw httpError('Invalid session id', 400);
    const countedCashCents = validateCents((req.body || {}).counted_cash_cents, 'counted_cash_cents');
    const notes = typeof (req.body || {}).notes === 'string' ? (req.body.notes as string).slice(0, 500) : null;
    const db = getDatabase();
    const closer = actorId(req);
    const role = actorRole(req);
    const result = withTxn(() => {
      const session = db.prepare(`SELECT * FROM cash_sessions WHERE id = ?`).get(sessionId) as CashSessionRow | undefined;
      if (!session) throw httpError('Shift not found', 404);
      if (session.status !== 'open') throw httpError('Shift is already closed', 409);
      // Own-session rule: cashiers close only the shift they opened;
      // manager/owner may force-close anyone's (recorded via closed_by).
      if (role === 'cashier' && session.opened_by !== closer) {
        throw httpError('Cashiers can only close their own shift', 403);
      }
      return closeSessionTxn(db, session, countedCashCents, closer, notes);
    });
    res.json(result);
    notifyTelegram('shift_close', { sessionId });
  } catch (error: unknown) {
    const status = errorStatus(error);
    res.status(status).json({ error: status >= 500 ? 'Failed to close shift' : errorMessage(error, 'Failed to close shift') });
  }
});

export const cashSessionRoutes = router;
