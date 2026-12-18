import { getDatabase } from '../db';
import { allowedWhileWaiting, approvalOn, deviceState } from './owner-devices';

/**
 * BackStreet Riverside: the Office (and salaries, who we pay, computers) needs the owner PIN.
 *
 * The till computer is signed in with the owner login, and its PIN lock only covers the POS
 * screens, so typing /office on a locked till used to open the Office. Now these paths only answer:
 * - a PIN session (staff or owner PIN; the routes' own permission checks still apply), or
 * - an owner login on a computer approved in Office → Computers (when approval is on), or
 * - the Payables phone (already limited to /api/payees and one person).
 * Anything else gets "office_pin": the page asks for the owner PIN.
 */
type Db = ReturnType<typeof getDatabase>;

const PREFIXES = ['/api/office', '/api/staff-pay', '/api/payees', '/api/owner-device', '/api/register-device/manage'];

export function needsOfficePin(path: string): boolean {
  if (allowedWhileWaiting(path)) return false; // a waiting computer's own approval screen
  return PREFIXES.some((p) => path === p || path.startsWith(p + '/'));
}

export function officePinProblem(
  user: { registerSession?: boolean; payablesPhone?: unknown; phoneLink?: unknown; purchasingPhone?: unknown },
  deviceToken: unknown, path: string, db: Db = getDatabase(),
): { statusCode: number; code: string; message: string } | null {
  if (!needsOfficePin(path)) return null;
  if (user.registerSession === true || user.payablesPhone) return null;
  if (approvalOn(db) && deviceState(deviceToken, db) === 'approved') return null;
  return { statusCode: 403, code: 'office_pin', message: 'Enter the owner PIN to open the Office.' };
}
