/**
 * BackStreet purchase list: one list a day, a view for each job.
 * Kitchen/bar staff (server role, Purchasing turned on for them only) change amounts and add by voice;
 * unknown words wait for a manager (no ingredient is created or linked on its own); the manager moves
 * vendors and sends; Send makes one draft order per vendor plus a Market list, and sent lines lock.
 * Run: node tests/run-electron-node-test.cjs tests/purchase-list.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchase-list-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');
const { searchPurchasableItems } = require('../main/services/purchasing');
const { defaultPermissionIdsForRole } = require('../shared/permissions');

function seedRoleUser(db: any, id: string, role: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

const count = (db: any, sql: string, ...args: unknown[]) => Number(db.prepare(sql).get(...args).n);

async function main(): Promise<void> {
  console.log('Purchase list');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  const M = seedRoleUser(db, 'mgr-1', 'manager');
  const K = seedRoleUser(db, 'srv-kitchen', 'server');
  const B = seedRoleUser(db, 'srv-bar', 'server');
  const S = seedRoleUser(db, 'srv-other', 'server');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('srv-kitchen', 'purchasing.order', 'allow', ?), ('srv-bar', 'purchasing.order', 'allow', ?)`).run(ownerId, ownerId);

  const beef = createSupply(db, { name: 'Cambodian beef', nameKm: 'សាច់គោ', baseUnit: 'kg', stockQuantity: 1, actorUserId: ownerId });
  const eggs = createSupply(db, { name: 'Eggs', nameKm: 'ស៊ុត', baseUnit: 'each', stockQuantity: 10, actorUserId: ownerId });
  const beer = createSupply(db, { name: 'Angkor can', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });

  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('c-food', 'FOOD', 1), ('c-drinks', 'DRINKS', 2)`).run();
  db.prepare(`INSERT INTO categories (id, name, sort_order, parent_id) VALUES ('c-burgers', 'Burgers', 1, 'c-food'), ('c-beer', 'Beer', 1, 'c-drinks')`).run();
  db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-burger', 'c-burgers', 'Burger', 6, 1, 1), ('p-angkor', 'c-beer', 'Angkor', 2, 1, 2)`).run();
  db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-burger', 'p-burger', 1, 1), ('r-angkor', 'p-angkor', 1, 1)`).run();
  db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES ('ri-1', 'r-burger', ?, 150, 'g'), ('ri-2', 'r-burger', ?, 1, 'each'), ('ri-3', 'r-angkor', ?, 1, 'each')`).run(beef.id, eggs.id, beer.id);
  const sell = (product: string, qty: number, when: string) => {
    const num = `S-${Math.random().toString(36).slice(2, 9)}`;
    db.prepare(`INSERT INTO orders (order_number, type, status, subtotal, total, created_at, updated_at) VALUES (?, 'dine_in', 'completed', 0, 0, datetime('now', ?), datetime('now', ?))`).run(num, when, when);
    const orderId = db.prepare('SELECT id FROM orders WHERE order_number = ?').get(num).id;
    db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at)
      VALUES (?, ?, ?, 1, ?, 1, 0, 1, 'served', datetime('now', ?), datetime('now', ?))`).run(orderId, product, product, qty, when, when);
  };
  const salt = createSupply(db, { name: 'Salt', baseUnit: 'kg', stockQuantity: 1, actorUserId: ownerId });
  db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-fries', NULL, 'Fries', 2, 1, 3)`).run();
  db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-fries', 'p-fries', 1, 1)`).run();
  db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES ('ri-4', 'r-fries', ?, 2, 'g')`).run(salt.id);
  // Yesterday (the list's days until someone picks others), and more sales three days ago.
  sell('p-burger', 5, '-1 days'); sell('p-angkor', 10, '-1 days'); sell('p-fries', 10, '-1 days');
  sell('p-burger', 35, '-3 days'); sell('p-angkor', 70, '-3 days'); sell('p-fries', 70, '-3 days');

  const app = createApp({ '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    console.log('\n─── who can use it ───');
    assertOrThrow(!defaultPermissionIdsForRole('server').includes('purchasing.order'), 'servers do not get Purchasing by default (turned on per person)');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list', { headers: S })).status, 403, 'a server without Purchasing cannot open the list');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/all', { headers: K })).status, 403, 'kitchen staff cannot open the manager view');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: K, body: {} })).status, 403, 'kitchen staff cannot send');

    console.log('\n─── kitchen: first open, filled by the register ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list', { headers: K })).data.needs_area, true, 'first time: asks kitchen or bar');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/area', { method: 'POST', headers: K, body: { area: 'pantry' } })).status, 400, 'only kitchen or bar');
    await api(baseUrl, '/api/purchasing/list/area', { method: 'POST', headers: K, body: { area: 'kitchen' } });
    await api(baseUrl, '/api/purchasing/list/area', { method: 'POST', headers: B, body: { area: 'bar' } });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: K })).data.list_area, 'kitchen', 'kept on the server for this person');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: K })).data.lang, 'km', 'screens start in Khmer');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/lang', { method: 'POST', headers: M, body: { lang: 'fr' } })).status, 400, 'only km or en');
    await api(baseUrl, '/api/purchasing/lang', { method: 'POST', headers: M, body: { lang: 'en' } });
    assertOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: M })).data.lang === 'en' && (await api(baseUrl, '/api/purchasing/me', { headers: K })).data.lang === 'km', 'EN is kept for the manager only (per person, on the server)');
    let k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const kBeef = k.lines.find((l: any) => l.supply_id === beef.id);
    const kEggs = k.lines.find((l: any) => l.supply_id === eggs.id);
    // Yesterday: 5 burgers × 150 g = 0.75 kg → 1 kg (half-kilo steps); 5 eggs
    assertOrThrow(kBeef && kBeef.used === 0.75 && kBeef.used_by.length === 1 && kBeef.used_by[0].name === 'Burger' && kBeef.used_by[0].sold === 5, 'beef shows what used it: 5 Burger, 0.75 kg');
    assertOrThrow(Array.isArray(k.days) && k.days.length === 1 && k.day_choices.length === 8 && k.days[0] === k.day_choices[1], 'the list covers yesterday until other days are picked; today + 7 days to choose from');
    assertOrThrow(kBeef && kBeef.quantity === 1 && kBeef.unit === 'kg' && kBeef.source === 'pos' && kBeef.step === 0.5 && kBeef.name_km === 'សាច់គោ', 'beef 1 kg from sales, Khmer name, half-kilo steps');
    assertOrThrow(kEggs && kEggs.quantity === 5 && kEggs.unit === 'each', 'eggs 5 from sales');
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === beer.id), 'beer is not on the kitchen list');
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === salt.id), 'salt (20 g a day) is not filled in: too little to buy daily');
    assertOrThrow(k.cutoff === '15:00' && k.done_at === null, 'cut-off shown; not done yet');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertEqualOrThrow(k.lines.length, 2, 'opening again does not fill it twice');
    const bar = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(bar.lines.length === 1 && bar.lines[0].supply_id === beer.id && bar.lines[0].quantity === 10, 'bar sees only its items: Angkor 10');

    console.log('\n─── − / + and adding ───');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${kBeef.id}`, { method: 'PUT', headers: K, body: { quantity: 1.5 } })).status, 200, 'kitchen + on beef');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${kBeef.id}`, { method: 'PUT', headers: B, body: { quantity: 9 } })).status, 403, 'bar cannot change the kitchen’s line');
    await api(baseUrl, `/api/purchasing/list/lines/${kEggs.id}`, { method: 'PUT', headers: K, body: { quantity: 0 } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === eggs.id) && k.lines.find((l: any) => l.supply_id === beef.id).quantity === 1.5, '0 takes eggs off; beef is 1.5 kg');
    await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { lines: [{ supply_id: eggs.id, quantity: 30 }] } });
    k = (await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { lines: [{ supply_id: eggs.id, quantity: 30 }, { supply_id: beef.id, quantity: 500, unit: 'g' }] } })).data;
    assertEqualOrThrow(k.lines.filter((l: any) => l.supply_id === eggs.id).length, 1, 'eggs added twice → still one line');
    assertEqualOrThrow(k.lines.find((l: any) => l.supply_id === eggs.id).quantity, 60, 'amounts add up: 60 eggs');
    assertEqualOrThrow(k.lines.find((l: any) => l.supply_id === beef.id).quantity, 2, '500 g on top of 1.5 kg → 2 kg');
    await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: B, body: { lines: [{ supply_id: eggs.id, quantity: 12 }] } });

    console.log('\n─── a word nobody knows yet ───');
    const suppliesBefore = count(db, 'SELECT COUNT(*) AS n FROM supplies');
    k = (await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { lines: [{ said: 'ស្លឹកគ្រៃ', quantity: 1, unit: 'kg' }, { said: 'galangal', quantity: 2, unit: 'kg' }] } })).data;
    const lemon = k.lines.find((l: any) => l.said === 'ស្លឹកគ្រៃ');
    assertOrThrow(lemon && lemon.is_new && lemon.supply_id === null && lemon.quantity === 1 && lemon.unit === 'kg', 'kept as said, marked new');
    assertEqualOrThrow(count(db, 'SELECT COUNT(*) AS n FROM supplies'), suppliesBefore, 'no ingredient is created by the kitchen');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { lines: [{ said: '   ' }] } })).status, 400, 'empty words refused');

    console.log('\n─── which days to buy for ───');
    const barList = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    const threeAgo = barList.day_choices[3];
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/days', { method: 'POST', headers: B, body: { days: [] } })).status, 400, 'at least one day');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/days', { method: 'POST', headers: B, body: { days: ['2020-01-01'] } })).status, 400, 'only today and the last 7 days');
    const barDays = (await api(baseUrl, '/api/purchasing/list/days', { method: 'POST', headers: B, body: { days: [barList.day_choices[1], threeAgo] } })).data;
    const angkor = barDays.lines.find((l: any) => l.supply_id === beer.id);
    assertOrThrow(angkor && angkor.quantity === 80 && angkor.used_by[0].sold === 80 && barDays.days.length === 2, 'yesterday + 3 days ago: Angkor 80 (80 sold)');
    assertOrThrow(barDays.lines.find((l: any) => l.supply_id === eggs.id)?.quantity === 12, 'a line a person added stays as it is');
    const kDays = (await api(baseUrl, '/api/purchasing/list/days', { method: 'POST', headers: K, body: { days: [k.day_choices[1], k.day_choices[3]] } })).data;
    assertOrThrow(kDays.lines.find((l: any) => l.supply_id === beef.id).quantity === 2 && kDays.lines.find((l: any) => l.supply_id === beef.id).used === 6, 'beef changed by the kitchen stays 2 kg; shows 6 kg used (40 Burger)');
    assertEqualOrThrow(kDays.lines.filter((l: any) => l.supply_id === beef.id).length, 1, 'still one beef line');
    assertOrThrow(!kDays.lines.some((l: any) => l.supply_id === salt.id), 'salt (160 g over two days) still too little to fill in');

    console.log('\n─── done ───');
    await api(baseUrl, '/api/purchasing/list/done', { method: 'POST', headers: K, body: {} });
    let all = (await api(baseUrl, '/api/purchasing/list/all', { headers: M })).data;
    assertOrThrow(all.areas.find((a: any) => a.area === 'kitchen').done_by_name === 'srv-kitchen', 'manager sees the kitchen is done, and by whom');
    assertOrThrow(all.areas.find((a: any) => a.area === 'bar').done_at === null, 'bar not done yet');
    assertEqualOrThrow(all.areas.find((a: any) => a.area === 'bar').days.length, 2, 'manager sees which days each list covers');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/days', { method: 'POST', headers: K, body: { days: [k.day_choices[1]] } })).status, 409, 'days cannot change after Done');

    console.log('\n─── manager: tidy, move, send ───');
    db.prepare(`INSERT INTO vendors (id, name, is_active, created_at, updated_at) VALUES ('v-meat', 'Sok Meat', 1, ?, ?), ('v-eggs', 'Egg Farm', 1, ?, ?)`).run(now(), now(), now(), now());
    db.prepare(`UPDATE supplies SET vendor_id = 'v-meat' WHERE id = ?`).run(beef.id);
    all = (await api(baseUrl, '/api/purchasing/list/all', { headers: M })).data;
    assertOrThrow(all.groups[0].key === 'new' && all.groups[0].lines.length === 2, 'new words come first');
    assertOrThrow(all.groups.find((g: any) => g.key === 'v-meat').lines[0].supply_id === beef.id, 'beef under its usual vendor');
    const market = all.groups.find((g: any) => g.key === 'market');
    assertOrThrow(market && market.lines.some((l: any) => l.supply_id === eggs.id && l.area === 'bar') && market.lines.some((l: any) => l.area === 'kitchen'), 'no vendor → Market; kitchen and bar lines both shown');
    assertEqualOrThrow(all.new_count, 2, 'two words to tidy');
    const blocked = await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} });
    assertOrThrow(blocked.status === 409 && /ស្លឹកគ្រៃ/.test(blocked.data.error), 'cannot send before the new words are tidied');

    const dup = await api(baseUrl, `/api/purchasing/list/lines/${lemon.id}/resolve`, { method: 'POST', headers: M, body: { new_item: { name: 'cambodian  BEEF', unit: 'kg' } } });
    assertOrThrow(dup.status === 409 && dup.data.code === 'exists', 'a name we already have is refused (no duplicates)');
    const alike = await api(baseUrl, `/api/purchasing/list/lines/${lemon.id}/resolve`, { method: 'POST', headers: M, body: { new_item: { name: 'Cambodia beef', unit: 'kg' } } });
    assertOrThrow(alike.status === 409 && alike.data.code === 'looks_like' && alike.data.matches[0].name === 'Cambodian beef', 'a look-alike name asks first');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${lemon.id}/resolve`, { method: 'POST', headers: K, body: { supply_id: beef.id } })).status, 403, 'kitchen cannot tidy words');
    const made = await api(baseUrl, `/api/purchasing/list/lines/${lemon.id}/resolve`, { method: 'POST', headers: M, body: { new_item: { name: 'Lemongrass', name_km: 'ស្លឹកគ្រៃ', unit: 'kg' } } });
    assertEqualOrThrow(made.status, 200, 'Make it a new item');
    assertEqualOrThrow(count(db, 'SELECT COUNT(*) AS n FROM supplies'), suppliesBefore + 1, 'exactly one new ingredient, made by the manager');
    const found = searchPurchasableItems(db, 'ស្លឹកគ្រៃ', 'srv-kitchen');
    assertOrThrow(found.remembered && found.remembered.name === 'Lemongrass', 'next time the word is found straight away');
    const galangal = all.groups[0].lines.find((l: any) => l.said === 'galangal');
    await api(baseUrl, `/api/purchasing/list/lines/${galangal.id}/resolve`, { method: 'POST', headers: M, body: { supply_id: beef.id } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.filter((l: any) => l.supply_id === beef.id).length === 1 && k.lines.find((l: any) => l.supply_id === beef.id).quantity === 4, '“This is…” beef: merged into the beef line (2 + 2 kg)');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${lemon.id}/resolve`, { method: 'POST', headers: M, body: { supply_id: eggs.id } })).status, 409, 'a tidied line cannot be tidied again');

    const kEggs2 = k.lines.find((l: any) => l.supply_id === eggs.id);
    await api(baseUrl, `/api/purchasing/list/lines/${kEggs2.id}/move`, { method: 'POST', headers: M, body: { vendor: 'v-eggs' } });
    assertEqualOrThrow(db.prepare('SELECT vendor_id FROM supplies WHERE id = ?').get(eggs.id).vendor_id, null, '“only this order” leaves the usual vendor alone');
    const kBeef2 = k.lines.find((l: any) => l.supply_id === beef.id);
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${kBeef2.id}/move`, { method: 'POST', headers: M, body: { vendor: 'v-nope' } })).status, 400, 'unknown vendor refused');
    await api(baseUrl, `/api/purchasing/list/lines/${kBeef2.id}/move`, { method: 'POST', headers: M, body: { vendor: 'market', always: true } });
    assertEqualOrThrow(db.prepare('SELECT vendor_id FROM supplies WHERE id = ?').get(beef.id).vendor_id, null, '“from now on” changes the usual vendor (beef → market)');
    await api(baseUrl, `/api/purchasing/list/lines/${kBeef2.id}/move`, { method: 'POST', headers: M, body: { vendor: 'v-meat', always: true } });

    const ordersBefore = count(db, 'SELECT COUNT(*) AS n FROM purchase_orders');
    const sent = await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} });
    assertEqualOrThrow(sent.status, 200, 'sent');
    const names = sent.data.orders.map((o: any) => o.vendor_name).sort();
    assertEqualOrThrow(names.join(','), 'Egg Farm,Market,Sok Meat', 'one order per vendor plus the Market list');
    assertEqualOrThrow(count(db, 'SELECT COUNT(*) AS n FROM purchase_orders'), ordersBefore + 3, 'three orders');
    const marketOrder = db.prepare(`SELECT * FROM purchase_orders WHERE id = ?`).get(sent.data.orders.find((o: any) => o.vendor_name === 'Market').id);
    assertOrThrow(marketOrder.vendor_id === null && marketOrder.vendor_name === 'Market' && marketOrder.status === 'ordered', 'Market list: no vendor, goes straight to the buyer (ordered)');
    const buyerList = (await api(baseUrl, '/api/purchasing/door', { headers: K })).data.orders.find((o: any) => o.id === marketOrder.id);
    assertOrThrow(buyerList && buyerList.is_market === true && buyerList.vendor_name === 'Market', 'the buyer sees the Market list on their phone');
    const eggSupplier = db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(sent.data.orders.find((o: any) => o.vendor_name === 'Egg Farm').id);
    assertEqualOrThrow(eggSupplier.status, 'draft', 'supplier orders still wait for the manager to send the link');
    const marketLines = db.prepare('SELECT supply_id, quantity, unit FROM purchase_order_lines WHERE order_id = ? ORDER BY description').all(marketOrder.id);
    assertOrThrow(marketLines.some((l: any) => l.supply_id === eggs.id && l.quantity === 12) && marketLines.some((l: any) => l.quantity === 1 && l.unit === 'kg'), 'Market: the bar’s 12 eggs and 1 kg lemongrass');
    const eggOrder = sent.data.orders.find((o: any) => o.vendor_name === 'Egg Farm');
    assertEqualOrThrow(db.prepare('SELECT quantity FROM purchase_order_lines WHERE order_id = ?').get(eggOrder.id).quantity, 60, 'Egg Farm gets the kitchen’s 60 eggs');
    const link = await api(baseUrl, `/api/purchasing/orders/${eggOrder.id}/vendor-link`, { method: 'POST', headers: M, body: {} });
    assertEqualOrThrow(link.status, 201, 'the vendor link works on a sent list order');

    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.every((l: any) => l.sent), 'kitchen sees everything as sent');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${kBeef2.id}`, { method: 'PUT', headers: K, body: { quantity: 9 } })).status, 409, 'a sent line cannot change');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} })).status, 400, 'nothing new to send');
    await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { lines: [{ supply_id: eggs.id, quantity: 6 }] } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.filter((l: any) => l.supply_id === eggs.id).length === 2 && k.done_at === null, 'added after sending → a new line, and Done clears');
    all = (await api(baseUrl, '/api/purchasing/list/all', { headers: M })).data;
    assertOrThrow(all.to_send === 1 && all.sent_orders.length === 3, 'manager: 1 new line to send; the 3 sent orders listed');
    console.log('\n✅ Purchase list tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
