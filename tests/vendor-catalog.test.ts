/**
 * Vendor catalogue: import a supplier's product list (CSV rows or .xlsx),
 * match by code/barcode without deleting, link items to ingredients, and the
 * ingredient SKU/barcode/sell-price fields.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/vendor-catalog.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-vendor-catalog-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { vendorRoutes } = require('../main/routes/vendors');
const { supplyRoutes } = require('../main/routes/supplies');
const { packSizeFromPacking, parseSize, holdsFor, guessBaseUnit, aiSuggestLink, matchVendor } = require('../main/services/vendor-catalog');

async function main() {
  const db = initTestDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/supplies': supplyRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    assertEqualOrThrow(packSizeFromPacking('10 x 20'), 10, 'packing "10 x 20" means 10 per box');
    assertEqualOrThrow(packSizeFromPacking('24x330ml'), 24, 'packing "24x330ml" means 24 per box');
    assertEqualOrThrow(packSizeFromPacking('loose'), null, 'packing without a number has no pack size');
    assertEqualOrThrow(packSizeFromPacking('75cl'), null, 'a 75cl bottle is one item, not 75 per box');
    assertEqualOrThrow(packSizeFromPacking('5kg'), null, 'a 5kg tin is one item');
    assertEqualOrThrow(packSizeFromPacking('12'), 12, 'a plain number is items per box');

    const vendor = await api(baseUrl, '/api/vendors', { method: 'POST', body: { name: 'Chhay' }, headers: authHeader });
    assertEqualOrThrow(vendor.status, 201, 'vendor created');
    const vendorId = vendor.data.vendor.id;

    const chhayRows = [
      { code: 'CG-018', description: 'Mevius Blue', category: 'Cigarettes', packing: '10 x 20', retail_price_usd: '7.00', offer_price_usd: '50.00', retailer_price_usd: '52.00', barcode: '4902201189054' },
      { code: 'BV-104', description: 'Angkor Beer can', category: 'Beer', packing: '24 x 330ml', retail_price_usd: '1.00', retailer_price_usd: '13.50', barcode: '8846000000104' },
      { code: '', description: '', category: 'Bad row' },
    ];
    const preview = await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { rows: chhayRows, dry_run: true }, headers: authHeader });
    assertEqualOrThrow(preview.status, 200, 'preview runs');
    assertEqualOrThrow(preview.data.result.added, 2, 'preview counts two new items');
    assertEqualOrThrow(preview.data.result.skipped.length, 1, 'preview skips the row with no name');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) AS n FROM vendor_catalog_items').get() as any).n, 0, 'preview saves nothing');

    const imported = await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { rows: chhayRows }, headers: authHeader });
    assertEqualOrThrow(imported.data.result.added, 2, 'import adds two items');
    const list = await api(baseUrl, `/api/vendors/${vendorId}/catalog`, { headers: authHeader });
    const mevius = list.data.items.find((item: any) => item.code === 'CG-018');
    assertEqualOrThrow(mevius.box_price, 52, 'box price uses the retailer price');
    assertEqualOrThrow(mevius.pack_size, 10, 'pack size comes from packing');
    assertEqualOrThrow(mevius.unit_price, 5.2, 'price per pack is box price / packs');
    assertEqualOrThrow(mevius.retail_price, 7, 'retail price kept');

    const created = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${mevius.id}/link`, { method: 'POST', body: { create: true }, headers: authHeader });
    assertEqualOrThrow(created.status, 200, `add as new ingredient works (${JSON.stringify(created.data).slice(0, 120)})`);
    const supplyId = created.data.item.supply_id;
    const supply = db.prepare('SELECT * FROM supplies WHERE id = ?').get(supplyId) as any;
    assertEqualOrThrow(supply.name, 'Mevius Blue', 'new ingredient named from the catalogue');
    assertEqualOrThrow(supply.sku, null, 'a new ingredient keeps its own SKU empty (vendor code is not copied)');
    assertEqualOrThrow((db.prepare('SELECT vendor_sku FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(supplyId, vendorId) as any).vendor_sku, 'CG-018', 'the vendor code is kept on the vendor link');
    assertEqualOrThrow(supply.barcode, '4902201189054', 'ingredient gets the barcode');
    assertEqualOrThrow(supply.unit_cost, 5.2, 'ingredient cost per pack set');
    assertEqualOrThrow(supply.pack_size, 10, 'ingredient pack size set');
    assertEqualOrThrow(supply.sell_price, 7, 'ingredient sell price set');
    const supplyVendor = db.prepare('SELECT * FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(supplyId, vendorId) as any;
    assertEqualOrThrow(supplyVendor.unit_cost, 5.2, 'vendor price per pack saved');

    const priceRise = [{ code: 'CG-018', description: 'Mevius Blue', packing: '10 x 20', retailer_price_usd: '55.00' }];
    const reimport = await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { rows: priceRise }, headers: authHeader });
    assertEqualOrThrow(reimport.data.result.updated, 1, 're-import updates the matched item');
    assertEqualOrThrow(reimport.data.result.added, 0, 're-import adds nothing new');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) AS n FROM vendor_catalog_items').get() as any).n, 2, 're-import never deletes the other item');
    assertEqualOrThrow((db.prepare('SELECT unit_cost FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(supplyId, vendorId) as any).unit_cost, 5.5, 'linked vendor price follows the new box price');
    assertEqualOrThrow((db.prepare('SELECT unit_cost FROM supplies WHERE id = ?').get(supplyId) as any).unit_cost, 5.2, 'ingredient average cost is not overwritten by a price list');
    const meviusAfter = (db.prepare("SELECT * FROM vendor_catalog_items WHERE code = 'CG-018'").get() as any);
    assertEqualOrThrow(meviusAfter.barcode, '4902201189054', 'blank cells keep the old barcode');

    const beer = list.data.items.find((item: any) => item.code === 'BV-104');
    const existing = await api(baseUrl, '/api/supplies', { method: 'POST', body: { name: 'Angkor Can', base_unit: 'each' }, headers: authHeader });
    const link = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${beer.id}/link`, { method: 'POST', body: { supply_id: existing.data.supply.id }, headers: authHeader });
    assertEqualOrThrow(link.data.item.supply_name, 'Angkor Can', 'catalogue item links to an existing ingredient');
    assertEqualOrThrow((db.prepare('SELECT sku FROM supplies WHERE id = ?').get(existing.data.supply.id) as any).sku, null, 'linking does not touch our SKU');
    assertEqualOrThrow((db.prepare('SELECT vendor_sku FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(existing.data.supply.id, vendorId) as any).vendor_sku, 'BV-104', 'linking keeps the vendor code on the vendor link');

    const edit = await api(baseUrl, `/api/supplies/${existing.data.supply.id}`, { method: 'PUT', body: { sku: 'ANG-1', barcode: '123', sell_price: 1.25 }, headers: authHeader });
    assertEqualOrThrow(edit.status, 200, 'ingredient SKU/barcode/sell price can be edited');
    assertEqualOrThrow(edit.data.supply.sku, 'ANG-1', 'SKU saved');
    assertEqualOrThrow(edit.data.supply.sell_price, 1.25, 'sell price saved');

    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Products');
    sheet.addRow(['Code', 'Description', 'Packing', 'Retailer Price USD', 'Barcode']);
    sheet.addRow(['SD-033', 'Coca Cola can', '24 x 330ml', 11.8, '8850000000033']);
    const base64 = Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64');
    const xlsx = await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { file_base64: base64 }, headers: authHeader });
    assertEqualOrThrow(xlsx.status, 200, `Excel import works (${JSON.stringify(xlsx.data).slice(0, 120)})`);
    assertEqualOrThrow(xlsx.data.result.added, 1, 'Excel row added');
    const coke = db.prepare("SELECT * FROM vendor_catalog_items WHERE code = 'SD-033'").get() as any;
    assertOrThrow(coke && coke.box_price === 11.8 && coke.pack_size === 24, 'Excel row has box price and pack size');

    const single = await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { rows: [{ code: 'TV20', description: 'Terreta Vermouth', packing: '75cl', 'Box price': '11.00', retail_price_usd: '11.50' }] }, headers: authHeader });
    assertEqualOrThrow(single.data.result.added, 1, 'single bottle added');
    const vermouth = (await api(baseUrl, `/api/vendors/${vendorId}/catalog?search=TV20`, { headers: authHeader })).data.items[0];
    assertEqualOrThrow(vermouth.pack_size, null, 'single bottle has no box size');
    assertEqualOrThrow(vermouth.unit_price, 11, 'price per item of a single bottle is its own price');
    assertEqualOrThrow(vermouth.box_price, 11, 'a "Box price" column wins over other price columns');
    const added = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${vermouth.id}/link`, { method: 'POST', body: { create: true }, headers: authHeader });
    const vermouthSupply = db.prepare('SELECT base_unit, unit_cost, pack_size FROM supplies WHERE id = ?').get(added.data.item.supply_id) as any;
    assertEqualOrThrow(vermouthSupply.base_unit, 'ml', 'a 75cl bottle is added as an ml ingredient (for pours)');
    assertEqualOrThrow(vermouthSupply.pack_size, 750, 'one bottle holds 750 ml');
    assertOrThrow(Math.abs(vermouthSupply.unit_cost - 11 / 750) < 1e-6, 'cost per ml is the bottle price / 750');

    assertEqualOrThrow(JSON.stringify(parseSize('5L')), JSON.stringify({ amount: 5000, kind: 'volume' }), '5L is 5000 ml');
    assertEqualOrThrow(parseSize('75cl')?.amount, 750, '75cl is 750 ml');
    assertEqualOrThrow(parseSize('24 x 330ml')?.amount, 7920, '24 x 330ml is 7920 ml');
    assertEqualOrThrow(JSON.stringify(parseSize(null, 'Whole Black Olives 5kg (4100g / 2500g)')), JSON.stringify({ amount: 5000, kind: 'weight' }), 'size read from the name when packing is blank');
    assertEqualOrThrow(holdsFor({ pack_size: null, packing: '5L', name: 'Olive oil' }, 'ml'), 5000, '5L listing holds 5000 ml');
    assertEqualOrThrow(holdsFor({ pack_size: null, packing: '5L', name: 'Olive oil' }, 'l'), 5, '5L listing holds 5 l');
    assertEqualOrThrow(holdsFor({ pack_size: null, packing: '5L', name: 'Olive oil' }, 'g'), null, 'volume listing cannot fill a weight ingredient');
    assertEqualOrThrow(holdsFor({ pack_size: 24, packing: '24 x 330ml', name: 'Coke' }, 'each'), 24, 'case of 24 holds 24 each');
    assertEqualOrThrow(guessBaseUnit({ pack_size: null, packing: '75cl', name: 'Red wine' }), 'ml', 'wine bottle becomes an ml ingredient');

    const oilRows = [
      { code: 'EV01', description: 'Extra Virgin Olive Oil 1L PET', packing: '1L', 'Box price': '13.50' },
      { code: 'EV05', description: 'Extra Virgin Olive Oil 5L PET', packing: '5L', 'Box price': '46.00' },
      { code: 'CP13', description: 'Capers Jar 1950g', packing: '1950g', 'Box price': '17.00' },
    ];
    await api(baseUrl, `/api/vendors/${vendorId}/catalog/import`, { method: 'POST', body: { rows: oilRows }, headers: authHeader });
    const oil = await api(baseUrl, '/api/supplies', { method: 'POST', body: { name: 'Olive oil', base_unit: 'ml', sku: 'EV01' }, headers: authHeader });
    const oilId = oil.data.supply.id;
    const suggestions = (await api(baseUrl, `/api/vendors/${vendorId}/catalog/suggestions`, { headers: authHeader })).data.suggestions;
    const s1 = suggestions.find((x: any) => x.item_code === 'EV01');
    const s5 = suggestions.find((x: any) => x.item_code === 'EV05');
    const sCap = suggestions.find((x: any) => x.item_code === 'CP13');
    assertEqualOrThrow(s1.kind, 'check', 'same code as our own SKU is only a hint to check (codes are separate)');
    assertEqualOrThrow(s1.supply_id, oilId, 'the hint points at the ingredient with that SKU');
    assertEqualOrThrow(s5.kind, 'check', 'similar name is a check match');
    assertEqualOrThrow(s5.supply_id, oilId, 'the 5L is suggested for Olive oil');
    assertEqualOrThrow(sCap.kind, 'new', 'no similar ingredient means add new');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) AS n FROM vendor_catalog_items WHERE supply_id = ?').get(oilId) as any).n, 0, 'suggestions link nothing by themselves');

    const many = await api(baseUrl, `/api/vendors/${vendorId}/catalog/link-many`, { method: 'POST', body: { links: [
      { item_id: s1.item_id, supply_id: oilId }, { item_id: s5.item_id, supply_id: oilId }, { item_id: sCap.item_id, create: true },
    ] }, headers: authHeader });
    assertEqualOrThrow(many.data.result.linked, 3, 'three suggestions accepted at once');
    const listings = (await api(baseUrl, `/api/supplies/${oilId}/listings`, { headers: authHeader })).data.listings;
    assertEqualOrThrow(listings.length, 2, 'Olive oil has two listings from the same vendor');
    const l1 = listings.find((x: any) => x.code === 'EV01');
    const l5 = listings.find((x: any) => x.code === 'EV05');
    assertEqualOrThrow(l1.holds_quantity, 1000, '1L holds 1000 ml');
    assertEqualOrThrow(l5.holds_quantity, 5000, '5L holds 5000 ml');
    assertEqualOrThrow(l5.cost_per_unit, 0.0092, '5L costs $0.0092 per ml');
    assertEqualOrThrow(l5.is_cheapest, 1, '5L marked cheapest');
    assertEqualOrThrow(l1.is_main, 1, 'first linked listing is main');
    assertEqualOrThrow((db.prepare('SELECT unit_cost FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(oilId, vendorId) as any).unit_cost, 0.0092, 'vendor row keeps the cheapest listing, not the last linked');
    const capers = db.prepare("SELECT s.base_unit, s.unit_cost FROM supplies s JOIN vendor_catalog_items c ON c.supply_id = s.id WHERE c.code = 'CP13'").get() as any;
    assertEqualOrThrow(capers.base_unit, 'g', 'capers jar added as a gram ingredient');
    assertOrThrow(Math.abs(capers.unit_cost - 17 / 1950) < 1e-6, 'capers cost per gram from the jar price');

    const main5 = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${l5.id}`, { method: 'PUT', body: { is_main: true }, headers: authHeader });
    assertEqualOrThrow(main5.data.item.is_main, 1, '5L made main');
    assertEqualOrThrow((db.prepare('SELECT is_main FROM vendor_catalog_items WHERE id = ?').get(l1.id) as any).is_main, 0, 'only one main listing');

    const received = await api(baseUrl, '/api/supplies/deliveries', { method: 'POST', body: { vendor_id: vendorId, lines: [{ supply_id: oilId, listing_id: l5.id, packs: 2 }] }, headers: authHeader });
    assertEqualOrThrow(received.status, 201, `receive by listing works (${JSON.stringify(received.data).slice(0, 120)})`);
    const oilAfter = db.prepare('SELECT stock_quantity, unit_cost FROM supplies WHERE id = ?').get(oilId) as any;
    assertEqualOrThrow(oilAfter.stock_quantity, 10000, '2 × 5L adds 10,000 ml');
    assertEqualOrThrow(oilAfter.unit_cost, 0.0092, 'cost per ml comes from the listing price');
    const holdsEdit = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${l1.id}`, { method: 'PUT', body: { holds: 0 }, headers: authHeader });
    assertEqualOrThrow(holdsEdit.status, 400, 'holds must be above zero');

    const noKey = await api(baseUrl, `/api/vendors/${vendorId}/catalog/${l1.id}/ai-suggest`, { method: 'POST', body: {}, headers: authHeader });
    assertEqualOrThrow(noKey.status, 503, 'Ask AI says it is not set up when there is no key');
    process.env.GOOGLE_AI_API_KEY = 'test-key';
    let sentPrompt = '';
    const oliveIndex = (db.prepare('SELECT name FROM supplies WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE LIMIT 400').all() as any[]).findIndex((r) => r.name === 'Olive oil') + 1;
    const fakeFetch = async (_url: string, init: any) => {
      sentPrompt = JSON.parse(init.body).contents[0].parts[0].text;
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ item: oliveIndex, sure: true }) }] } }] }) };
    };
    const ai = await aiSuggestLink(db, vendorId, l5.id, fakeFetch);
    assertEqualOrThrow(ai.supply_id, oilId, 'AI answer maps back to the ingredient');
    assertOrThrow(sentPrompt.includes('Extra Virgin Olive Oil 5L PET') && sentPrompt.includes('Olive oil'), 'AI is given the item and the ingredient list');
    delete process.env.GOOGLE_AI_API_KEY;

    const fileRows = [
      { vendor: 'Kampot Drinks Co', vendor_phone: '012 999 888', vendor_telegram: '@kampotdrinks', code: 'KD1', description: 'Soda water 24 x 325ml', packing: '24 x 325ml', retail_price_usd: '0.50', offer_price_usd: '7.20', retailer_price_usd: '7.00' },
      { code: 'KD2', description: 'Tonic water 24 x 325ml', packing: '24 x 325ml', retail_price_usd: '0.60', offer_price_usd: '8.40', retailer_price_usd: '8.00' },
    ];
    const firstLook = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', body: { rows: fileRows, dry_run: true }, headers: authHeader });
    assertEqualOrThrow(firstLook.status, 200, 'import-first preview works without choosing a vendor');
    assertEqualOrThrow(firstLook.data.detected_vendor.name, 'Kampot Drinks Co', 'vendor name read from the file');
    assertEqualOrThrow(firstLook.data.detected_vendor.telegram, '@kampotdrinks', 'vendor Telegram read from the file');
    assertEqualOrThrow(firstLook.data.matched_vendor_id, null, 'new vendor has no match yet');
    assertEqualOrThrow(firstLook.data.result.added, 2, 'preview counts the products');
    assertOrThrow(firstLook.data.price_columns.includes('offer_price_usd') && firstLook.data.price_columns.includes('retailer_price_usd'), 'price columns offered for choosing');
    const saved = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', body: { rows: fileRows, price_column: 'offer_price_usd', new_vendor: { ...firstLook.data.detected_vendor, phone_2: '097 111 222' } }, headers: authHeader });
    assertEqualOrThrow(saved.status, 200, `vendor and catalogue saved together (${JSON.stringify(saved.data).slice(0, 120)})`);
    const kd = db.prepare('SELECT * FROM vendors WHERE id = ?').get(saved.data.vendor_id) as any;
    assertOrThrow(kd.name === 'Kampot Drinks Co' && kd.telegram === '@kampotdrinks' && kd.phone_2 === '097 111 222', 'new vendor has phone, phone 2 and Telegram');
    assertEqualOrThrow((db.prepare("SELECT box_price FROM vendor_catalog_items WHERE code = 'KD1'").get() as any).box_price, 7.2, 'chosen price column (offer) used as the box price');
    const again = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', body: { rows: fileRows, dry_run: true }, headers: authHeader });
    assertEqualOrThrow(again.data.matched_vendor_id, saved.data.vendor_id, 'next import of the same file finds the vendor');
    assertEqualOrThrow(again.data.result.unchanged + again.data.result.updated, 2, 'next import matches existing items');
    const clash = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', body: { rows: fileRows, new_vendor: { name: 'kampot drinks co' } }, headers: authHeader });
    assertEqualOrThrow(clash.status, 409, 'creating a duplicate vendor name is refused');
    assertEqualOrThrow((db.prepare("SELECT COUNT(*) AS n FROM vendors WHERE name = 'Kampot Drinks Co' COLLATE NOCASE").get() as any).n, 1, 'refused import created nothing');

    assertEqualOrThrow(kd.country_code, '+855', 'new vendor defaults to +855');
    const tg = await api(baseUrl, `/api/vendors/${kd.id}`, { method: 'PUT', body: { telegram: 'https://t.me/Kampot_Drinks', country_code: '66' }, headers: authHeader });
    assertEqualOrThrow(tg.data.vendor.telegram, '@Kampot_Drinks', 't.me link saved as @username');
    assertEqualOrThrow(tg.data.vendor.country_code, '+66', 'country code saved with +');
    const badTg = await api(baseUrl, `/api/vendors/${kd.id}`, { method: 'PUT', body: { telegram: 'not a name!' }, headers: authHeader });
    assertEqualOrThrow(badTg.status, 400, 'bad Telegram username refused');

    // Phone numbers match whether written "097 111 222", "+855 97 111 222" or "85597111222".
    assertEqualOrThrow(matchVendor(db, { name: 'Someone else', phone: '+855 97 111 222', phone_2: null, telegram: null, country_code: null, contact_name: null, email: null, address: null }), kd.id, '+855 number finds the vendor saved as 097…');
    assertEqualOrThrow(matchVendor(db, { name: 'Someone else', phone: '85597111222', phone_2: null, telegram: null, country_code: null, contact_name: null, email: null, address: null }), kd.id, '855… without + also matches');
    const telegramNumberRows = [{ Vendor: 'Mekong Ice', 'Telegram number': '+855 88 123 4567', 'Product name': 'Ice bag', Price: '1' }];
    const tgNumber = await api(baseUrl, '/api/vendors/catalog/import', { method: 'POST', body: { rows: telegramNumberRows, dry_run: true }, headers: authHeader });
    assertEqualOrThrow(tgNumber.data.detected_vendor.phone_2, '+855 88 123 4567', 'a "Telegram number" column is read into phone 2');

    const missing = await api(baseUrl, '/api/vendors/ven_missing/catalog', { headers: authHeader });
    assertEqualOrThrow(missing.status, 404, 'unknown vendor is a 404');

    console.log('vendor-catalog: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
