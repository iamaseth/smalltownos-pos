/**
 * BackStreet Riverside — Price sheets for market vendors and vendors with no system.
 *
 * Print: one sheet per vendor with its items (English + Khmer), the last price in riel, and six boxes
 * per price with a faint 8 in each, so the vendor writes one digit per box. The sheet has a short
 * number and a QR with that number, so the photo goes back to the right vendor and list.
 * Read: a photo of the filled sheet is read by Google's AI (same GOOGLE_AI_API_KEY as the other
 * helpers). Read-only: nothing is saved; the screen shows was → new with a "check" when the change
 * is more than 25%, and every number can be fixed.
 * Save: only the prices someone confirmed, for THIS vendor only (its catalog listing, with price
 * history "price_sheet"), then that vendor's cost for the ingredient is refreshed the same way an
 * imported catalog does it. Another vendor's price for the same ingredient is never touched.
 *
 * Items on a sheet: either this vendor's own items (its catalog listings and ingredients whose usual
 * vendor it is), or whole ingredient categories (Vegetables, Meat, Fish…) for a wet-market vendor who
 * may sell anything, plus 5 blank rows where the vendor writes other items with a price. A blank row
 * comes back as "new item: <what was written>" and a manager says which ingredient it is, or skips it:
 * nothing is created or linked by itself. Saving a price for an ingredient this vendor had no listing
 * for gives the vendor a listing for it (the person chose the vendor, the row and pressed Save).
 * Prices are written in riel and kept in dollars at the till's exchange rate (Settings).
 */
import { randomBytes } from 'crypto';
import QRCode from 'qrcode';
import { getDatabase, now, withTxn } from '../db';
import { syncSupplyVendor } from './vendor-catalog';

type Db = ReturnType<typeof getDatabase>;

export class PriceSheetError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

export const CHECK_CHANGE_PCT = 25;
const MAX_LINES = 120;
export const BLANK_ROWS = 5;
const MAX_PHOTO_CHARS = 8_000_000;
const PHOTO = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface SheetLine {
  row: number;
  /** The vendor's catalog listing, or null when the ingredient has no listing with this vendor yet. */
  catalogItemId: string | null;
  supplyId: string | null;
  name: string;
  nameKm: string | null;
  unit: string;
  /** Last price from THIS vendor in riel (rounded to 100), or null when there is none. */
  lastRiel: number | null;
  category?: string | null;
  /** A blank row: the vendor writes the item name and a price. */
  blank?: boolean;
}
export interface Sheet { id: string; vendorId: string; vendorName: string; rate: number; lines: SheetLine[]; createdAt: string; createdBy: string; savedAt: string | null; categories: string[] | null }

const ready = new WeakSet<object>();
function table(db: Db): Db {
  if (!ready.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS price_sheets (
        id TEXT PRIMARY KEY,
        vendor_id TEXT NOT NULL,
        rate REAL NOT NULL,
        lines_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by_name TEXT NOT NULL DEFAULT '',
        saved_at TEXT,
        saved_by_name TEXT,
        categories_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_price_sheets_vendor ON price_sheets(vendor_id, created_at);
    `);
    ready.add(db);
  }
  return db;
}

export function exchangeRate(db: Db): number {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'usd_khr_exchange_rate'").get() as { value?: string } | undefined;
  const n = Number(row?.value);
  return Number.isFinite(n) && n > 1000 ? n : 4100;
}

function vendorRow(db: Db, vendorId: string): { id: string; name: string } {
  const v = db.prepare('SELECT id, name FROM vendors WHERE id = ? AND deleted_at IS NULL').get(vendorId) as { id: string; name: string } | undefined;
  if (!v) throw new PriceSheetError(404, 'That vendor was not found.');
  return v;
}

const toRiel = (usd: number | null, rate: number) => (usd && usd > 0 ? Math.round((usd * rate) / 100) * 100 : null);

function unitFor(baseUnit: string | null): { label: string; holds: number } {
  if (baseUnit === 'g') return { label: 'kg', holds: 1000 };
  if (baseUnit === 'ml') return { label: 'L', holds: 1000 };
  return { label: baseUnit || 'each', holds: 1 };
}

/** Ingredient categories with how many active ingredients each has (for choosing what to print). */
export function sheetCategories(db: Db = getDatabase()): { name: string; count: number }[] {
  return (db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(category), ''), 'Other') AS name, COUNT(*) AS count FROM supplies
    WHERE is_active = 1 AND deleted_at IS NULL GROUP BY 1 ORDER BY name = 'Other', name
  `).all() as { name: string; count: number }[]);
}

