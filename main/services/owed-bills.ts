/**
 * BackStreet Riverside: Payables → Who we pay → a vendor → "Add a bill we owe".
 *
 * For a supplier bill that came in before the till tracked it (or on paper only): the bill date, its
 * number, the amount and a photo of the bill. It becomes a received purchase that is "Not paid", so it
 * shows in Payables (open / late) and in Purchasing → History, and can be paid the normal way.
 *
 * Rules:
 *   - A photo of the bill is required (the proof).
 *   - Stock is never touched: the bill has no items, only its total.
 *   - The same bill is never added twice: same vendor and bill number, or same vendor, date and amount.
 *   - No new tables or columns: it is a purchase (kind 'order', received, unpaid) with the photo kept as
 *     its invoice, like a photo taken at the door.
 */
import { getDatabase, now, withTxn } from '../db';
import { addInvoice, invoicePhoto, cleanPhoto } from './purchase-delivery';
import { dueDateFor } from './purchasing';

type Db = ReturnType<typeof getDatabase>;

export class OwedBillError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export interface OwedBill {
  id: number; number: string; billDate: string | null; billNumber: string | null; usdCents: number; khrRiel: number;
  dueDate: string | null; paid: boolean; invoiceId: number | null;
}

const MAX_KHR = 1_000_000_000;
const MAX_USD_CENTS = 100_000_00;
const NOTE = 'Bill added by hand in Who we pay';

function vendorOf(db: Db, vendorId: string): { id: string; name: string; payment_terms_days: number | null } {
  const v = db.prepare('SELECT id, name, payment_terms_days FROM vendors WHERE id = ? AND deleted_at IS NULL').get(vendorId) as
    { id: string; name: string; payment_terms_days: number | null } | undefined;
  if (!v) throw new OwedBillError(404, 'Vendor not found');
  return v;
}

/** Cambodia's date today (UTC+7). */
function cambodiaToday(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
}

function billDate(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) throw new OwedBillError(400, 'Choose the date on the bill.');
  if (raw > cambodiaToday()) throw new OwedBillError(400, 'The bill date cannot be in the future.');
  const oldest = new Date(Date.now() - 400 * 86400_000).toISOString().slice(0, 10);
  if (raw < oldest) throw new OwedBillError(400, 'That bill is more than a year old.');
  return raw;
}

/** "$136.60" or "136.6" for dollars → cents; "75000" or "75,000" for riel → riel. */
function amountOf(value: unknown, currency: 'USD' | 'KHR'): number {
  const raw = String(value ?? '').replace(/[$,\s៛]/g, '').trim();
  if (currency === 'USD') {
    if (!/^\d{1,6}(\.\d{1,2})?$/.test(raw)) throw new OwedBillError(400, 'Type the amount in dollars, like 136.60.');
    const cents = Math.round(Number(raw) * 100);
    if (cents <= 0 || cents > MAX_USD_CENTS) throw new OwedBillError(400, 'Type the amount in dollars, like 136.60.');
    return cents;
  }
  if (!/^\d{1,10}$/.test(raw)) throw new OwedBillError(400, 'Type the amount in riel, like 75000.');
  const riel = Number(raw);
  if (riel <= 0 || riel > MAX_KHR) throw new OwedBillError(400, 'Type the amount in riel, like 75000.');
  return riel;
}

function billNumberOf(value: unknown): string | null {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 60) : null;
}

/** The vendor's bills: not paid first (oldest due first), then the last 10 paid. */
export function listOwedBills(db: Db, vendorId: string): OwedBill[] {
  vendorOf(db, vendorId);
  const rows = db.prepare(`
    SELECT po.id, po.number, po.vendor_invoice_date, po.vendor_invoice_number, po.total_usd_cents, po.total_khr_riel, po.due_date, po.payment_status,
      (SELECT i.id FROM purchase_order_invoices i WHERE i.order_id = po.id AND i.photo IS NOT NULL ORDER BY i.id LIMIT 1) AS invoice_id
    FROM purchase_orders po
    WHERE po.vendor_id = ? AND po.status = 'received' AND po.payment_status IN ('unpaid', 'paid')
    ORDER BY CASE po.payment_status WHEN 'unpaid' THEN 0 ELSE 1 END, COALESCE(po.due_date, po.received_at), po.id
  `).all(vendorId) as Array<{ id: number; number: string; vendor_invoice_date: string | null; vendor_invoice_number: string | null; total_usd_cents: number; total_khr_riel: number; due_date: string | null; payment_status: string; invoice_id: number | null }>;
  const unpaid = rows.filter((r) => r.payment_status === 'unpaid');
  const paid = rows.filter((r) => r.payment_status === 'paid').slice(-10).reverse();
  return [...unpaid, ...paid].map((r) => ({
    id: Number(r.id), number: r.number, billDate: r.vendor_invoice_date, billNumber: r.vendor_invoice_number,
    usdCents: Number(r.total_usd_cents || 0), khrRiel: Number(r.total_khr_riel || 0), dueDate: r.due_date,
    paid: r.payment_status === 'paid', invoiceId: r.invoice_id == null ? null : Number(r.invoice_id),
  }));
}

