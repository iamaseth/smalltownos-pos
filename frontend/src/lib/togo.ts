/**
 * BackStreet To Go: the customer's name and phone, when the food should be ready,
 * and the receipt sent on Telegram.
 *
 * The ready time rides at the front of the order note ("Ready 12:45"), so the kitchen
 * screen, history and reports already show it without a database change.
 */
import { parsePhone } from './phone';
import type { Bill } from '@/lib/types';

export const READY_STEPS = [0, 15, 30, 45] as const;

/** "12:45" for a time that many minutes from now. */
export function clockAfter(minutes: number, now: Date = new Date()): string {
  const t = new Date(now.getTime() + minutes * 60_000);
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}

const READY_PREFIX = 'Ready ';

/** Puts "Ready 12:45" in front of the order note. */
export function withReadyTime(ready: string, note: string): string {
  const rest = stripReadyTime(note);
  if (!ready) return rest;
  return rest ? `${READY_PREFIX}${ready} · ${rest}` : `${READY_PREFIX}${ready}`;
}

/** "12:45" when the note starts with a ready time, else null. */
export function readyTimeOf(note: unknown): string | null {
  if (typeof note !== 'string' || !note.startsWith(READY_PREFIX)) return null;
  const time = note.slice(READY_PREFIX.length, READY_PREFIX.length + 5);
  if (time.length !== 5 || time[2] !== ':') return null;
  for (const i of [0, 1, 3, 4]) {
    const c = time.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  return time;
}

export function stripReadyTime(note: string): string {
  const time = readyTimeOf(note);
  if (!time) return note;
  const rest = note.slice(READY_PREFIX.length + 5);
  return rest.startsWith(' · ') ? rest.slice(3) : rest.trimStart();
}

/**
 * A Cambodian number the way staff type it ("012 345 678") becomes "+85512345678".
 * A number that already starts with + is kept in its own country. null if it isn't a phone number.
 */
export function cambodianPhone(input: string): { e164: string; countryCode: string; digits: string } | null {
  const raw = input.trim();
  if (!raw) return null;
  const digits = raw.replace(/[^\d+]/g, '');
  const typed = digits.startsWith('855') && !digits.startsWith('+') ? `+${digits}` : digits;
  return parsePhone(typed, 'KH');
}

/** "+855 12 345 678" for showing on screen. */
export function showPhone(e164: string): string {
  if (!e164.startsWith('+855')) return e164;
  const n = e164.slice(4);
  return `+855 ${n.slice(0, 2)} ${n.slice(2, 5)} ${n.slice(5)}`.trim();
}

/** Opens the customer's Telegram chat by phone number. */
export function telegramChatLink(e164: string): string {
  return `https://t.me/${e164.replace(/[^\d+]/g, '')}`;
}

function money(amount: number | string | null | undefined): string {
  const n = Number(amount ?? 0);
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/** The receipt as a short Telegram message. */
export function receiptMessage(bill: Bill, restaurant = 'BackStreet', when: Date = new Date()): string {
  const order = bill.order;
  const lines: string[] = [`${restaurant} · Receipt ${bill.bill_number}`];
  const name = order?.tab_name || (bill as Bill & { customer?: { name?: string } | null }).customer?.name;
  if (name) lines.push(`To Go: ${name}`);
  lines.push(when.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  lines.push('');
  for (const item of order?.items ?? []) {
    const status = String(item.status ?? '');
    if (status === 'voided' || status === 'cancelled') continue;
    lines.push(`${item.quantity}× ${item.product_name}  ${money(item.total)}`);
  }
  lines.push('');
  const discount = Number(bill.discount_amount ?? 0);
  if (discount > 0) lines.push(`Discount  -${money(discount)}`);
  lines.push(`Total  ${money(bill.total)}`);
  lines.push('');
  lines.push('Thank you! · អរគុណ!');
  return lines.join('\n');
}