/** What goes on a sheet: this vendor's items, or every ingredient in the chosen categories. */
export function sheetLines(vendorId: string, categories: string[] | null = null, db: Db = getDatabase()): SheetLine[] {
  vendorRow(db, vendorId);
  const rate = exchangeRate(db);
  const listings = db.prepare(`
    SELECT c.id, c.name, c.name_km, c.packing, c.box_price, c.supply_id, s.name_km AS supply_km, s.category AS supply_cat
    FROM vendor_catalog_items c LEFT JOIN supplies s ON s.id = c.supply_id
    WHERE c.vendor_id = ? AND c.is_active = 1 ORDER BY LOWER(c.name)
  `).all(vendorId) as { id: string; name: string; name_km: string | null; packing: string | null; box_price: number | null; supply_id: string | null; supply_km: string | null; supply_cat: string | null }[];
  const bySupply = new Map(listings.filter((l) => l.supply_id).map((l) => [String(l.supply_id), l]));
  let lines: SheetLine[];
  if (categories && categories.length) {
    const want = new Set(categories);
    const supplies = (db.prepare(`
      SELECT id, name, name_km, base_unit, COALESCE(NULLIF(TRIM(category), ''), 'Other') AS category FROM supplies
      WHERE is_active = 1 AND deleted_at IS NULL ORDER BY category, LOWER(name)
    `).all() as { id: string; name: string; name_km: string | null; base_unit: string | null; category: string }[]).filter((s) => want.has(s.category));
    lines = supplies.map((s) => {
      const l = bySupply.get(s.id);
      const u = unitFor(s.base_unit);
      return { row: 0, catalogItemId: l?.id ?? null, supplyId: s.id, name: s.name, nameKm: s.name_km, unit: l?.packing || u.label, lastRiel: l ? toRiel(l.box_price, rate) : null, category: s.category };
    });
  } else {
    const usual = db.prepare(`
      SELECT id, name, name_km, base_unit, unit_cost, category FROM supplies
      WHERE vendor_id = ? AND is_active = 1 AND deleted_at IS NULL ORDER BY LOWER(name)
    `).all(vendorId) as { id: string; name: string; name_km: string | null; base_unit: string | null; unit_cost: number | null; category: string | null }[];
    lines = listings.map((l) => ({
      row: 0, catalogItemId: l.id, supplyId: l.supply_id, name: l.name, nameKm: l.name_km || l.supply_km || null,
      unit: l.packing || 'each', lastRiel: toRiel(l.box_price, rate), category: l.supply_cat,
    }));
    for (const s of usual) {
      if (bySupply.has(s.id)) continue;
      const u = unitFor(s.base_unit);
      lines.push({ row: 0, catalogItemId: null, supplyId: s.id, name: s.name, nameKm: s.name_km, unit: u.label, lastRiel: toRiel(s.unit_cost ? s.unit_cost * u.holds : null, rate), category: s.category });
    }
  }
  lines = lines.slice(0, MAX_LINES);
  for (let i = 0; i < BLANK_ROWS; i++) lines.push({ row: 0, catalogItemId: null, supplyId: null, name: '', nameKm: null, unit: '', lastRiel: null, blank: true });
  return lines.map((l, i) => ({ ...l, row: i + 1 }));
}

