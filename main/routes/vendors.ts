import { Router, Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { vendorLanguage } from '../services/vendor-order-link';
import { importVendorPhotos, readPhoto, removePhoto, setPhoto } from '../services/item-photos';
import { getDatabase, now } from '../db';
import { hasPermission, requirePermission } from '../services/authorization';
import { importVendors } from '../services/vendor-import';
import { rateLimit } from '../middleware/security';
import { aiSuggestLink, detectVendor, importCatalog, linkCatalogItem, linkMany, listCatalog, matchVendor, priceColumnsOf, rowsFromXlsx, suggestLinks, unlinkCatalogItem, updateListing } from '../services/vendor-catalog';
import { withTxn } from '../db';
import { allCatalog, vendorProfile, vendorsOverview } from '../services/vendor-pages';

const router = Router();

interface VendorRow {
  language?: string | null;
  id: string;
  name: string;
  phone: string | null;
  phone_2: string | null;
  telegram: string | null;
  country_code: string | null;
  contact_name: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
  payment_terms_days: number | null;
  price_tier: string | null;
  is_active: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

function fail(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

function cleanText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

/** "@name", "name", "t.me/name" or "https://t.me/name" → "@name". */
export function normalizeTelegram(value: unknown): string | null {
  const raw = cleanText(value, 120);
  if (!raw) return null;
  const handle = raw.replace(/^https?:\/\//i, '').replace(/^(www\.)?(t|telegram)\.me\//i, '').replace(/^@+/, '').split(/[/?#]/)[0];
  if (!/^[A-Za-z0-9_]{3,64}$/.test(handle)) throw Object.assign(new Error('Telegram username can only use letters, numbers and _'), { statusCode: 400 });
  return `@${handle}`;
}

/** "+855", "855" or "00855" → "+855". */
export function normalizeCountryCode(value: unknown): string | null {
  const raw = cleanText(value, 8);
  if (!raw) return null;
  const digits = raw.replace(/^\+|^00/, '').replace(/\D/g, '');
  if (!/^\d{1,4}$/.test(digits)) throw Object.assign(new Error('Country code must be like +855'), { statusCode: 400 });
  return `+${digits}`;
}

/** Credit days: "", null → none; 0 = cash on delivery; up to 365. */
export function cleanTermsDays(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw Object.assign(new Error('Payment terms must be a number of days from 0 to 365'), { statusCode: 400 });
  return days;
}

/** The supplier's price level we buy at, e.g. "offer". Lower case, short. */
export function cleanPriceTier(value: unknown): string | null {
  const tier = cleanText(value, 40);
  return tier ? tier.toLowerCase() : null;
}

function getVendor(id: string): VendorRow | undefined {
  return getDatabase().prepare('SELECT * FROM vendors WHERE id = ? AND deleted_at IS NULL').get(id) as VendorRow | undefined;
}

/** Public photo reads: generous for a page of thumbnails, but bounded. */
const photoReadLimit = rateLimit({ windowMs: 60 * 1000, max: 600, message: 'Too many requests. Please try again later.' });

function sendPhoto(res: Response, photo: { mime: string; bytes: Buffer } | null): void {
  if (!photo) { res.status(404).json({ error: 'No photo' }); return; }
  res.setHeader('Content-Type', photo.mime);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(photo.bytes);
}

function photoFail(res: Response, error: unknown): void {
  const status = (error as { statusCode?: number }).statusCode ?? 500;
  if (status >= 500) console.error('[Vendors] photo error:', error);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : (error as Error).message });
}

function actor(req: Request): string | null {
  return (req as Request & { user?: { userId?: string } }).user?.userId ?? null;
}

/** Public like menu pictures; also shown on the vendor's order page. */
router.get('/catalog-photo/:itemId', photoReadLimit, (req: Request, res: Response) => {
  try { sendPhoto(res, readPhoto(getDatabase(), 'catalog', String(req.params.itemId))); } catch (error) { photoFail(res, error); }
});

router.put('/:id/catalog/:itemId/photo', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const owned = db.prepare('SELECT 1 FROM vendor_catalog_items WHERE id = ? AND vendor_id = ?').get(String(req.params.itemId), String(req.params.id));
    if (!owned) return fail(res, 404, 'Vendor product not found');
    res.json(setPhoto(db, 'catalog', String(req.params.itemId), (req.body || {}).data, actor(req)));
  } catch (error) { photoFail(res, error); }
});

