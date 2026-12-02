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

/* ── spoken or typed lines ("beef 2 kg 40,000", "chicken five kilo", "wifi adapter 15 dollars") ── */

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, half: 0.5,
};
const KHMER_NUMBERS: Record<string, number> = {
  'សូន្យ': 0, 'មួយ': 1, 'ពីរ': 2, 'បី': 3, 'បួន': 4, 'ប្រាំ': 5, 'ប្រាំមួយ': 6, 'ប្រាំពីរ': 7, 'ប្រាំបី': 8, 'ប្រាំបួន': 9,
  'ដប់': 10, 'ម្ភៃ': 20, 'សាមសិប': 30, 'សែសិប': 40, 'ហាសិប': 50, 'ហុកសិប': 60, 'ចិតសិប': 70, 'ប៉ែតសិប': 80, 'កៅសិប': 90, 'កន្លះ': 0.5,
};
Object.assign(NUMBER_WORDS, KHMER_NUMBERS);
const MULTIPLIERS: Record<string, number> = {
  hundred: 100, thousand: 1000, k: 1000, million: 1_000_000,
  'រយ': 100, 'ពាន់': 1000, 'ម៉ឺន': 10_000, 'សែន': 100_000, 'លាន': 1_000_000,
};
const UNIT_WORDS: Record<string, string> = {
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg',
  g: 'g', gram: 'g', grams: 'g', gr: 'g',
  l: 'l', liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  ml: 'ml',
  piece: 'each', pieces: 'each', pcs: 'each', pc: 'each', each: 'each', bag: 'each', bags: 'each', bottle: 'each', bottles: 'each',
  bunch: 'each', bunches: 'each', can: 'each', cans: 'each', tray: 'each', trays: 'each',
  case: 'pack', cases: 'pack', box: 'pack', boxes: 'pack', pack: 'pack', packs: 'pack', carton: 'pack', cartons: 'pack', crate: 'pack', crates: 'pack',
  'គីឡូក្រាម': 'kg', 'គីឡូ': 'kg', 'ក្រាម': 'g', 'មីលីលីត្រ': 'ml', 'លីត្រ': 'l',
  'ដុំ': 'each', 'គ្រាប់': 'each', 'ក្បាល': 'each', 'ថង់': 'each', 'ដប': 'each', 'កំប៉ុង': 'each', 'ចង្កោម': 'each', 'ផ្លែ': 'each', 'បាច់': 'each',
  'កញ្ចប់': 'pack', 'ការ៉ុង': 'pack', 'កេស': 'pack', 'ប្រអប់': 'pack',
};
const KHMER_RIEL = 'រៀល';
const KHMER_DOLLAR = 'ដុល្លារ';
const KHMER_FILLER = ['អឺ', 'អា', 'ហើយ', 'និង', 'សុំ', 'ទិញ', 'យក', 'បាន', 'ចង់'];
/** Khmer is written without spaces: put spaces around numbers, units, money words and filler so they can be read. */
const KHMER_KEYWORDS = [...Object.keys(KHMER_NUMBERS), 'រយ', 'ពាន់', 'ម៉ឺន', 'សែន', 'លាន', KHMER_RIEL, KHMER_DOLLAR, ...KHMER_FILLER,
  'គីឡូក្រាម', 'គីឡូ', 'ក្រាម', 'មីលីលីត្រ', 'លីត្រ', 'ដុំ', 'គ្រាប់', 'ក្បាល', 'ថង់', 'ដប', 'កំប៉ុង', 'ចង្កោម', 'ផ្លែ', 'បាច់', 'កញ្ចប់', 'ការ៉ុង', 'កេស', 'ប្រអប់']
  .sort((a, b) => b.length - a.length);
const KHMER_SPLIT = new RegExp(`(${KHMER_KEYWORDS.join('|')})`, 'g');
const KHMER_DIGITS = '០១២៣៤៥៦៧៨៩';

