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
const { packSizeFromPacking } = require('../main/services/vendor-catalog');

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
    assertEqualOrThrow(supply.sku, 'CG-018', 'ingredient gets the SKU');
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
    assertEqualOrThrow((db.prepare('SELECT sku FROM supplies WHERE id = ?').get(existing.data.supply.id) as any).sku, 'BV-104', 'linking fills an empty SKU');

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
    assertEqualOrThrow((db.prepare('SELECT unit_cost FROM supplies WHERE id = ?').get(added.data.item.supply_id) as any).unit_cost, 11, 'single bottle added as an ingredient costs its own price');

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