router.delete('/:id/catalog/:itemId/photo', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const owned = db.prepare('SELECT 1 FROM vendor_catalog_items WHERE id = ? AND vendor_id = ?').get(String(req.params.itemId), String(req.params.id));
    if (!owned) return fail(res, 404, 'Vendor product not found');
    removePhoto(db, 'catalog', String(req.params.itemId));
    res.json({ ok: true });
  } catch (error) { photoFail(res, error); }
});

/** Many photos at once, matched to products by file name (barcode or vendor code). */
router.post('/:id/catalog/photos', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    if (!getVendor(String(req.params.id))) return fail(res, 404, 'Vendor not found');
    res.json(importVendorPhotos(db, String(req.params.id), (req.body || {}).files, actor(req)));
  } catch (error) { photoFail(res, error); }
});

router.get('/', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  const includeInactive = req.query.include_inactive === 'true' || req.query.include_inactive === '1';
  const vendors = getDatabase().prepare(`
    SELECT * FROM vendors
    WHERE deleted_at IS NULL ${includeInactive ? '' : 'AND is_active = 1'}
    ORDER BY name COLLATE NOCASE
  `).all();
  res.json({ vendors });
});

// Pages: the vendor list with what we owe, one vendor's profile, and every vendor's catalogue.
router.get('/overview', requirePermission('supplies.manage'), (_req: Request, res: Response) => {
  res.json({ vendors: vendorsOverview(getDatabase()) });
});

router.get('/catalog/all', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  res.json({ items: allCatalog(getDatabase(), { vendor_id: req.query.vendor_id, q: req.query.q, status: req.query.status }) });
});

router.get('/:id/profile', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    res.json(vendorProfile(getDatabase(), String(req.params.id)));
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    fail(res, status, status === 500 ? 'Internal server error' : (error as Error).message);
  }
});