export function normalizeKhmer(text: string): string {
  return text
    .replace(/[០-៩]/g, (d) => String(KHMER_DIGITS.indexOf(d)))
    .replace(KHMER_SPLIT, ' $1 ')
    .replace(/([\u1780-\u17FF])(\d)/g, '$1 $2').replace(/(\d)([\u1780-\u17FF])/g, '$1 $2')
    .replace(new RegExp(KHMER_RIEL, 'g'), 'riel').replace(new RegExp(KHMER_DOLLAR, 'g'), 'dollar')
    .replace(/\s+/g, ' ').trim();
}
const FILLER = new Set([...KHMER_FILLER, 'uh', 'um', 'umm', 'er', 'erm', 'ah', 'eh', 'hmm', 'and', 'please', 'the', 'of', 'some', 'okay', 'ok', 'also', 'like', 'then', 'need', 'needs', 'want', 'i', 'we', 'me', 'us', 'get', 'give', 'got', 'more', 'buy', 'bought', 'for', 'at', 'is', 'it', 'was']);

export interface ParsedLine {
  /** What was named, e.g. "beef". Empty when only filler was heard. */
  name: string;
  quantity: number | null;
  /** Supply unit (each, g, kg, ml, l) or "pack"; null when none was said. */
  unit: string | null;
  /** The word that was said for the unit ("bags", "kilo"), for display. */
  unitWord: string | null;
  priceMinor: number | null;
  currency: PurchaseCurrency | null;
}

type Token = { num: number; text: string; big?: boolean } | { word: string; text: string };