function code(): string {
  const bytes = randomBytes(6);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function toSheet(db: Db, r: Record<string, unknown>): Sheet {
  return {
    id: String(r.id), vendorId: String(r.vendor_id), vendorName: vendorRow(db, String(r.vendor_id)).name, rate: Number(r.rate),
    lines: JSON.parse(String(r.lines_json)) as SheetLine[], createdAt: String(r.created_at), createdBy: String(r.created_by_name || ''),
    savedAt: (r.saved_at as string) ?? null,
    categories: r.categories_json ? JSON.parse(String(r.categories_json)) as string[] : null,
  };
}

/** A new sheet for printing (a fixed snapshot of the items and last prices). */
export async function makeSheet(vendorId: string, input: { categories?: unknown }, byName: string, db: Db = getDatabase()): Promise<{ sheet: Sheet; qrSvg: string }> {
  table(db);
  const known = new Set(sheetCategories(db).map((c) => c.name));
  const asked = Array.isArray(input.categories) ? input.categories.map(String) : [];
  const cats = [...new Set(asked.filter((c) => known.has(c)))];
  if (asked.length && !cats.length) throw new PriceSheetError(400, 'Those categories are not on the ingredient list.');
  const lines = sheetLines(vendorId, cats.length ? cats : null, db);
  if (lines.every((l) => l.blank)) throw new PriceSheetError(400, cats.length ? 'No ingredients in those categories.' : 'This vendor has no items yet. Choose categories instead.');
  const id = code();
  db.prepare('INSERT INTO price_sheets (id, vendor_id, rate, lines_json, created_at, created_by_name, categories_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, vendorId, exchangeRate(db), JSON.stringify(lines), now(), byName, cats.length ? JSON.stringify(cats) : null);
  return getSheet(id, db);
}

export async function getSheet(id: string, db: Db = getDatabase()): Promise<{ sheet: Sheet; qrSvg: string }> {
  table(db);
  const r = db.prepare('SELECT * FROM price_sheets WHERE id = ?').get(String(id).toUpperCase()) as Record<string, unknown> | undefined;
  if (!r) throw new PriceSheetError(404, 'That price sheet was not found.');
  const sheet = toSheet(db, r);
  const qrSvg = await QRCode.toString(`BACKSTREET-PRICE-SHEET:${sheet.id}`, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
  return { sheet, qrSvg };
}

export function listSheets(vendorId: string, db: Db = getDatabase()): { id: string; createdAt: string; createdBy: string; lines: number; savedAt: string | null }[] {
  table(db);
  vendorRow(db, vendorId);
  return (db.prepare('SELECT * FROM price_sheets WHERE vendor_id = ? ORDER BY created_at DESC LIMIT 20').all(vendorId) as Record<string, unknown>[])
    .map((r) => ({ id: String(r.id), createdAt: String(r.created_at), createdBy: String(r.created_by_name || ''), lines: (JSON.parse(String(r.lines_json)) as unknown[]).length, savedAt: (r.saved_at as string) ?? null }));
}

export interface ReadLine { row: number; name: string; unit: string; wasRiel: number | null; readRiel: number | null; changePct: number | null; check: boolean; blank: boolean; written: string | null }

/** Turns the AI's answer into lines: only rows on the sheet, only whole riel amounts up to 6 digits. Exported for tests. */
export function readAnswer(answer: unknown, sheet: Sheet): ReadLine[] {
  const rows = (answer && typeof answer === 'object' && Array.isArray((answer as { rows?: unknown }).rows)) ? (answer as { rows: { row?: unknown; digits?: unknown; written?: unknown }[] }).rows : [];
  const got = new Map<number, number>();
  const words = new Map<number, string>();
  // A row answered twice with different numbers is not certain: leave it for a person to type.
  const seen = new Map<number, string>();
  const unsure = new Set<number>();
  for (const r of rows) {
    const row = Math.round(Number(r.row));
    const digits = String(r.digits ?? '').replace(/\D/g, '');
    if (seen.has(row) && seen.get(row) !== digits) unsure.add(row);
    seen.set(row, digits);
  }
  for (const r of rows) {
    const row = Math.round(Number(r.row));
    if (!Number.isInteger(row) || row < 1 || row > sheet.lines.length) continue;
    const written = typeof r.written === 'string' ? r.written.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (written && sheet.lines[row - 1].blank) words.set(row, written);
    const digits = String(r.digits ?? '').replace(/\D/g, '');
    if (!digits || digits.length > 6 || unsure.has(row)) continue;
    const v = Number(digits);
    if (v > 0) got.set(row, v);
  }
  return sheet.lines.filter((l) => !l.blank || words.has(l.row) || got.has(l.row)).map((l) => {
    const read = got.get(l.row) ?? null;
    const changePct = read !== null && l.lastRiel ? Math.round(((read - l.lastRiel) / l.lastRiel) * 1000) / 10 : null;
    return {
      row: l.row, name: l.blank ? (words.get(l.row) ?? '') : l.name, unit: l.unit, wasRiel: l.lastRiel, readRiel: read, changePct,
      check: read !== null && (l.blank || (changePct === null ? !l.lastRiel : Math.abs(changePct) > CHECK_CHANGE_PCT)),
      blank: Boolean(l.blank), written: l.blank ? (words.get(l.row) ?? null) : null,
    };
  });
}

export function buildPrompt(sheet: Sheet): string {
  return [
    'This is a photo of a printed price sheet from a restaurant in Cambodia, filled in by hand by a market vendor.',
    `It should show sheet number ${sheet.id}. Each numbered row is one item; the "New price" column has six boxes, one handwritten digit per box (a faint printed 8 sits behind each box; ignore the faint 8s).`,
    'For every row, read only the handwritten digits from left to right as one number in riel. If the boxes of a row are empty, give an empty string.',
    `Rows ${sheet.lines.filter((l) => l.blank).map((l) => l.row).join(', ')} are blank rows: the vendor may have written an item name by hand (Khmer or English). Put that text in "written" exactly as written, or an empty string.`,
    'Do not guess digits you cannot see. Do not add zeros. Ignore the printed "last price" column.',
    `Rows on the sheet: ${sheet.lines.map((l) => `${l.row}=${l.blank ? '(blank)' : l.name}`).join('; ')}.`,
    'Also say which sheet number you see printed (or empty).',
  ].join('\n');
}

/** Reads a photo of a filled sheet. Never saves anything. */
export async function readSheetPhoto(id: string, photo: unknown, db: Db = getDatabase(), fetchImpl: typeof fetch = fetch): Promise<{ sheetSeen: string | null; lines: ReadLine[] }> {
  const { sheet } = await getSheet(id, db);
  const apiKey = process.env.GOOGLE_AI_API_KEY?.trim();
  if (!apiKey) throw new PriceSheetError(503, 'Reading photos is not set up (GOOGLE_AI_API_KEY is missing on the server). Type the numbers instead.');
  if (typeof photo !== 'string' || photo.length > MAX_PHOTO_CHARS) throw new PriceSheetError(400, 'The photo is missing or too large.');
  const m = PHOTO.exec(photo);
  if (!m) throw new PriceSheetError(400, 'The photo must be a JPEG, PNG or WebP picture.');
  const model = (process.env.GOOGLE_AI_MODEL?.trim() || DEFAULT_MODEL).replace(/[^a-zA-Z0-9._-]/g, '');
  let response: Response;
  try {
    response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildPrompt(sheet) }, { inline_data: { mime_type: `image/${m[1]}`, data: m[2] } }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              sheet: { type: 'STRING' },
              rows: { type: 'ARRAY', items: { type: 'OBJECT', properties: { row: { type: 'INTEGER' }, digits: { type: 'STRING' }, written: { type: 'STRING' } }, required: ['row', 'digits'] } },
            },
            required: ['rows'],
          },
        },
      }),
    });
  } catch {
    throw new PriceSheetError(502, 'Could not reach the AI. Check the internet and try again, or type the numbers.');
  }
  if (!response.ok) throw new PriceSheetError(502, 'The AI could not read the photo. Try a clearer photo, or type the numbers.');
  let answer: unknown = null;
  try {
    const body = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    answer = JSON.parse(body.candidates?.[0]?.content?.parts?.[0]?.text ?? 'null');
  } catch { answer = null; }
  const seen = answer && typeof answer === 'object' && typeof (answer as { sheet?: unknown }).sheet === 'string' ? String((answer as { sheet: string }).sheet).toUpperCase().replace(/[^A-Z0-9]/g, '') || null : null;
  return { sheetSeen: seen, lines: readAnswer(answer, sheet) };
}

