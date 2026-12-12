/**
 * Paying supplier bills, by hand now and ready for a bank connection later.
 *
 * Every payment is one record: how (QR from the bank app, or cash from the till), how much, who paid,
 * the proof (a screenshot of the bank's "paid" screen, or the bill photo for till cash) and a bank
 * reference if they typed one. A record starts as 'recorded' (source 'manual'). Later a bank statement
 * or a bank connection (ACLEDA / Bakong) can confirm it: status 'confirmed', source 'bank', with the
 * bank's own reference. The screens and the staff's routine stay the same when that is switched on.
 *
 * Each supplier's QR code (a photo of their QR sign) is saved once, to show when paying them.
 */
import { getDatabase, now, withTxn } from '../db';
import { storeCashPhoto } from '../routes/cash-handover';
import { cashierByPin, cleanPhoto } from './purchase-delivery';
import { getOpenSession } from './shift-session-gate';
import { recordTillPayOut } from './till-payout';
import { PurchasingError } from './purchasing';

type Db = ReturnType<typeof getDatabase>;
export type PayMethod = 'qr' | 'till' | 'other';

export interface PaymentRecord {
  id: number; order_id: number; method: PayMethod; usd_cents: number; khr_riel: number; reference: string | null;
  has_photo: boolean; status: 'recorded' | 'confirmed'; source: 'manual' | 'bank'; bank_reference: string | null;
  confirmed_at: string | null; paid_at: string; paid_by_name: string | null;
}

const MAX_REFERENCE = 60;

function cleanReference(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, MAX_REFERENCE) : null;
}

interface BillRow { id: number; number: string; kind: string; status: string; vendor_name: string | null; payment_status: string | null; total_usd_cents: number; total_khr_riel: number; cash_movement_id: number | null }

function loadBill(db: Db, orderId: number): BillRow {
  const row = db.prepare(`
    SELECT id, number, kind, status, vendor_name, payment_status, total_usd_cents, total_khr_riel, cash_movement_id
    FROM purchase_orders WHERE id = ?
  `).get(orderId) as BillRow | undefined;
  if (!row) throw new PurchasingError(404, 'Bill not found');
  return row;
}

