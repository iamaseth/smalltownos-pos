/**
 * BackStreet: open bills the staff could not sort out, sent to the owner.
 *
 * - At closing, a manager (PIN) can send open bills to the owner with a note, so the shift still
 *   closes and the Z report prints. At night that is the normal way: nothing may block the close.
 * - When the next cashier receives the drawer and does not accept a passed bill, it comes here too.
 * - The bill itself is untouched: it stays open in Orders until the owner pays or voids it there.
 *   A bill on this list no longer blocks any shift close or handover.
 * - Kept in the setting `owner_review_tickets` (JSON). An entry drops off by itself once its
 *   order is paid, completed or cancelled.
 */
import { getDatabase, getSettingValue, now, upsertSettings } from '../db';

type Db = ReturnType<typeof getDatabase>;

const KEY = 'owner_review_tickets';
const MAX_ENTRIES = 200;

export interface OwnerReviewEntry {
  order_id: number;
  order_number: string;
  table_label: string | null;
  balance: number;
  note: string;
  /** 'close' = sent at a shift close; 'disputed' = the next cashier did not accept it. */
  source: 'close' | 'disputed';
  session_id: number | null;
  sent_by: string;
  sent_by_name: string | null;
  approved_by: string | null;
  approved_by_name: string | null;
  sent_at: string;
}

function readRaw(): OwnerReviewEntry[] {
  try {
    const parsed = JSON.parse(getSettingValue(KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((e) => e && Number.isSafeInteger(Number(e.order_id))) : [];
  } catch {
    return [];
  }
}

/** Orders that are still open and still owe money (same rule as the close screen). */
function stillOpenIds(db: Db, ids: number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const rows = db.prepare(`
    SELECT DISTINCT o.id FROM orders o
    LEFT JOIN bills b ON b.order_id = o.id
    WHERE o.id IN (${ids.map(() => '?').join(',')})
      AND o.status NOT IN ('completed', 'cancelled')
      AND (b.id IS NULL OR b.payment_status NOT IN ('paid', 'refunded', 'partially_refunded'))
  `).all(...ids) as { id: number }[];
  return new Set(rows.map((r) => Number(r.id)));
}

/** The list, without bills that have since been paid, completed or cancelled. */
export function listOwnerReview(db: Db = getDatabase()): OwnerReviewEntry[] {
  const entries = readRaw();
  const open = stillOpenIds(db, entries.map((e) => Number(e.order_id)));
  const kept = entries.filter((e) => open.has(Number(e.order_id)));
  if (kept.length !== entries.length) upsertSettings({ [KEY]: JSON.stringify(kept) });
  return kept;
}

/** Order ids on the owner's list. These no longer block shift closes or handovers. */
export function ownerReviewOrderIds(db: Db = getDatabase()): Set<number> {
  return new Set(listOwnerReview(db).map((e) => Number(e.order_id)));
}

/** Add bills to the owner's list (a bill already on it keeps its first entry). */
export function addOwnerReview(db: Db, entries: Array<Omit<OwnerReviewEntry, 'sent_at'> & { sent_at?: string }>): OwnerReviewEntry[] {
  const current = listOwnerReview(db);
  const have = new Set(current.map((e) => Number(e.order_id)));
  const at = now();
  const added: OwnerReviewEntry[] = [];
  for (const e of entries) {
    const id = Number(e.order_id);
    if (!Number.isSafeInteger(id) || have.has(id)) continue;
    have.add(id);
    added.push({ ...e, order_id: id, note: String(e.note || '').slice(0, 300), sent_at: e.sent_at ?? at });
  }
  if (added.length) upsertSettings({ [KEY]: JSON.stringify([...current, ...added].slice(-MAX_ENTRIES)) });
  return added;
}

/** One Telegram line per bill, for the owner alert. */
export function ownerReviewAlertText(entries: OwnerReviewEntry[], money: (n: number) => string = (n) => `$${n.toFixed(2)}`): string {
  return entries.map((e) => `• ${e.table_label || `#${e.order_number}`} ${money(Number(e.balance || 0))}${e.note ? ` — ${e.note}` : ''}`).join('\n');
}
