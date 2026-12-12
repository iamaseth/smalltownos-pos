import { getDatabase, getSettingValue, now, recordOrderAudit, withTxn } from '../db';
import { getOpenSession } from './shift-session-gate';

/**
 * BackStreet Riverside: change how a paid ticket was paid (QR → cash, cash → card…) while its
 * shift is still open. The amount and the sale stay the same; only the method changes, so the
 * drawer's expected cash moves at once (it is summed live from the payment lines).
 *
 * The line is changed in place (same bill, same position) because the bank check and the
 * Office key every match by bill + line position. Each change is written on the line itself
 * (`changes`) and in the order log. After the shift is closed the drawer has been counted, so
 * nothing here can change it: the owner explains it in the Office instead.
 */

type Db = ReturnType<typeof getDatabase>;
export type PayKind = 'cash' | 'card' | 'qr';

export class PaymentChangeError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const CASH_FIELDS = ['tendered_amount', 'change_amount', 'cash_usd_in', 'cash_khr_in', 'change_usd_out', 'change_khr_out', 'cash_split_rate'];
const LABEL: Record<PayKind, string> = { cash: 'Cash', card: 'Card', qr: 'QR (ACLEDA)' };

function qrMethodIds(db: Db): Set<number> {
  const rows = db.prepare("SELECT id FROM payment_methods WHERE lower(name) LIKE 'acleda%'").all() as { id: number }[];
  return new Set(rows.map((r) => Number(r.id)));
}

/** The QR method a changed line gets: the active ACLEDA method (id 2 at BackStreet Riverside). */
function qrMethod(db: Db): { id: number; name: string } | null {
  const row = db.prepare("SELECT id, name FROM payment_methods WHERE lower(name) LIKE 'acleda%' ORDER BY is_active DESC, id LIMIT 1").get() as { id: number; name: string } | undefined;
  return row ? { id: Number(row.id), name: String(row.name) } : null;
}

export function kindOf(line: Record<string, unknown>, qrIds: Set<number>): PayKind | null {
  const method = String(line.method || '').toLowerCase();
  if (method === 'cash') return 'cash';
  if (method === 'card') return 'card';
  if (method === 'acleda' || qrIds.has(Number(line.payment_method_id))) return 'qr';
  return null;
}

function rate(): number {
  return Number.parseInt(getSettingValue('usd_khr_exchange_rate') || '4100', 10) || 4100;
}

function round2(n: number): number { return Math.round(n * 100) / 100; }

function readLines(raw: unknown): Record<string, unknown>[] {
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    if (Array.isArray(parsed)) return parsed;
    return parsed && typeof parsed === 'object' ? [parsed] : [];
  } catch { return []; }
}

export interface ShiftPayment {
  billId: number; orderId: number; lineIndex: number; time: string; table: string; order: string;
  amount: number; kind: PayKind; label: string; takenBy: string;
  changed: { from: string; to: string; by: string; at: string }[];
}

/** Paid lines of the open shift that can still be changed (cash, card, QR), newest first. */
export function openShiftPayments(db: Db, kind?: PayKind): { sessionId: number | null; payments: ShiftPayment[]; rate: number } {
  const session = getOpenSession(db);
  if (!session) return { sessionId: null, payments: [], rate: rate() };
  const qrIds = qrMethodIds(db);
  const rows = db.prepare(`
    SELECT je.value AS line, je.key AS line_index, b.id AS bill_id, b.order_id, o.order_number, t.number AS table_number, o.tab_name, o.type AS order_type
    FROM bills b
    JOIN orders o ON o.id = b.order_id
    LEFT JOIN tables t ON t.id = o.table_id
    JOIN json_each(CASE WHEN json_valid(b.payment_details) AND json_type(b.payment_details) = 'array' THEN b.payment_details ELSE '[]' END) je
    WHERE json_type(je.value) = 'object'
      AND CAST(json_extract(je.value, '$.cash_session_id') AS INTEGER) = ?
      AND b.payment_status IN ('paid', 'partial')
  `).all(session.id) as { line: string; line_index: number; bill_id: number; order_id: number; order_number: string | null; table_number: string | null; tab_name: string | null; order_type: string | null }[];
  const payments: ShiftPayment[] = [];
  for (const r of rows) {
    let line: Record<string, unknown>;
    try { line = JSON.parse(r.line) as Record<string, unknown>; } catch { continue; }
    const k = kindOf(line, qrIds);
    const amount = Number(line.amount);
    if (!k || !Number.isFinite(amount) || amount <= 0) continue;
    if (kind && k !== kind) continue;
    payments.push({
      billId: Number(r.bill_id), orderId: Number(r.order_id), lineIndex: Number(r.line_index),
      time: String(line.timestamp || ''),
      table: r.table_number ? `Table ${r.table_number}` : r.tab_name || (['takeaway', 'to_go', 'pickup'].includes(String(r.order_type)) ? 'To go' : ''),
      order: r.order_number ? `#${String(r.order_number).split('-').pop()}` : '',
      amount: round2(amount), kind: k, label: LABEL[k],
      takenBy: typeof line.taken_by_name === 'string' ? line.taken_by_name : '',
      changed: Array.isArray(line.changes) ? (line.changes as Record<string, unknown>[]).map((c) => ({
        from: String(c.from_label || c.from || ''), to: String(c.to_label || c.to || ''), by: String(c.by_name || ''), at: String(c.at || ''),
      })) : [],
    });
  }
  payments.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
  return { sessionId: Number(session.id), payments, rate: rate() };
}