function tokenize(text: string): Token[] {
  const raw = normalizeKhmer(text.normalize('NFC'))
    .replace(/(\d),(\d{3})/g, '$1$2').replace(/(\d),(\d{3})/g, '$1$2')
    .replace(/\$\s*(\d)/g, '$1 dollar ').replace(/(\d)\s*\$/g, '$1 dollar ')
    .replace(/(\d)\s*៛/g, '$1 riel ').replace(/៛\s*(\d)/g, '$1 riel ')
    .replace(/(\d)(kg|g|ml|l|k)\b/gi, '$1 $2')
    .split(/[\s,;:!?"“”()]+/).filter(Boolean);
  const tokens: Token[] = [];
  for (const t of raw) {
    const lower = t.toLowerCase().replace(/[.]+$/, '');
    if (/^\d+(\.\d+)?$/.test(lower)) { tokens.push({ num: Number(lower), text: t }); continue; }
    if (lower in NUMBER_WORDS && !(lower === 'a' || lower === 'an')) { tokens.push({ num: NUMBER_WORDS[lower], text: t }); continue; }
    if ((lower === 'a' || lower === 'an')) { tokens.push({ num: 1, text: t }); continue; }
    if (lower in MULTIPLIERS) {
      const last = tokens[tokens.length - 1];
      if (last && 'num' in last) {
        const before = tokens[tokens.length - 2];
        // "two thousand five hundred": 2000 then 5×100 → 2500
        if (before && 'num' in before && before.big && before.num > last.num * MULTIPLIERS[lower]) {
          before.num += last.num * MULTIPLIERS[lower]; before.text += ` ${last.text} ${t}`; tokens.pop(); continue;
        }
        last.num *= MULTIPLIERS[lower]; last.text += ` ${t}`; last.big = true; continue;
      }
    }
    tokens.push({ word: lower, text: t });
  }
  // "twenty five" → 25
  const merged: Token[] = [];
  for (const t of tokens) {
    const prev = merged[merged.length - 1];
    if ('num' in t && prev && 'num' in prev && prev.num >= 20 && prev.num < 100 && prev.num % 10 === 0 && t.num < 10 && Number.isInteger(t.num)) {
      prev.num += t.num; prev.text += ` ${t.text}`; continue;
    }
    // "forty thousand five" / "ពីរពាន់ប្រាំរយ" leftovers: a small number right after a big one is part of it
    if ('num' in t && prev && 'num' in prev && prev.big && !t.big && t.num < 100 && Number.isInteger(t.num) && prev.num >= 1000) {
      prev.num += t.num; prev.text += ` ${t.text}`; continue;
    }
    merged.push(t);
  }
  // a lone "a"/"an" that is not followed by a unit is just a word ("a bag" keeps 1)
  return merged.filter((t, i) => !('num' in t && ['a', 'an'].includes(t.text.toLowerCase()) && !(merged[i + 1] && 'word' in merged[i + 1] && (merged[i + 1] as { word: string }).word in UNIT_WORDS)));
}

/** Reads one spoken or typed line: item name, amount with unit, and price (riel or dollars, guessed like guessCurrency). */
export function parseSpokenLine(text: string): ParsedLine {
  const tokens = tokenize(text);
  let quantity: number | null = null;
  let unit: string | null = null;
  let unitWord: string | null = null;
  let priceMinor: number | null = null;
  let currency: PurchaseCurrency | null = null;
  const used = new Set<number>();

  tokens.forEach((t, i) => {
    if (!('num' in t)) return;
    const next = tokens[i + 1];
    const nextWord = next && 'word' in next ? next.word : null;
    if (nextWord && /^(riels?|khr)$/.test(nextWord)) {
      priceMinor = Math.round(t.num); currency = 'KHR'; used.add(i); used.add(i + 1);
    } else if (nextWord && /^(dollars?|usd|bucks?)$/.test(nextWord)) {
      priceMinor = Math.round(t.num * 100); currency = 'USD'; used.add(i); used.add(i + 1);
    } else if (nextWord && nextWord in UNIT_WORDS && quantity === null) {
      quantity = t.num; unit = UNIT_WORDS[nextWord]; unitWord = (next as { text: string }).text; used.add(i); used.add(i + 1);
    }
  });
  tokens.forEach((t, i) => {
    if (!('num' in t) || used.has(i)) return;
    if (quantity === null && (t.num < 1000 || priceMinor !== null)) { quantity = t.num; used.add(i); return; }
    if (priceMinor === null) {
      currency = guessCurrency(String(t.num));
      priceMinor = currency === 'USD' ? Math.round(t.num * 100) : Math.round(t.num);
      used.add(i);
    }
  });
  const name = tokens
    .filter((t, i) => !used.has(i) && 'word' in t && !FILLER.has(t.word) && !(t.word in UNIT_WORDS && i > 0 && used.has(i - 1)))
    .map((t) => t.text.replace(/[.]+$/, ''))
    .join(' ')
    .trim();
  return { name, quantity, unit, unitWord, priceMinor, currency };
}

/** Splits what was said into lines at pauses written as "...", "…", ", " or new lines. */
/** "and" / "&" / "plus" / និង between two things starts a new line; not inside a number ("two thousand and five hundred"). */
function splitOnAnd(text: string): string[] {
  const parts = text.split(/\s+(?:and|&|plus)\s+|\s*និង\s*/i);
  const out: string[] = [];
  for (const part of parts) {
    const first = part.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    const prev = out.length ? out[out.length - 1].trim().split(/\s+/).pop()?.toLowerCase() ?? '' : '';
    const numberJoin = out.length > 0 && (first in NUMBER_WORDS || /^[\d០-៩]/.test(first)) && (prev in NUMBER_WORDS || /^[\d០-៩]/.test(prev) || prev === 'hundred' || prev === 'thousand');
    if (numberJoin) out[out.length - 1] += ` and ${part}`;
    else out.push(part);
  }
  return out;
}

export function splitSpoken(text: string): string[] {
  return text.split(/\s*(?:\.{2,}|…|\n|;|។|,\s+(?=\D)|\bnext\b)\s*/i)
    .flatMap(splitOnAnd)
    .map((s) => s.trim()).filter(Boolean);
}