export function addOwedBill(db: Db, vendorId: string, input: { billDate?: unknown; billNumber?: unknown; amount?: unknown; currency?: unknown; photo?: unknown; note?: unknown }, actorUserId: string): OwedBill {
  const vendor = vendorOf(db, vendorId);
  const date = billDate(input.billDate);
  const currency: 'USD' | 'KHR' = input.currency === 'KHR' ? 'KHR' : 'USD';
  const amount = amountOf(input.amount, currency);
  const number = billNumberOf(input.billNumber);
  let photo: string | null;
  try { photo = cleanPhoto(input.photo); } catch (e) { throw new OwedBillError(400, (e as Error).message); }
  if (!photo) throw new OwedBillError(400, 'Add a photo of the bill.');
  const usd = currency === 'USD' ? amount : 0;
  const khr = currency === 'KHR' ? amount : 0;

  const id = withTxn(() => {
    const same = number
      ? db.prepare(`SELECT number FROM purchase_orders WHERE vendor_id = ? AND status = 'received' AND LOWER(vendor_invoice_number) = LOWER(?)`).get(vendor.id, number) as { number: string } | undefined
      : undefined;
    if (same) throw new OwedBillError(409, `Bill ${number} is already on the till (${same.number}).`);
    const twin = db.prepare(`
      SELECT number FROM purchase_orders WHERE vendor_id = ? AND status = 'received' AND vendor_invoice_date = ? AND total_usd_cents = ? AND total_khr_riel = ?
    `).get(vendor.id, date, usd, khr) as { number: string } | undefined;
    if (twin) throw new OwedBillError(409, `A bill for the same amount on ${date} is already on the till (${twin.number}).`);

    const row = db.prepare(`SELECT MAX(CAST(SUBSTR(number, 3) AS INTEGER)) AS n FROM purchase_orders WHERE number LIKE 'P-%'`).get() as { n: number | null };
    const poNumber = `P-${String((row.n ?? 0) + 1).padStart(4, '0')}`;
    const at = now();
    const receivedAt = `${date}T05:00:00.000Z`; // midday in Cambodia on the bill date, so it counts in that month
    const note = [NOTE, String(input.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)].filter(Boolean).join(' · ');
    const orderId = Number(db.prepare(`
      INSERT INTO purchase_orders (number, kind, status, vendor_id, vendor_name, note, created_by, received_at, received_by,
        bill_total_minor, bill_currency, total_usd_cents, total_khr_riel, photos_json, created_at, updated_at,
        vendor_invoice_number, vendor_invoice_date, payment_status, due_date)
      VALUES (?, 'order', 'received', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 'unpaid', ?)
    `).run(poNumber, vendor.id, vendor.name, note, actorUserId, receivedAt, actorUserId, amount, currency, usd, khr, at, at,
      number, date, dueDateFor(date, vendor.payment_terms_days, date)).lastInsertRowid);
    db.prepare(`
      INSERT INTO purchase_order_lines (order_id, supply_id, description, quantity, price_minor, price_currency, sort_order, created_at)
      VALUES (?, NULL, ?, NULL, ?, ?, 0, ?)
    `).run(orderId, number ? `Bill ${number}` : 'Bill', amount, currency, at);
    addInvoice(db, orderId, { photo }, 'door', actorUserId);
    return orderId;
  });
  const bill = listOwedBills(db, vendor.id).find((b) => b.id === id);
  if (!bill) throw new OwedBillError(500, 'The bill was not saved');
  return bill;
}

export function owedBillPhoto(db: Db, vendorId: string, orderId: unknown, invoiceId: unknown): string {
  const id = Number(orderId);
  const order = db.prepare('SELECT id FROM purchase_orders WHERE id = ? AND vendor_id = ?').get(id, vendorId);
  if (!order) throw new OwedBillError(404, 'Photo not found');
  try { return invoicePhoto(db, id, invoiceId); } catch { throw new OwedBillError(404, 'Photo not found'); }
}