export interface ChangeInput {
  billId: number; lineIndex: number; from: PayKind; to: PayKind;
  /** Cash only: the guest paid in riel. */
  riel?: boolean;
  userId: string;
}

export function changePayment(db: Db, input: ChangeInput): { bill_id: number; line_index: number; from: string; to: string; amount: number } {
  const { billId, lineIndex, from, to, userId } = input;
  if (!['cash', 'card', 'qr'].includes(to) || !['cash', 'card', 'qr'].includes(from)) {
    throw new PaymentChangeError(400, 'bad_method', 'Choose Cash, Card or QR.');
  }
  if (from === to) throw new PaymentChangeError(400, 'same_method', 'It is already ' + LABEL[to] + '.');
  if (!Number.isInteger(billId) || !Number.isInteger(lineIndex) || lineIndex < 0) {
    throw new PaymentChangeError(400, 'bad_ticket', 'Ticket not found.');
  }
  return withTxn(() => {
    const session = getOpenSession(db);
    if (!session) throw new PaymentChangeError(409, 'no_shift', 'No shift is open. After closing, only the owner can fix it in the Office.');
    const bill = db.prepare('SELECT id, order_id, bill_number, payment_status, payment_details FROM bills WHERE id = ?').get(billId) as
      { id: number; order_id: number; bill_number: string; payment_status: string; payment_details: string } | undefined;
    if (!bill) throw new PaymentChangeError(404, 'bad_ticket', 'Ticket not found.');
    if (!['paid', 'partial'].includes(bill.payment_status)) {
      throw new PaymentChangeError(409, 'not_paid', 'Only a paid ticket can have its payment changed.');
    }
    const lines = readLines(bill.payment_details);
    const line = lines[lineIndex];
    if (!line || typeof line !== 'object') throw new PaymentChangeError(404, 'bad_ticket', 'Payment not found on this ticket.');
    if (Number(line.cash_session_id) !== Number(session.id)) {
      throw new PaymentChangeError(409, 'shift_closed', 'This payment is from a closed shift. Only the owner can fix it in the Office.');
    }
    const qrIds = qrMethodIds(db);
    const current = kindOf(line, qrIds);
    if (current === null) throw new PaymentChangeError(409, 'other_method', 'This payment type cannot be changed here.');
    // Someone else (or a double tap) already changed it: show the new state, change nothing.
    if (current !== from) throw new PaymentChangeError(409, 'already_changed', 'This payment is already ' + LABEL[current] + '. Reload the list.');

    const amount = Number(line.amount);
    const user = db.prepare('SELECT name FROM users WHERE id = ?').get(userId) as { name?: string } | undefined;
    const at = now();
    const next: Record<string, unknown> = { ...line };
    for (const f of CASH_FIELDS) delete next[f];
    delete next.payment_method_id;
    if (to === 'cash') {
      const r = rate();
      next.method = 'cash';
      next.tendered_amount = amount;
      next.change_amount = 0;
      if (input.riel) {
        next.cash_usd_in = 0;
        next.cash_khr_in = Math.round((amount * r) / 100) * 100;
      } else {
        next.cash_usd_in = amount;
        next.cash_khr_in = 0;
      }
      next.change_usd_out = 0;
      next.change_khr_out = 0;
      next.cash_split_rate = r;
    } else if (to === 'card') {
      next.method = 'card';
    } else {
      const qr = qrMethod(db);
      if (!qr) throw new PaymentChangeError(409, 'no_qr', 'No QR payment method is set up.');
      next.method = qr.name;
      next.payment_method_id = qr.id;
    }
    const toLabel = to === 'cash' && input.riel ? 'Cash (riel)' : LABEL[to];
    const history = Array.isArray(line.changes) ? [...(line.changes as unknown[])] : [];
    history.push({ from, to, from_label: LABEL[from], to_label: toLabel, by: userId, by_name: user?.name ?? null, at });
    next.changes = history;
    lines[lineIndex] = next;
    db.prepare('UPDATE bills SET payment_details = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(lines), at, bill.id);
    recordOrderAudit(db, {
      orderId: bill.order_id,
      actorUserId: userId,
      action: 'payment_method_changed',
      details: { bill_id: bill.id, line_index: lineIndex, amount, from, to, riel: !!input.riel, taken_by_name: line.taken_by_name ?? null },
    });
    return { bill_id: Number(bill.id), line_index: lineIndex, from: LABEL[from], to: toLabel, amount: round2(amount) };
  });
}

/** Payment changes in a period, for Office → Cashiers: who rang it, who changed it. */
export function paymentChangesBetween(db: Db, startUtc: string, endUtc: string): { takenBy: string; changedBy: string; from: string; to: string; amount: number; at: string }[] {
  const rows = db.prepare(`
    SELECT a.details_json, a.created_at, u.name AS changed_by
    FROM order_audit_log a LEFT JOIN users u ON u.id = a.actor_user_id
    WHERE a.action = 'payment_method_changed' AND a.created_at >= ? AND a.created_at < ?
  `).all(startUtc, endUtc) as { details_json: string; created_at: string; changed_by: string | null }[];
  return rows.map((r) => {
    let d: Record<string, unknown> = {};
    try { d = JSON.parse(r.details_json || '{}'); } catch { /* keep empty */ }
    return {
      takenBy: String(d.taken_by_name || ''), changedBy: r.changed_by || '',
      from: String(d.from || ''), to: String(d.to || ''), amount: Number(d.amount || 0), at: r.created_at,
    };
  });
}
