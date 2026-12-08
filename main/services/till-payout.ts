import { getDatabase, localDateInTimezone, now, tenantBusinessDayStartTime } from '../db';
import { tenantTimezone } from '../routes/cash-closures';

type Db = ReturnType<typeof getDatabase>;

export const SPENT_RECEIPT_TAG = 'drawer-movement:';

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

export interface TillPayOutInput {
  sessionId: number;
  usdCents: number;
  khrRiel: number;
  reason: string;
  mediaId: number | null;
  userId: string;
}

/**
 * Takes cash out of the open shift's drawer as a pay-out ("Spent" on the shift report).
 * Call inside a transaction. The optional photo is linked the way the closing screen reads it.
 */
export function recordTillPayOut(db: Db, input: TillPayOutInput): number {
  const usd = Math.max(0, Math.round(input.usdCents));
  const khr = Math.max(0, Math.round(input.khrRiel));
  if (usd === 0 && khr === 0) throw httpError('Amount must be above 0', 400);
  if (input.mediaId != null) {
    const media = db.prepare(`SELECT kind FROM media_uploads WHERE id = ?`).get(input.mediaId) as { kind: string } | undefined;
    if (!media || media.kind !== 'purchase_receipt') throw httpError('Receipt photo not found', 400);
  }
  const businessDate = localDateInTimezone(new Date(), tenantTimezone(), tenantBusinessDayStartTime(db));
  if (db.prepare(`SELECT 1 FROM cash_closures WHERE business_date = ? AND scope = 'day'`).get(businessDate)) {
    throw httpError('This day is already closed', 409);
  }
  const at = now();
  const movementId = Number(db.prepare(`
    INSERT INTO cash_drawer_movements (business_date, movement_type, amount_cents, amount_khr_riel, reason, created_by, created_at, cash_session_id)
    VALUES (?, 'pay_out', ?, ?, ?, ?, ?, ?)
  `).run(businessDate, usd, khr, input.reason, input.userId, at, input.sessionId).lastInsertRowid);
  if (input.mediaId != null) {
    const currency = usd > 0 ? 'USD' : 'KHR';
    db.prepare(`
      INSERT INTO purchase_receipts (media_id, vendor_id, vendor_name, purchase_date, total_minor, currency, notes, session_id, created_by, created_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.mediaId, input.reason, businessDate, usd > 0 ? usd : khr, currency, `${SPENT_RECEIPT_TAG}${movementId}`, input.sessionId, input.userId, at);
  }
  return movementId;
}
