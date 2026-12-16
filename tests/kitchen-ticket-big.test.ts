import assert from 'node:assert/strict';

// Kitchen ticket in big print (BackStreet Riverside): table number huge, items and add-ons bold,
// typed notes white on black in capitals so "no tomato" is never missed.
function loadKot(): typeof import('../frontend/src/lib/printer/kot-web-print') {
  const path = require('node:path') as typeof import('node:path');
  const moduleApi = require('node:module') as { _resolveFilename: (...args: any[]) => string };
  const original = moduleApi._resolveFilename;
  moduleApi._resolveFilename = function (request: string, parent: any, isMain: boolean, options?: any) {
    let r = request;
    if (request === '@countries') r = path.resolve(__dirname, '../main/countries.ts');
    else if (request.startsWith('@/')) r = path.resolve(__dirname, '../frontend/src', request.slice(2));
    else if (request.startsWith('@print/')) r = path.resolve(__dirname, '../shared/print', request.slice('@print/'.length));
    return original.call(this, r, parent, isMain, options);
  };
  try { return require('../frontend/src/lib/printer/kot-web-print'); } finally { moduleApi._resolveFilename = original; }
}

let checks = 0;
const ok = (cond: boolean, msg: string) => { assert.ok(cond, msg); checks += 1; };

async function run(): Promise<void> {
  const loader = require('../frontend/src/lib/i18n/loader');
  await loader.loadLocaleMessages('en');
  const kot = loadKot();
  const order: any = {
    id: 1, order_number: 'ORD-20261215-0031', type: 'dine_in', created_at: '2026-12-15T11:42:00Z',
    table: { name: '7' },
    items: [
      { quantity: 1, product_name: 'Chicken Burger', status: 'pending', addons: [{ name: 'Extra cheese' }], special_instructions: 'no tomato' },
      { quantity: 2, product_name: 'Grilled Beef Skewers', status: 'pending', addons: [], special_instructions: '' },
      { quantity: 2, product_name: 'Angkor Draft', status: 'pending', addons: [], special_instructions: null },
    ],
  };
  const html = kot.generateKotHtml(order, { paperWidth: 80, language: 'en', stationName: 'Kitchen', timezone: 'Asia/Phnom_Penh' });
  if (process.env.KOT_HTML_OUT) require('node:fs').writeFileSync(process.env.KOT_HTML_OUT, `<html><body style="margin:0;background:#ddd;padding:20px"><div style="background:#fff;width:80mm">${html}</div></body></html>`);

  ok(/font-size:44px[^>]*>TABLE 7</.test(html), 'table number is huge');
  ok(/font-size:24px;[^>]*>1 × Chicken Burger</.test(html), 'items are big and bold');
  ok(/font-weight:bold;font-size:21px;[^>]*>\+ Extra cheese</.test(html), 'add-ons are big and bold');
  ok(/background:#000;color:#fff;[^>]*text-transform:uppercase;[^>]*>!! no tomato</.test(html), 'notes are white on black in capitals');
  ok(!/>!! (null)?</.test(html) && (html.match(/!! /g) ?? []).length === 1, 'only items with a note get the black box');
  ok(/>Order #0031</.test(html), 'short order number');
  ok(!html.includes('ORD-20261215-0031<'), 'long order number not printed as text');
  ok(/06:42 PM|18:42/.test(html), 'time in Cambodia');
  ok(/>5 · /.test(html), 'item count at the end (1 + 2 + 2)');
  ok(/font-family:Arial/.test(html), 'plain bold font, not typewriter');

  const small = kot.generateKotHtml(order, { paperWidth: 58, language: 'en', timezone: 'UTC' });
  ok(/font-size:33px[^>]*>TABLE 7</.test(small), '58 mm paper scales down (44 → 33)');

  const togo = kot.generateKotHtml({ ...order, type: 'takeaway', table: null, tab_name: 'Sok' }, { paperWidth: 80, language: 'en', timezone: 'UTC' });
  ok(/>TO GO: Sok</.test(togo) && !/>TABLE /.test(togo), 'to go shows the name big instead of a table');

  console.log(`\n${checks} checks | ${checks} passed | 0 failed`);
}

run().catch((err) => { console.error(err); process.exit(1); });