/** Saves the confirmed prices (riel) for this sheet's vendor only. */
export function savePrices(id: string, input: unknown, byName: string, db: Db = getDatabase()): { saved: number; skipped: number } {
  table(db);
  const r = db.prepare('SELECT * FROM price_sheets WHERE id = ?').get(String(id).toUpperCase()) as Record<string, unknown> | undefined;
  if (!r) throw new PriceSheetError(404, 'That price sheet was not found.');
  const sheet = toSheet(db, r);
  const prices = Array.isArray((input as { prices?: unknown })?.prices) ? (input as { prices: { row?: unknown; riel?: unknown; supplyId?: unknown }[] }).prices : [];
  const rate = exchangeRate(db);
  const t = now();
  let saved = 0; let skipped = 0;
  withTxn(() => {
    for (const p of prices) {
      const line = sheet.lines.find((l) => l.row === Math.round(Number(p.row)));
      const riel = Math.round(Number(p.riel));
      if (!line || !Number.isFinite(riel) || riel <= 0 || riel > 999_999) { skipped += 1; continue; }
      const usd = Math.round((riel / rate) * 10000) / 10000;
      let itemId = line.catalogItemId;
      // A blank row: the person said which ingredient the written name is.
      const supplyForRow = line.blank ? (typeof p.supplyId === 'string' && p.supplyId ? p.supplyId : null) : line.supplyId;
      if (line.blank && !supplyForRow) { skipped += 1; continue; }
      if (!itemId && supplyForRow) {
        const already = db.prepare('SELECT id FROM vendor_catalog_items WHERE vendor_id = ? AND supply_id = ? AND is_active = 1').get(sheet.vendorId, supplyForRow) as { id: string } | undefined;
        if (already) itemId = already.id;
      }
      if (itemId) {
        const item = db.prepare('SELECT id, box_price, retail_price, supply_id FROM vendor_catalog_items WHERE id = ? AND vendor_id = ?').get(itemId, sheet.vendorId) as { id: string; box_price: number | null; retail_price: number | null; supply_id: string | null } | undefined;
        if (!item) { skipped += 1; continue; }
        if (item.box_price === usd) { skipped += 1; continue; }
        db.prepare('UPDATE vendor_catalog_items SET box_price = ?, updated_at = ? WHERE id = ?').run(usd, t, item.id);
        db.prepare(`INSERT INTO vendor_price_history (catalog_item_id, vendor_id, old_price, new_price, old_retail_price, new_retail_price, source, changed_at) VALUES (?, ?, ?, ?, ?, ?, 'price_sheet', ?)`)
          .run(item.id, sheet.vendorId, item.box_price, usd, item.retail_price, item.retail_price, t);
        if (item.supply_id) syncSupplyVendor(db, item.supply_id, sheet.vendorId);
      } else if (supplyForRow) {
        // This vendor has no listing for the ingredient yet: the person chose the vendor, the row and pressed Save.
        const supply = db.prepare('SELECT id, name, name_km, base_unit FROM supplies WHERE id = ? AND deleted_at IS NULL').get(supplyForRow) as { id: string; name: string; name_km: string | null; base_unit: string | null } | undefined;
        if (!supply) { skipped += 1; continue; }
        const u = unitFor(supply.base_unit);
        itemId = `vci_${randomBytes(8).toString('hex')}`;
        db.prepare(`INSERT INTO vendor_catalog_items (id, vendor_id, code, barcode, name, name_km, category, packing, pack_size, box_price, retail_price, supply_id, holds_quantity, is_main, is_active, created_at, updated_at)
          VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?, 1, 1, ?, ?)`).run(itemId, sheet.vendorId, supply.name, supply.name_km, `1 ${u.label}`, usd, supply.id, u.holds, t, t);
        db.prepare(`INSERT INTO vendor_price_history (catalog_item_id, vendor_id, old_price, new_price, old_retail_price, new_retail_price, source, changed_at) VALUES (?, ?, NULL, ?, NULL, NULL, 'price_sheet', ?)`).run(itemId, sheet.vendorId, usd, t);
        syncSupplyVendor(db, supply.id, sheet.vendorId);
      } else { skipped += 1; continue; }
      saved += 1;
    }
    db.prepare('UPDATE price_sheets SET saved_at = ?, saved_by_name = ? WHERE id = ?').run(t, byName, sheet.id);
  });
  return { saved, skipped };
}

/** For blank rows: find the ingredient the vendor wrote (English or Khmer name). */
export function findIngredients(q: unknown, db: Db = getDatabase()): { id: string; name: string; nameKm: string | null; category: string | null }[] {
  const term = String(q ?? '').trim().slice(0, 40);
  if (!term) return [];
  return (db.prepare(`
    SELECT id, name, name_km, category FROM supplies WHERE is_active = 1 AND deleted_at IS NULL
      AND (name LIKE ? ESCAPE '\\' OR name_km LIKE ? ESCAPE '\\') ORDER BY LOWER(name) LIMIT 20
  `).all(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) as { id: string; name: string; name_km: string | null; category: string | null }[])
    .map((r) => ({ id: r.id, name: r.name, nameKm: r.name_km, category: r.category }));
}
