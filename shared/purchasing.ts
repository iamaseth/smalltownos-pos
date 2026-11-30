/** Purchasing helpers shared by the API and the screens. */

export type PurchaseCurrency = 'USD' | 'KHR';

export const EXPENSE_TYPES = ['equipment', 'music', 'repair', 'cleaning', 'transport', 'other'] as const;
export type ExpenseType = (typeof EXPENSE_TYPES)[number];

const KHR_WORDS = /(៛|\briels?\b|\bkhr\b)/i;
const USD_WORDS = /(\$|\bdollars?\b|\busd\b)/i;

/** Riel when the text says riel or the number is 1,000 or more; dollars for "$", decimals and small numbers. */
export function guessCurrency(input: string | number): PurchaseCurrency {
  const text = String(input).trim();
  if (KHR_WORDS.test(text)) return 'KHR';
  if (USD_WORDS.test(text)) return 'USD';
  const digits = text.replace(/[^\d.,]/g, '');
  if (/\.\d/.test(digits.replace(/,/g, ''))) return 'USD';
  const value = Number(digits.replace(/,/g, ''));
  return Number.isFinite(value) && value >= 1000 ? 'KHR' : 'USD';
}

/** Amount in minor units: cents for USD, whole riel for KHR. Null when no number is found. */
export function parseAmountMinor(input: string | number, currency: PurchaseCurrency): number | null {
  const digits = String(input).replace(/[^\d.,]/g, '').replace(/,/g, '');
  if (!digits) return null;
  const value = Number(digits);
  if (!Number.isFinite(value) || value < 0) return null;
  return currency === 'USD' ? Math.round(value * 100) : Math.round(value);
}

const EXPENSE_WORDS: Array<[ExpenseType, RegExp]> = [
  ['repair', /\b(repair|fix|fixed|mechanic|plumber|electrician|service)\b/i],
  ['music', /\b(artist|band|music|musician|dj|singer|guitar|sound)\b/i],
  ['cleaning', /\b(clean|cleaning|soap|detergent|bleach|mop|broom|tissue|trash bags?)\b/i],
  ['transport', /\b(tuk ?tuk|moto|taxi|transport|delivery|grab|fuel|petrol|gas station)\b/i],
  ['equipment', /\b(adapter|usb|cable|fan|light|bulb|router|wifi|phone|chair|table|knife|pan|pot|tool|speaker|plug|battery|batteries)\b/i],
];

export function guessExpenseType(description: string): ExpenseType {
  for (const [type, pattern] of EXPENSE_WORDS) if (pattern.test(description)) return type;
  return 'other';
}

export function normalizeName(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = temp;
    }
  }
  return row[b.length];
}

/** Close enough that staff probably mean the same vendor ("Chhay Market" vs "chhay market", "Sokha" vs "Sokhaa"). */
export function namesLookAlike(a: string, b: string): boolean {
  const x = normalizeName(a);
  const y = normalizeName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const compactX = x.replace(/ /g, '');
  const compactY = y.replace(/ /g, '');
  if (compactX === compactY) return true;
  if (Math.min(compactX.length, compactY.length) >= 4 && (compactX.includes(compactY) || compactY.includes(compactX))) return true;
  return Math.min(compactX.length, compactY.length) >= 4 && editDistance(compactX, compactY) <= 2;
}
