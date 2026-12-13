/**
 * BackStreet Riverside — Price sheets for market vendors.
 * Sheets by this vendor's items or by whole categories, always with 5 blank rows; reading a photo
 * (AI answer faked) never saves; only digits on real rows count; blank rows bring back what was
 * written; saving keeps prices for THIS vendor only (listing price + history, cost refreshed),
 * gives the vendor a listing for an ingredient it had none for, blank rows only with a chosen
 * ingredient, and never touches another vendor's price. Only people who manage vendors.
 * Run: node tests/run-electron-node-test.cjs tests/price-sheets.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-price-sheets-'));
Module._load = function (request: string) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8') },
    };
  }
  return originalLoad.apply(this, arguments as any);
};
process.env.JWT_SECRET = require('crypto').randomBytes(24).toString('hex');

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { priceSheetRoutes } = require('../main/routes/price-sheets');
const ps = require('../main/services/price-sheets');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

async function main() {
  initDatabase();
  const db = getDatabase();
  upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', usd_khr_exchange_rate: '4000' });
  const t = "datetime('now')";
  db.prepare(`INSERT INTO vendors (id, name, is_active, created_at, updated_at) VALUES ('v-market', 'Psar Leu veg lady', 1, ${t}, ${t}), ('v-other', 'Other vendor', 1, ${t}, ${t})`).run();
  const supply = (id: string, name: string, km: string, unit: string, cat: string, vendor: string | null = null) =>
    db.prepare(`INSERT INTO supplies (id, name, name_km, base_unit, category, vendor_id, is_active, stock_quantity, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ${t}, ${t})`).run(id, name, km, unit, cat, vendor);
  supply('s-garlic', 'Garlic', 'ខ្ទឹមស', 'g', 'Vegetables', 'v-market');
  supply('s-onion', 'Onion', 'ខ្ទឹមបារាំង', 'g', 'Vegetables');
  supply('s-pork', 'Pork', 'សាច់ជ្រូក', 'kg', 'Meat');
  supply('s-mint', 'Mint', 'ជីអង្កាម', 'g', 'Herbs & fresh leaves');
  // The market already has a garlic listing at $3/kg; the other vendor sells onion at $1.50/kg.
  db.prepare(`INSERT INTO vendor_catalog_items (id, vendor_id, name, packing, box_price, supply_id, holds_quantity, is_main, is_active, created_at, updated_at) VALUES ('c-garlic', 'v-market', 'Garlic', '1 kg', 3, 's-garlic', 1000, 1, 1, ${t}, ${t})`).run();
  db.prepare(`INSERT INTO vendor_catalog_items (id, vendor_id, name, packing, box_price, supply_id, holds_quantity, is_main, is_active, created_at, updated_at) VALUES ('c-onion-other', 'v-other', 'Onion', '1 kg', 1.5, 's-onion', 1000, 1, 1, ${t}, ${t})`).run();

  console.log('What is on a sheet');
  const own = ps.sheetLines('v-market');
  assert(own.filter((l: any) => !l.blank).map((l: any) => l.name).join(',') === 'Garlic', "this vendor's items: its garlic listing");
  assert(own.filter((l: any) => l.blank).length === 5 && own[own.length - 1].row === own.length, 'always 5 blank rows at the end, numbered');
  assert(own[0].lastRiel === 12000, 'last price in riel: $3 × 4000 = 12,000៛');
  const cats = ps.sheetCategories();
  assert(cats.some((c: any) => c.name === 'Vegetables' && c.count === 2), 'categories with counts');
  const { sheet, qrSvg } = await ps.makeSheet('v-market', { categories: ['Vegetables', 'Meat'] }, 'ly');
  const real = sheet.lines.filter((l: any) => !l.blank);
  assert(real.map((l: any) => l.name).join(',') === 'Pork,Garlic,Onion', `categories: every meat and vegetable, whoever usually sells it (got ${real.map((l: any) => l.name)})`);
  assert(real.find((l: any) => l.name === 'Onion').lastRiel === null, "no last price shown from another vendor (the onion price is the other vendor's)");
  assert(real.find((l: any) => l.name === 'Garlic').catalogItemId === 'c-garlic', "garlic uses this vendor's listing");
  assert(/^[A-Z2-9]{6}$/.test(sheet.id) && qrSvg.startsWith('<svg'), 'a sheet number and its QR');
  let none: any = null; try { await ps.makeSheet('v-other', { categories: ['Nope'] }, 'ly'); } catch (e) { none = e; }
  assert(none?.statusCode === 400, 'only unknown categories: refused (nothing to print)');

  console.log('Reading the photo (AI answer faked): nothing is saved');
  process.env.GOOGLE_AI_API_KEY = 'test-key';
  const row = (name: string) => sheet.lines.find((l: any) => l.name === name).row;
  const blank1 = sheet.lines.find((l: any) => l.blank).row;
  const fakeAnswer = { sheet: sheet.id, rows: [
    { row: row('Garlic'), digits: '016000' }, { row: row('Onion'), digits: '6 000' }, { row: row('Pork'), digits: '' },
    { row: blank1, digits: '8000', written: 'ជីអង្កាម mint' }, { row: 999, digits: '5000' }, { row: row('Onion') + 0, digits: '1234567' },
  ] };
  const fakeFetch = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(fakeAnswer) }] } }] }) });
  const photo = 'data:image/jpeg;base64,' + Buffer.from('fake').toString('base64');
  const read = await ps.readSheetPhoto(sheet.id, photo, db, fakeFetch as any);
  const g = read.lines.find((l: any) => l.name === 'Garlic');
  assert(g.readRiel === 16000 && g.changePct === 33.3 && g.check, 'garlic 12,000 → 16,000៛: +33%, marked check');
  assert(read.lines.find((l: any) => l.name === 'Onion').readRiel === null, 'a row read twice with different numbers (6000 and 1234567) is left for a person to type');
  assert(read.lines.find((l: any) => l.name === 'Pork').readRiel === null, 'empty boxes: no price');
  const b = read.lines.find((l: any) => l.blank);
  assert(b?.written === 'ជីអង្កាម mint' && b.readRiel === 8000 && b.check, 'a blank row brings back what was written, marked new');
  assert(read.lines.filter((l: any) => l.blank).length === 1, 'empty blank rows are left out');
  assert(read.sheetSeen === sheet.id, 'the sheet number seen on the photo');
  assert((db.prepare("SELECT box_price FROM vendor_catalog_items WHERE id = 'c-garlic'").get() as any).box_price === 3, 'reading saved nothing');
  let bad: any = null; try { await ps.readSheetPhoto(sheet.id, 'not a photo', db, fakeFetch as any); } catch (e) { bad = e; }
  assert(bad?.statusCode === 400, 'a wrong photo is refused');

  console.log('Saving: this vendor only');
  const r = ps.savePrices(sheet.id, { prices: [
    { row: row('Garlic'), riel: 16000 }, { row: row('Onion'), riel: 6000 }, { row: blank1, riel: 8000 }, { row: blank1 + 1, riel: 5000, supplyId: 's-mint' }, { row: row('Pork'), riel: 0 },
  ] }, 'ly');
  const garlic = db.prepare("SELECT box_price FROM vendor_catalog_items WHERE id = 'c-garlic'").get() as any;
  assert(garlic.box_price === 4, 'garlic listing: 16,000៛ ÷ 4000 = $4');
  const hist = db.prepare("SELECT * FROM vendor_price_history WHERE catalog_item_id = 'c-garlic'").get() as any;
  assert(hist?.old_price === 3 && hist.new_price === 4 && hist.source === 'price_sheet', 'price history kept: $3 → $4, from a price sheet');
  const onionMarket = db.prepare("SELECT * FROM vendor_catalog_items WHERE vendor_id = 'v-market' AND supply_id = 's-onion'").get() as any;
  assert(onionMarket?.box_price === 1.5 && onionMarket.packing === '1 kg' && onionMarket.holds_quantity === 1000, 'onion: the market gets its own listing, $1.50 per kg');
  assert((db.prepare("SELECT box_price FROM vendor_catalog_items WHERE id = 'c-onion-other'").get() as any).box_price === 1.5, "the other vendor's onion price is not touched");
  const sv = db.prepare("SELECT unit_cost FROM supply_vendors WHERE supply_id = 's-garlic' AND vendor_id = 'v-market'").get() as any;
  assert(Math.abs(sv?.unit_cost - 0.004) < 1e-9, "the market's garlic cost per gram is refreshed ($0.004)");
  const mint = db.prepare("SELECT * FROM vendor_catalog_items WHERE vendor_id = 'v-market' AND supply_id = 's-mint'").get() as any;
  assert(mint?.box_price === 1.25, 'blank row with the ingredient chosen (mint): saved, 5,000៛ = $1.25');
  assert(r.saved === 3 && r.skipped === 2, `3 saved; the blank row with no ingredient chosen and the empty price skipped (got ${r.saved}/${r.skipped})`);
  assert((db.prepare('SELECT COUNT(*) AS n FROM supplies').get() as any).n === 4, 'no ingredient was created');
  const again = ps.savePrices(sheet.id, { prices: [{ row: row('Garlic'), riel: 16000 }] }, 'ly');
  assert(again.saved === 0 && again.skipped === 1, 'the same price again changes nothing');

  console.log('Who');
  const app = express(); app.use(express.json({ limit: '10mb' }));
  app.use((req: any, res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); next(); } catch { res.status(401).end(); } });
  app.use('/api/price-sheets', priceSheetRoutes);
  const add = (id: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ${t}, ${t})`).run(id, id, `${id}@ps.test`, role);
  add('u-owner', 'owner'); add('u-server', 'server');
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role, tenantId: 1 }, getJWTSecret(), { expiresIn: '1h' })}`;
  const info = await request(app).get('/api/price-sheets/vendor/v-market').set('Authorization', tok('u-owner', 'owner'));
  assert(info.status === 200 && info.body.vendor.name === 'Psar Leu veg lady' && info.body.sheets.length === 1, 'the owner sees the vendor, categories and printed sheets');
  assert((await request(app).get('/api/price-sheets/vendor/v-market').set('Authorization', tok('u-server', 'server'))).status === 403, 'a server cannot');
  const found = await request(app).get('/api/price-sheets/ingredients/find?q=ជីអង').set('Authorization', tok('u-owner', 'owner'));
  assert(found.body.length === 1 && found.body[0].name === 'Mint', 'find an ingredient by its Khmer name');
  assert((await request(app).get('/api/price-sheets/ingredients/find?q=%25').set('Authorization', tok('u-owner', 'owner'))).body.length === 0, 'a % sign is just a character');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
