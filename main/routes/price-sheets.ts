import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { PriceSheetError, getSheet, listSheets, makeSheet, readSheetPhoto, savePrices, sheetCategories, sheetLines, findIngredients } from '../services/price-sheets';

/** Price sheets for market vendors (services/price-sheets.ts): the same people who manage vendors. */
const router = Router();
router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Wait a minute.' } }));
router.use(requirePermission('supplies.manage'));

const nameOf = (req: Request) => {
  const id = (req as unknown as { user?: { userId?: string | number } }).user?.userId;
  return ((id != null && getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(String(id))) as { name: string } | undefined)?.name ?? 'Owner';
};
function fail(res: Response, e: unknown): void {
  if (e instanceof PriceSheetError) { res.status(e.statusCode).json({ error: e.message }); return; }
  console.error('[PriceSheets]', e);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/vendor/:vendorId', (req, res) => {
  try {
    const vendor = getDatabase().prepare('SELECT id, name FROM vendors WHERE id = ? AND deleted_at IS NULL').get(String(req.params.vendorId)) as { id: string; name: string } | undefined;
    if (!vendor) { res.status(404).json({ error: 'That vendor was not found.' }); return; }
    res.json({ vendor, vendorItems: sheetLines(String(req.params.vendorId)).filter((l) => !l.blank).length, categories: sheetCategories(), sheets: listSheets(String(req.params.vendorId)) });
  } catch (e) { fail(res, e); }
});
router.post('/vendor/:vendorId', async (req, res) => { try { res.json(await makeSheet(String(req.params.vendorId), { categories: req.body?.categories }, nameOf(req))); } catch (e) { fail(res, e); } });
router.get('/ingredients/find', (req, res) => { try { res.json(findIngredients(req.query.q)); } catch (e) { fail(res, e); } });
router.get('/:id', async (req, res) => { try { res.json(await getSheet(String(req.params.id))); } catch (e) { fail(res, e); } });
router.post('/:id/read', async (req, res) => { try { res.json(await readSheetPhoto(String(req.params.id), req.body?.photo)); } catch (e) { fail(res, e); } });
router.post('/:id/save', (req, res) => { try { res.json(savePrices(String(req.params.id), req.body ?? {}, nameOf(req))); } catch (e) { fail(res, e); } });

export { router as priceSheetRoutes };
