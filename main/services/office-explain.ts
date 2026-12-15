/**
 * BackStreet Office — Explain.
 *
 * The owner picks a reason (and may add a note) for a line that needed checking. The line stays
 * as it is; the explanation sits beside it, so the day can be marked done without changing any
 * sale, count or bank message. Undo stamps the explanation, it is never deleted.
 */
import * as crypto from 'crypto';
import { getDatabase } from '../db';

type Db = ReturnType<typeof getDatabase>;

/** What kind of problem a line is; each has its own list of reasons. */
export type ProblemKind = 'no_money' | 'rung_wrong' | 'shift' | 'bank';

export const REASONS: Record<ProblemKind, { code: string; label: string }[]> = {
  no_money: [
    { code: 'paid_other_way', label: 'Customer paid another way' },
    { code: 'money_other_day', label: 'Money came on another day' },
    { code: 'not_received', label: 'Loss: QR not received' },
    { code: 'other', label: 'Other' },
  ],
  rung_wrong: [
    { code: 'rung_wrong', label: 'Rung up wrong — it was paid by QR' },
    { code: 'other', label: 'Other' },
  ],
  shift: [
    { code: 'qr_rung_as_cash', label: 'A QR payment was rung up as cash' },
    { code: 'count_mistake', label: 'Counting mistake' },
    { code: 'wrong_change', label: 'Wrong change given' },
    { code: 'money_missing', label: 'Money missing' },
    { code: 'other', label: 'Other' },
  ],
  bank: [
    { code: 'tip', label: 'Tip' },
    { code: 'owner_money', label: 'Owner or partner money' },
    { code: 'own_transfer', label: 'Moved from our other account' },
    { code: 'envelope_cash', label: 'Envelope cash sent by phone' },
    { code: 'card_payout', label: 'Card payout' },
    { code: 'other_day', label: 'Payment for another day' },
    { code: 'supplier_refund', label: 'Supplier refund' },
    { code: 'other', label: 'Other' },
  ],
};

export interface OfficeExplanation {
  id: number;
  reason: string;
  reasonLabel: string;
  note: string | null;
  by: string;
  at: string;
  /** Other lines closed by the same explanation. */
  alsoKeys: string[];
  /** Set by the Known payers list, not typed by the owner (nothing to undo). */
  auto?: boolean;
}

interface Row {
  id: number; item_key: string; group_id: string; reason: string; note: string | null;
  created_by_name: string | null; created_at: string;
}

/** Set only by "Yes, same guest" (office-day confirmSameGuest), never offered as a chip. */
const OTHER_LABELS: Record<string, string> = { same_guest: 'Same guest: paid by QR' };

function labelFor(reason: string): string {
  if (OTHER_LABELS[reason]) return OTHER_LABELS[reason];
  for (const list of Object.values(REASONS)) {
    const hit = list.find((r) => r.code === reason);
    if (hit) return hit.label;
  }
  return reason;
}

/** Explanations in force for a business date, by line key. */
export function explanationsFor(date: string, db: Db = getDatabase()): Map<string, OfficeExplanation> {
  const rows = db.prepare(`
    SELECT id, item_key, group_id, reason, note, created_by_name, created_at
    FROM office_explanations WHERE business_date = ? AND undone_at IS NULL ORDER BY id
  `).all(date) as Row[];
  const byGroup = new Map<string, string[]>();
  for (const r of rows) byGroup.set(r.group_id, [...(byGroup.get(r.group_id) || []), r.item_key]);
  const out = new Map<string, OfficeExplanation>();
  for (const r of rows) {
    out.set(r.item_key, {
      id: Number(r.id), reason: r.reason, reasonLabel: labelFor(r.reason), note: r.note,
      by: r.created_by_name || '', at: r.created_at,
      alsoKeys: (byGroup.get(r.group_id) || []).filter((k) => k !== r.item_key),
    });
  }
  return out;
}

export function saveExplanation(
  input: { date: string; keys: string[]; reason: string; note: string | null },
  user: { id: string | null; name: string },
  db: Db = getDatabase(),
): void {
  const group = crypto.randomUUID();
  const insert = db.prepare(`
    INSERT INTO office_explanations (business_date, item_key, group_id, reason, note, created_by, created_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const key of input.keys) insert.run(input.date, key, group, input.reason, input.note, user.id, user.name);
  })();
}

/** Undo an explanation, and every line it closed with it. Returns false if there was none in force. */
export function undoExplanation(id: number, user: { name: string }, note: string | null, db: Db = getDatabase()): boolean {
  const row = db.prepare('SELECT group_id FROM office_explanations WHERE id = ? AND undone_at IS NULL').get(id) as { group_id: string } | undefined;
  if (!row) return false;
  db.prepare(`
    UPDATE office_explanations SET undone_at = datetime('now'), undone_by_name = ?, undo_note = ?
    WHERE group_id = ? AND undone_at IS NULL
  `).run(user.name, note, row.group_id);
  return true;
}