/** Creates a vendor; throws a 409-style error object when the name is taken. */
export function insertVendor(body: Record<string, unknown>): VendorRow {
  const name = cleanText(body.name, 200);
  if (!name) throw Object.assign(new Error('Vendor name is required'), { statusCode: 400 });
  const db = getDatabase();
  const duplicate = db.prepare('SELECT 1 FROM vendors WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE').get(name);
  if (duplicate) throw Object.assign(new Error('A vendor with this name already exists'), { statusCode: 409 });
  const id = `ven_${randomBytes(8).toString('hex')}`;
  const timestamp = now();
  db.prepare(`
    INSERT INTO vendors (id, name, phone, phone_2, telegram, country_code, contact_name, email, address, notes, payment_terms_days, price_tier, language, is_active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, name, cleanText(body.phone, 60), cleanText(body.phone_2, 60), normalizeTelegram(body.telegram), normalizeCountryCode(body.country_code) ?? '+855', cleanText(body.contact_name, 120),
    cleanText(body.email, 200), cleanText(body.address, 300), cleanText(body.notes, 500), cleanTermsDays(body.payment_terms_days), cleanPriceTier(body.price_tier), vendorLanguage(body.language), timestamp, timestamp);
  return getVendor(id) as VendorRow;
}

/** Load vendors from a file: preview (dry_run, the default) then confirm. Never makes a vendor twice or changes one. */
router.post('/import', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const user = (req as Request & { user?: { userId?: string } }).user;
    const me = user?.userId ? String(user.userId) : '';
    const name = (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(me) as { name?: string } | undefined)?.name || 'Owner';
    const body = req.body || {};
    res.json(importVendors(Array.isArray(body.rows) ? body.rows : [], { dryRun: body.dry_run !== false, canPayables: !!me && hasPermission(me, 'payables.manage'), actorName: name }));
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status === 500) console.error('[API] Vendor import error:', error);
    fail(res, status, status === 500 ? 'Internal server error' : (error as Error).message);
  }
});

router.post('/', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    res.status(201).json({ vendor: insertVendor(req.body || {}) });
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    fail(res, status, status === 500 ? 'Internal server error' : (error as Error).message);
  }
});

router.put('/:id', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const existing = getVendor(String(req.params.id));
    if (!existing) return fail(res, 404, 'Vendor not found');
    const body = req.body || {};
    const name = body.name === undefined ? existing.name : cleanText(body.name, 200);
    if (!name) return fail(res, 400, 'name is required');
    const db = getDatabase();
    const duplicate = db.prepare('SELECT 1 FROM vendors WHERE deleted_at IS NULL AND id != ? AND name = ? COLLATE NOCASE').get(existing.id, name);
    if (duplicate) return fail(res, 409, 'A vendor with this name already exists');
    db.prepare(`
      UPDATE vendors SET name = ?, phone = ?, phone_2 = ?, telegram = ?, country_code = ?, contact_name = ?, email = ?, address = ?, notes = ?, payment_terms_days = ?, price_tier = ?, language = ?, is_active = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `).run(
      name,
      body.phone === undefined ? existing.phone : cleanText(body.phone, 60),
      body.phone_2 === undefined ? existing.phone_2 : cleanText(body.phone_2, 60),
      body.telegram === undefined ? existing.telegram : normalizeTelegram(body.telegram),
      body.country_code === undefined ? existing.country_code : normalizeCountryCode(body.country_code),
      body.contact_name === undefined ? existing.contact_name : cleanText(body.contact_name, 120),
      body.email === undefined ? existing.email : cleanText(body.email, 200),
      body.address === undefined ? existing.address : cleanText(body.address, 300),
      body.notes === undefined ? existing.notes : cleanText(body.notes, 500),
      body.payment_terms_days === undefined ? existing.payment_terms_days : cleanTermsDays(body.payment_terms_days),
      body.price_tier === undefined ? existing.price_tier : cleanPriceTier(body.price_tier),
      body.language === undefined ? existing.language ?? null : vendorLanguage(body.language),
      body.is_active === undefined ? existing.is_active : (body.is_active ? 1 : 0),
      now(),
      existing.id,
    );
    res.json({ vendor: getVendor(existing.id) });
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    fail(res, status, status === 500 ? 'Internal server error' : (error as Error).message);
  }
});

router.delete('/:id', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  const existing = getVendor(String(req.params.id));
  if (!existing) return fail(res, 404, 'Vendor not found');
  const timestamp = now();
  getDatabase().prepare('UPDATE vendors SET deleted_at = ?, updated_at = ? WHERE id = ?').run(timestamp, timestamp, existing.id);
  res.json({ success: true });
});

function sendCatalogError(res: Response, error: unknown): void {
  const details = error as { statusCode?: unknown; message?: unknown };
  const status = Number.isInteger(details.statusCode) ? details.statusCode as number : 500;
  if (status === 500) console.error('[API] Vendor catalogue error:', error);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : details.message });
}

router.get('/:id/catalog', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 100) : undefined;
    res.json({ items: listCatalog(getDatabase(), String(req.params.id), search) });
  } catch (error) { sendCatalogError(res, error); }
});

/**
 * Import a catalogue file first and let it tell us the vendor. Dry run returns the
 * preview plus the vendor found in the file (and an existing match); saving either
 * uses vendor_id or creates new_vendor together with the catalogue.
 */
router.post('/catalog/import', requirePermission('supplies.manage'), async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const rows = typeof body.file_base64 === 'string' && body.file_base64.length > 0 ? await rowsFromXlsx(body.file_base64) : body.rows;
    if (!Array.isArray(rows)) throw Object.assign(new Error('The file has no rows'), { statusCode: 400 });
    const db = getDatabase();
    const detected = detectVendor(rows);
    const matched = matchVendor(db, detected);
    const priceColumn = typeof body.price_column === 'string' && body.price_column ? body.price_column : null;
    const chosen = typeof body.vendor_id === 'string' && body.vendor_id ? body.vendor_id : null;
    if (body.dry_run === true) {
      const vendorForPreview = chosen ?? matched;
      res.json({
        result: importCatalog(db, vendorForPreview, rows, true, priceColumn),
        detected_vendor: detected,
        matched_vendor_id: matched,
        price_columns: priceColumnsOf(rows),
        rows,
      });
      return;
    }
    const outcome = withTxn(() => {
      const vendorId = chosen ?? (body.new_vendor ? insertVendor(body.new_vendor).id : null);
      if (!vendorId) throw Object.assign(new Error('Choose a vendor or fill in the new vendor'), { statusCode: 400 });
      return { vendor_id: vendorId, result: importCatalog(db, vendorId, rows, false, priceColumn) };
    });
    res.json(outcome);
  } catch (error) { sendCatalogError(res, error); }
});

router.post('/:id/catalog/import', requirePermission('supplies.manage'), async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const rows = typeof body.file_base64 === 'string' && body.file_base64.length > 0
      ? await rowsFromXlsx(body.file_base64)
      : body.rows;
    const result = importCatalog(getDatabase(), String(req.params.id), rows, body.dry_run === true, typeof body.price_column === 'string' ? body.price_column : null);
    res.json({ result });
  } catch (error) { sendCatalogError(res, error); }
});

router.get('/:id/catalog/:itemId/prices', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  const history = getDatabase().prepare(`
    SELECT old_price, new_price, old_retail_price, new_retail_price, source, changed_at
    FROM vendor_price_history WHERE vendor_id = ? AND catalog_item_id = ? ORDER BY changed_at DESC, id DESC
  `).all(String(req.params.id), String(req.params.itemId));
  res.json({ history });
});

router.get('/:id/catalog/suggestions', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    res.json({ suggestions: suggestLinks(getDatabase(), String(req.params.id)) });
  } catch (error) { sendCatalogError(res, error); }
});

router.post('/:id/catalog/link-many', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const actorUserId = String((req as Request & { user?: { userId?: string } }).user?.userId || '') || undefined;
    const links = Array.isArray(req.body?.links)
      ? req.body.links.map((link: Record<string, unknown>) => ({ itemId: link.item_id, supplyId: link.supply_id, create: link.create }))
      : req.body?.links;
    res.json({ result: linkMany(getDatabase(), String(req.params.id), links, actorUserId) });
  } catch (error) { sendCatalogError(res, error); }
});

router.post('/:id/catalog/:itemId/ai-suggest', requirePermission('supplies.manage'), async (req: Request, res: Response) => {
  try {
    res.json({ suggestion: await aiSuggestLink(getDatabase(), String(req.params.id), String(req.params.itemId)) });
  } catch (error) { sendCatalogError(res, error); }
});

router.put('/:id/catalog/:itemId', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    res.json({ item: updateListing(getDatabase(), String(req.params.id), String(req.params.itemId), { holds: body.holds, isMain: body.is_main }) });
  } catch (error) { sendCatalogError(res, error); }
});

router.post('/:id/catalog/:itemId/link', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const actorUserId = String((req as Request & { user?: { userId?: string } }).user?.userId || '') || undefined;
    const item = linkCatalogItem(getDatabase(), String(req.params.id), String(req.params.itemId), {
      supplyId: body.supply_id,
      create: body.create === true,
      holds: body.holds,
      baseUnit: body.base_unit,
      actorUserId,
    });
    res.json({ item });
  } catch (error) { sendCatalogError(res, error); }
});

router.post('/:id/catalog/:itemId/unlink', requirePermission('supplies.manage'), (req: Request, res: Response) => {
  try {
    res.json({ item: unlinkCatalogItem(getDatabase(), String(req.params.id), String(req.params.itemId)) });
  } catch (error) { sendCatalogError(res, error); }
});

export const vendorRoutes = router;
