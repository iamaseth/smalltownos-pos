/**
 * BackStreet: this browser is a staff phone that came in with the QR card (no email login).
 * Kept in localStorage so a reload stays a phone. The card key is kept too, so when the shift
 * ends the waiter only needs the cashier's PIN again, not the card. A new card stops it working.
 */
const LINKED = 'flo.phoneLinked';
const CARD = 'flo.phoneCard';

export function isPhoneLinked(): boolean {
  if (typeof window === 'undefined') return false;
  try { return window.localStorage.getItem(LINKED) === '1'; } catch { return false; }
}

export function rememberPhone(cardKey: string): void {
  try {
    window.localStorage.setItem(LINKED, '1');
    window.localStorage.setItem(CARD, cardKey);
  } catch { /* storage off: the phone works until the page reloads */ }
}

export function savedCardKey(): string | null {
  if (typeof window === 'undefined') return null;
  try { return window.localStorage.getItem(CARD); } catch { return null; }
}

export function forgetCardKey(): void {
  try { window.localStorage.removeItem(CARD); } catch { /* ignore */ }
}

/** Codes the server sends when a phone has to go back to the phone screen. */
export const PHONE_STOP_CODES = ['phone_link_ended', 'phone_wrong_network'];
