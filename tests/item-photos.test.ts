/**
 * Photos for ingredients and vendor products: set, replace, remove, public GET,
 * matching many photos to vendor products by barcode or code, and sharing a vendor
 * product's photo with its linked ingredient.
 *
 * Run: node tests/run-electron-node-test.cjs tests/item-photos.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-item-photos-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const express = require('express');
const request = require('supertest');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { rateLimit: expressRateLimit } = require('express-rate-limit');
const { requireAuth, isPublicItemPhotoPath } = require('../main/server');
const { vendorRoutes } = require('../main/routes/vendors');
const { supplyRoutes } = require('../main/routes/supplies');
const { createSupply } = require('../main/services/supplies');
const { cleanPhoto } = require('../main/services/item-photos');

// 1×1 PNG and 1×1 JPEG-ish payloads (content is not decoded, only the data URI shape is checked).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHR8eHR0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

async function main(): Promise<void> {
  console.log('Item photos');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const app = createApp({ '/api/vendors': vendorRoutes, '/api/supplies': supplyRoutes });
  const { baseUrl, server } = await startServer(app);
  const publicApp = express();
  publicApp.use(express.json());
  publicApp.use(expressRateLimit({ windowMs: 60 * 1000, limit: 10000, standardHeaders: true, legacyHeaders: false }));
  publicApp.use(requireAuth);
  publicApp.use('/api/vendors', vendorRoutes);
  publicApp.use('/api/supplies', supplyRoutes);
  try {
    console.log('\n─── ingredient photo ───');
    const tissue = createSupply(db, { name: 'Hand towel', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    assertEqualOrThrow((await api(baseUrl, `/api/supplies/${tissue.id}/photo`, { method: 'PUT', headers: O, body: { data: 'data:text/html;base64,PGI+' } })).status, 400, 'non-image refused');
    let tooLarge = '';
    try { cleanPhoto(`data:image/png;base64,${'A'.repeat(400_001)}`); } catch (e: any) { tooLarge = e.message; }
    assertOrThrow(/too large/i.test(tooLarge), 'too large refused');
    assertEqualOrThrow((await api(baseUrl, '/api/supplies/sup_missing/photo', { method: 'PUT', headers: O, body: { data: PNG } })).status, 404, 'unknown ingredient: 404');
    const set = await api(baseUrl, `/api/supplies/${tissue.id}/photo`, { method: 'PUT', headers: O, body: { data: PNG } });
    assertOrThrow(set.status === 200 && Boolean(set.data.photo_v), 'photo saved with a version');
    const list = (await api(baseUrl, '/api/supplies', { headers: O })).data;
    const row = (list.supplies ?? list).find((s: any) => s.id === tissue.id);
    assertEqualOrThrow(row.photo_v, set.data.photo_v, 'ingredient list shows photo_v');
    assertOrThrow(!('data' in row) && !JSON.stringify(row).includes('base64'), 'list does not carry the image itself');
    const got = await request(publicApp).get(`/api/supplies/${tissue.id}/photo`);
    assertOrThrow(got.status === 200 && got.headers['content-type'] === 'image/png' && got.body.length > 20, 'public GET returns the PNG without a login');
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${tissue.id}`)).status, 401, 'the ingredient itself still needs a login');
    assertEqualOrThrow((await request(publicApp).put(`/api/supplies/${tissue.id}/photo`).send({ data: PNG })).status, 401, 'changing a photo needs a login');
    await api(baseUrl, `/api/supplies/${tissue.id}/photo`, { method: 'DELETE', headers: O });
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${tissue.id}/photo`)).status, 404, 'removed photo: 404');

    console.log('\n─── vendor product photos by file name ───');
    const dynith = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Dynith' } })).data.vendor;
    await api(baseUrl, `/api/vendors/${dynith.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [
      { Barcode: '8849300470609', 'Product name': 'Romduol Hand Towel', Price: 12.6 },
      { 'Product code': 'PU1', 'Product name': 'Romduol Pop Up', Price: 6 },
    ] } });
    const items = (await api(baseUrl, `/api/vendors/${dynith.id}/catalog`, { headers: O })).data.items;
    const towel = items.find((i: any) => i.barcode === '8849300470609');
    const popup = items.find((i: any) => i.code === 'PU1');
    await api(baseUrl, `/api/vendors/${dynith.id}/catalog/${towel.id}/link`, { method: 'POST', headers: O, body: { supply_id: tissue.id, holds: 10 } });
    const many = await api(baseUrl, `/api/vendors/${dynith.id}/catalog/photos`, { method: 'POST', headers: O, body: { files: [
      { name: '8849300470609.jpg', data: JPG }, { name: 'pu1.PNG', data: PNG }, { name: 'unknown.jpg', data: JPG },
    ] } });
    assertEqualOrThrow(many.data.matched, 2, 'barcode and code (any case) matched');
    assertEqualOrThrow(many.data.unmatched.join(','), 'unknown.jpg', 'unmatched file names listed');
    const after = (await api(baseUrl, `/api/vendors/${dynith.id}/catalog`, { headers: O })).data.items;
    assertOrThrow(after.every((i: any) => Boolean(i.photo_v)), 'catalogue list shows photo_v');
    assertEqualOrThrow((await request(publicApp).get(`/api/vendors/catalog-photo/${towel.id}`)).headers['content-type'], 'image/jpeg', 'vendor product photo is public');
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${tissue.id}/photo`)).status, 200, 'linked ingredient without a photo got the vendor photo');

    console.log('\n─── sharing on link ───');
    const pepper = createSupply(db, { name: 'Pop up tissue', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    await api(baseUrl, `/api/supplies/${pepper.id}/photo`, { method: 'PUT', headers: O, body: { data: JPG } });
    await api(baseUrl, `/api/vendors/${dynith.id}/catalog/${popup.id}/link`, { method: 'POST', headers: O, body: { supply_id: pepper.id, holds: 60 } });
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${pepper.id}/photo`)).headers['content-type'], 'image/jpeg', 'an ingredient that already has a photo keeps it');
    const fresh = createSupply(db, { name: 'Napkins', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    const other = (await api(baseUrl, '/api/vendors', { method: 'POST', headers: O, body: { name: 'Other paper' } })).data.vendor;
    await api(baseUrl, `/api/vendors/${other.id}/catalog/import`, { method: 'POST', headers: O, body: { rows: [{ 'Product code': 'NP', 'Product name': 'Napkins', Price: 3 }] } });
    const np = (await api(baseUrl, `/api/vendors/${other.id}/catalog`, { headers: O })).data.items[0];
    await api(baseUrl, `/api/vendors/${other.id}/catalog/${np.id}/photo`, { method: 'PUT', headers: O, body: { data: PNG } });
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${fresh.id}/photo`)).status, 404, 'not linked yet: no ingredient photo');
    await api(baseUrl, `/api/vendors/${other.id}/catalog/${np.id}/link`, { method: 'POST', headers: O, body: { supply_id: fresh.id, holds: 1 } });
    assertEqualOrThrow((await request(publicApp).get(`/api/supplies/${fresh.id}/photo`)).status, 200, 'linking copies the vendor photo to the ingredient');
    assertEqualOrThrow((await api(baseUrl, `/api/vendors/${other.id}/catalog/${towel.id}/photo`, { method: 'PUT', headers: O, body: { data: PNG } })).status, 404, 'cannot set a photo on another vendor\'s product');
    assertEqualOrThrow((await request(publicApp).get('/api/vendors/catalog-photo/../../x')).status, 401, 'odd paths are not public');

    assertOrThrow(isPublicItemPhotoPath('/api/supplies/sup_ab12/photo') && isPublicItemPhotoPath('/api/vendors/catalog-photo/vci_9f'), 'photo paths are public');
    assertOrThrow(!isPublicItemPhotoPath('/api/supplies/sup_ab12') && !isPublicItemPhotoPath('/api/supplies/a.b/photo') && !isPublicItemPhotoPath('/api/supplies//photo')
      && !isPublicItemPhotoPath('/api/vendors/catalog-photo/x/y') && !isPublicItemPhotoPath(`/api/supplies/${'a'.repeat(65)}/photo`), 'other paths are not public');

    console.log('\nitem-photos: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
