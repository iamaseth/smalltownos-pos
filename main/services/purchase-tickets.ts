/**
 * BackStreet "Bought" tickets: someone goes out with cash, comes back and records it. One ticket is one
 * receipt: Market (into stock), Staff food, or Other (wifi, repairs). Paid from the till, it is finished
 * with the cashier's PIN and becomes one pay-out in the open shift (under the cashier's name, with the
 * receipt photo), so the drawer still matches at closing. Paid by the owner or bank: no till money moves.
 */
import { getDatabase } from '../db';
import { getOpenSession } from './shift-session-gate';
import { createMarketPurchase, createOtherPurchase, PurchasingError, tillCheck, type TillCheck } from './purchasing';
import { cashierByPin } from './purchase-delivery';
import { guessExpenseType } from '../../shared/purchasing';

type Db = ReturnType<typeof getDatabase>;
export type TicketType = 'market' | 'staff' | 'other';

export interface TicketInput {
  type?: unknown;
  /** Market: the items (supply_id or new_item, quantity, unit, price_minor + currency when said). */
  lines?: unknown;
  /** Market with no prices per item, or Staff food / Other: the ticket's total. */
  total_minor?: unknown;
  currency?: unknown;
  /** Staff food / Other: what it was. */
  description?: unknown;
  /** The receipt (uploaded photo ids). Required for Other. */
  photos?: unknown;
  paid_with?: unknown;
  pin?: unknown;
}

const hasPhoto = (photos: unknown) => Array.isArray(photos) && photos.length > 0;

export async function saveTicket(db: Db, input: TicketInput, actorUserId: string) {
  const type: TicketType = input.type === 'staff' || input.type === 'other' ? input.type : input.type === 'market' ? 'market' : (() => { throw new PurchasingError(400, 'Choose Market, Staff food or Other'); })();
  const pay = input.paid_with === 'other' ? 'other' : 'till';
  if (type === 'other' && !hasPhoto(input.photos)) throw new PurchasingError(400, 'Take a photo of the receipt');

  let till: TillCheck = { allowed: false, reason: 'Paid by the owner or bank', session_id: null };
  if (pay === 'till') {
    const session = getOpenSession(db);
    if (!session) throw new PurchasingError(409, 'No shift is open. Open the till first, or choose Owner / bank.', 'no_shift');
    const cashier = await cashierByPin(db, input.pin, actorUserId);
    till = { ...tillCheck(db, true), cashier_id: cashier.id };
  }

  const total = input.total_minor === undefined || input.total_minor === null || input.total_minor === '' ? null : input.total_minor;
  if (type === 'market') {
    const lines = Array.isArray(input.lines) ? input.lines as Array<Record<string, unknown>> : [];
    if (lines.length === 0) throw new PurchasingError(400, 'Say what you bought');
    const anyPrice = lines.some((l) => l.price_minor !== undefined && l.price_minor !== null && l.price_minor !== '');
    if (!anyPrice && total === null) throw new PurchasingError(400, 'Say the prices, or the total of the receipt');
    return createMarketPurchase(db, {
      lines, paid_with: pay, photos: input.photos,
      ...(total === null ? {} : { bill_total_minor: total, bill_currency: input.currency }),
    }, till, actorUserId);
  }
  const words = typeof input.description === 'string' ? input.description.trim() : '';
  const description = type === 'staff' ? `Staff food${words ? `: ${words}` : ''}` : words;
  if (!description) throw new PurchasingError(400, 'Say what it was');
  if (total === null) throw new PurchasingError(400, 'How much was it?');
  return createOtherPurchase(db, {
    description, amount_minor: total, currency: input.currency,
    expense_type: type === 'staff' ? 'other' : guessExpenseType(description),
    paid_with: pay, photos: input.photos,
  }, till, actorUserId);
}