function insertPayment(db: Db, p: { orderId: number; method: PayMethod; usd: number; khr: number; reference: string | null; photo: string | null; movementId: number | null; paidBy: string | null; at: string }): number {
  return Number(db.prepare(`
    INSERT INTO purchase_payments (order_id, method, usd_cents, khr_riel, reference, photo, cash_movement_id, paid_by, paid_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.orderId, p.method, p.usd, p.khr, p.reference, p.photo, p.movementId, p.paidBy, p.at, p.at).lastInsertRowid);
}

/** The payments of one bill, newest first (no photos, only whether there is one). */
export function paymentsOf(db: Db, orderId: number): PaymentRecord[] {
  return (db.prepare(`
    SELECT p.id, p.order_id, p.method, p.usd_cents, p.khr_riel, p.reference, p.photo IS NOT NULL AS has_photo, p.status, p.source,
      p.bank_reference, p.confirmed_at, p.paid_at, u.name AS paid_by_name
    FROM purchase_payments p LEFT JOIN users u ON u.id = p.paid_by
    WHERE p.order_id = ? ORDER BY p.id DESC
  `).all(orderId) as Array<Omit<PaymentRecord, 'has_photo'> & { has_photo: number }>).map((r) => ({ ...r, has_photo: Boolean(r.has_photo) }));
}

/** The proof photo of one payment (for the owner to look at). */
export function paymentPhoto(db: Db, orderId: number, paymentId: unknown): string {
  const row = db.prepare('SELECT photo FROM purchase_payments WHERE id = ? AND order_id = ?').get(Number(paymentId), orderId) as { photo: string | null } | undefined;
  if (!row?.photo) throw new PurchasingError(404, 'No photo');
  return row.photo;
}

/**
 * Pay a bill that is still owed.
 * - qr: paid in the bank app; the screenshot of the "paid" screen is required, a reference is optional.
 * - till: cash from the open shift; the cashier types their PIN and a photo of the bill is required.
 */
export async function payBill(db: Db, orderId: number, input: { method?: unknown; reference?: unknown; photo?: unknown; pin?: unknown }, actorUserId: string): Promise<PaymentRecord> {
  const bill = loadBill(db, orderId);
  if (bill.status !== 'received') throw new PurchasingError(409, 'Receive the delivery first, then pay the bill');
  if (bill.payment_status === 'paid') throw new PurchasingError(409, 'This bill is already paid');
  const method = input.method;
  if (method !== 'qr' && method !== 'till') throw new PurchasingError(400, 'Choose how it was paid: QR or cash from the till');
  const usd = Math.max(0, Number(bill.total_usd_cents) || 0);
  const khr = Math.max(0, Number(bill.total_khr_riel) || 0);
  if (usd === 0 && khr === 0) throw new PurchasingError(400, 'This bill has no total. Add the prices first.');
  const reference = cleanReference(input.reference);
  const photo = cleanPhoto(input.photo);
  if (!photo) throw new PurchasingError(400, method === 'qr' ? 'Add the screenshot of the payment' : 'Take a photo of the bill');

  if (method === 'qr') {
    return withTxn(() => {
      const fresh = loadBill(db, orderId);
      if (fresh.payment_status === 'paid') throw new PurchasingError(409, 'This bill is already paid');
      const at = now();
      const id = insertPayment(db, { orderId, method: 'qr', usd, khr, reference, photo, movementId: null, paidBy: actorUserId, at });
      db.prepare(`UPDATE purchase_orders SET payment_status = 'paid', paid_with = 'other', paid_at = ?, paid_by = ?, updated_at = ? WHERE id = ?`).run(at, actorUserId, at, orderId);
      return paymentsOf(db, orderId).find((p) => p.id === id) as PaymentRecord;
    });
  }

  const session = getOpenSession(db);
  if (!session) throw new PurchasingError(409, 'No shift is open. Pay by QR, or open the till first.', 'no_shift');
  const cashier = await cashierByPin(db, input.pin, actorUserId);
  return withTxn(() => {
    const fresh = loadBill(db, orderId);
    if (fresh.payment_status === 'paid') throw new PurchasingError(409, 'This bill is already paid');
    const open = getOpenSession(db);
    if (!open || open.id !== session.id) throw new PurchasingError(409, 'The shift changed. Try again.');
    const media = storeCashPhoto(db, { kind: 'purchase_receipt', data: photo, sessionId: session.id, userId: cashier.id, idempotencyKey: null });
    const reason = `Pay bill ${bill.number}${bill.vendor_name ? ` (${bill.vendor_name})` : ''}`.slice(0, 120);
    const movementId = recordTillPayOut(db, { sessionId: session.id, usdCents: usd, khrRiel: khr, reason, mediaId: media.id, userId: cashier.id });
    const at = now();
    const id = insertPayment(db, { orderId, method: 'till', usd, khr, reference, photo, movementId, paidBy: cashier.id, at });
    db.prepare(`
      UPDATE purchase_orders SET payment_status = 'paid', paid_with = 'till', cash_movement_id = COALESCE(cash_movement_id, ?), paid_at = ?, paid_by = ?, updated_at = ? WHERE id = ?
    `).run(movementId, at, cashier.id, at, orderId);
    return paymentsOf(db, orderId).find((p) => p.id === id) as PaymentRecord;
  });
}

/** A till payment made at the door (before receiving) is kept as a payment record too. */
export function recordDoorPayment(db: Db, orderId: number, p: { usd: number; khr: number; movementId: number; paidBy: string; at: string; photo: string | null }): void {
  insertPayment(db, { orderId, method: 'till', usd: p.usd, khr: p.khr, reference: null, photo: p.photo, movementId: p.movementId, paidBy: p.paidBy, at: p.at });
}

/**
 * For later: a bank statement line or a bank connection confirms a payment. Nothing calls this from the
 * screens yet; it is the one place a bank connector will use, so the records above never change shape.
 */
export function confirmPayment(db: Db, paymentId: number, bank: { reference: string; at?: string }): void {
  const reference = cleanReference(bank.reference);
  if (!reference) throw new PurchasingError(400, 'The bank reference is missing');
  const changed = db.prepare(`
    UPDATE purchase_payments SET status = 'confirmed', source = 'bank', bank_reference = ?, confirmed_at = ? WHERE id = ? AND status = 'recorded'
  `).run(reference, bank.at ?? now(), paymentId).changes;
  if (!changed) throw new PurchasingError(404, 'No payment waiting for the bank to confirm');
}

/* ── each supplier's QR code ─────────────────────────────────────────── */

export function vendorQr(db: Db, vendorId: string): { photo: string; updated_at: string } | null {
  return (db.prepare('SELECT photo, updated_at FROM vendor_pay_qr WHERE vendor_id = ?').get(vendorId) as { photo: string; updated_at: string } | undefined) ?? null;
}

export function hasVendorQr(db: Db, vendorId: string | null): boolean {
  if (!vendorId) return false;
  return Boolean(db.prepare('SELECT 1 FROM vendor_pay_qr WHERE vendor_id = ?').get(vendorId));
}

export function saveVendorQr(db: Db, vendorId: string, photoValue: unknown, actorUserId: string): void {
  if (!db.prepare('SELECT 1 FROM vendors WHERE id = ? AND deleted_at IS NULL').get(vendorId)) throw new PurchasingError(404, 'Supplier not found');
  const photo = cleanPhoto(photoValue);
  if (!photo) throw new PurchasingError(400, 'Take a photo of their QR code');
  db.prepare(`
    INSERT INTO vendor_pay_qr (vendor_id, photo, updated_by, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(vendor_id) DO UPDATE SET photo = excluded.photo, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `).run(vendorId, photo, actorUserId, now());
}
