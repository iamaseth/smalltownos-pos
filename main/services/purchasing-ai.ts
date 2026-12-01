import type { getDatabase } from '../db';

/**
 * Reads what staff said ("I need chicken, beef and shrimp, two kilo each") with Google's AI and turns it into
 * order lines matched to the inventory. Uses the same GOOGLE_AI_API_KEY as the recipe helper. Read-only: it never
 * saves anything; the phone still shows every line to check before it is added.
 */

type Db = ReturnType<typeof getDatabase>;

const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const MAX_ITEMS = 400;
const MAX_TEXT = 1500;
const UNITS = ['kg', 'g', 'l', 'ml', 'each', 'pack'];
const UNIT_ALIASES: Record<string, string> = {
  kilo: 'kg', kilos: 'kg', kgs: 'kg', kilogram: 'kg', kilograms: 'kg', gram: 'g', grams: 'g',
  litre: 'l', liter: 'l', litres: 'l', liters: 'l', piece: 'each', pieces: 'each', pcs: 'each', packs: 'pack',
};

export class PurchasingAiError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export function purchasingAiReady(): boolean {
  return Boolean(process.env.GOOGLE_AI_API_KEY?.trim());
}

export interface UnderstoodItem {
  id: string; name: string; name_km: string | null; base_unit: string; pack_size: number | null; pack_label: string | null;
  category: string | null; stock_quantity: number; unit_cost: number | null; needs_review: number;
  usual_vendor_id: string | null; usual_vendor_name: string | null;
}
export interface UnderstoodLine {
  said: string;
  name: string;
  item: UnderstoodItem | null;
  choices: UnderstoodItem[];
  quantity: number | null;
  unit: string | null;
  price_minor: number | null;
  currency: 'USD' | 'KHR' | null;
}

interface AiLine { said?: unknown; name?: unknown; item?: unknown; choices?: unknown; quantity?: unknown; unit?: unknown; price?: unknown; currency?: unknown }

const SELECT_ITEMS = `
  SELECT s.id, s.name, s.name_km, s.base_unit, s.pack_size, s.pack_label, s.category, s.stock_quantity, s.unit_cost,
    COALESCE(s.needs_review, 0) AS needs_review, s.vendor_id AS usual_vendor_id, v.name AS usual_vendor_name
  FROM supplies s LEFT JOIN vendors v ON v.id = s.vendor_id AND v.deleted_at IS NULL
  WHERE s.deleted_at IS NULL AND s.is_active = 1`;

export function buildPrompt(text: string, items: UnderstoodItem[], memory: Array<{ word: string; name: string }>, withPrice: boolean): string {
  return [
    'You help the kitchen and bar of a small restaurant in Kampot, Cambodia write down what to buy.',
    'Below is what a staff member said, from phone speech recognition, in English or Khmer or both. It may have recognition mistakes,',
    'filler ("I need", "uh", "and then"), and several items in one sentence without pauses. Split it into one line per item to buy.',
    'An amount said once for several items ("chicken and beef, two kilo each") applies to each of them.',
    withPrice ? 'A price after an item belongs to that item. "riel" means KHR; "dollar" or "$" means USD.' : 'Ignore prices.',
    '',
    'Match each line to the inventory list by its number. Use "item" only when one inventory item is clearly meant.',
    'When several kinds fit (for example "beef" and there are three beef items), leave "item" at 0 and list their numbers in "choices", best first.',
    'When nothing in the list fits, leave both empty and put a short plain English name in "name".',
    'Words staff used before and what they meant:',
    memory.length ? memory.map((m) => `"${m.word}" → ${m.name}`).join('; ') : '(none yet)',
    '',
    'Inventory (number | English | Khmer | unit):',
    items.map((it, i) => `${i + 1} | ${it.name} | ${it.name_km ?? ''} | ${it.base_unit}`).join('\n'),
    '',
    `Units: ${UNITS.join(', ')} ("kilo" is kg, "litre" is l, bags/boxes/bottles/pieces are each unless a pack is meant). Leave unit empty when none was said.`,
    '',
    'What was said:',
    text,
  ].join('\n');
}

function toNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Turns the AI's answer into lines, keeping only item numbers that exist. Exported for tests. */
export function readAnswer(answer: unknown, items: UnderstoodItem[], withPrice: boolean): UnderstoodLine[] {
  const raw = (answer && typeof answer === 'object' && Array.isArray((answer as { lines?: unknown }).lines))
    ? (answer as { lines: AiLine[] }).lines : [];
  const pick = (n: unknown) => {
    const i = Math.round(Number(n));
    return Number.isInteger(i) && i >= 1 && i <= items.length ? items[i - 1] : null;
  };
  const lines: UnderstoodLine[] = [];
  for (const line of raw.slice(0, 40)) {
    let item = pick(line.item);
    let choices = (Array.isArray(line.choices) ? line.choices : []).map(pick).filter((c): c is UnderstoodItem => Boolean(c));
    choices = choices.filter((c, i) => choices.findIndex((d) => d.id === c.id) === i && c.id !== item?.id).slice(0, 12);
    if (!item && choices.length === 1) { item = choices[0]; choices = []; }
    const name = typeof line.name === 'string' ? line.name.trim().slice(0, 80) : '';
    if (!item && choices.length === 0 && !name) continue;
    const unitWord = typeof line.unit === 'string' ? line.unit.trim().toLowerCase() : '';
    const unit = UNITS.includes(unitWord) ? unitWord : UNIT_ALIASES[unitWord] ?? null;
    const currency = line.currency === 'USD' || line.currency === 'KHR' ? line.currency : null;
    const price = withPrice ? toNumber(line.price) : null;
    lines.push({
      said: typeof line.said === 'string' ? line.said.trim().slice(0, 120) : name,
      name: item?.name ?? name,
      item,
      choices: item ? [] : choices,
      quantity: toNumber(line.quantity),
      unit,
      price_minor: price === null || !currency ? null : currency === 'USD' ? Math.round(price * 100) : Math.round(price),
      currency: price === null ? null : currency,
    });
  }
  return lines;
}

export async function understandSpoken(
  db: Db,
  input: { text: unknown; withPrice?: unknown; userId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ lines: UnderstoodLine[] }> {
  const apiKey = process.env.GOOGLE_AI_API_KEY?.trim();
  if (!apiKey) throw new PurchasingAiError(503, 'AI is not set up: GOOGLE_AI_API_KEY is missing on the server');
  const text = typeof input.text === 'string' ? input.text.normalize('NFC').trim().slice(0, MAX_TEXT) : '';
  if (!text) throw new PurchasingAiError(400, 'Nothing was said');
  const withPrice = input.withPrice === true;

  const items = db.prepare(`${SELECT_ITEMS} ORDER BY s.name COLLATE NOCASE LIMIT ?`).all(MAX_ITEMS) as UnderstoodItem[];
  const memory = db.prepare(`
    SELECT m.word, s.name FROM purchase_word_memory m JOIN supplies s ON s.id = m.supply_id AND s.deleted_at IS NULL
    WHERE m.user_id IN (?, '') ORDER BY m.user_id = ? DESC, m.uses DESC LIMIT 60
  `).all(input.userId, input.userId) as Array<{ word: string; name: string }>;

  const model = (process.env.GOOGLE_AI_MODEL?.trim() || DEFAULT_MODEL).replace(/[^a-zA-Z0-9._-]/g, '');
  let response: Response;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildPrompt(text, items, memory, withPrice) }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              lines: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    said: { type: 'STRING' },
                    name: { type: 'STRING' },
                    item: { type: 'INTEGER' },
                    choices: { type: 'ARRAY', items: { type: 'INTEGER' } },
                    quantity: { type: 'NUMBER', nullable: true },
                    unit: { type: 'STRING', nullable: true },
                    price: { type: 'NUMBER', nullable: true },
                    currency: { type: 'STRING', nullable: true },
                  },
                  required: ['said', 'name', 'item'],
                },
              },
            },
            required: ['lines'],
          },
        },
      }),
    });
  } catch {
    throw new PurchasingAiError(502, 'Could not reach the AI. Check the internet and try again');
  }
  if (!response.ok) throw new PurchasingAiError(502, `The AI returned an error (${response.status})`);
  let answer: unknown;
  try {
    const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    answer = JSON.parse(String(payload.candidates?.[0]?.content?.parts?.[0]?.text));
  } catch {
    throw new PurchasingAiError(502, 'The AI answer could not be read');
  }
  return { lines: readAnswer(answer, items, withPrice) };
}
