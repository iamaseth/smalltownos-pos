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
  const tickAll = (H: any, area: 'kitchen' | 'bar') => api(baseUrl, '/api/purchasing/list/pick-all', { method: 'POST', headers: H, body: { area, picked: true } });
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
    assertOrThrow(k.first === true && typeof k.since === 'string', 'first list ever: counts sales from the start of yesterday (not the older ones)');
    assertOrThrow(kBeef && kBeef.quantity === 1 && kBeef.unit === 'kg' && kBeef.source === 'pos' && kBeef.step === 0.5 && kBeef.name_km === 'សាច់គោ', 'beef 1 kg from sales, Khmer name, half-kilo steps');
    assertOrThrow(kEggs && kEggs.quantity === 5 && kEggs.unit === 'each', 'eggs 5 from sales');
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === beer.id), 'beer is not on the kitchen list');
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === salt.id), 'salt (20 g a day) is not filled in: too little to buy daily');
    assertOrThrow(k.cutoff === '15:00' && k.done_at === null, 'cut-off shown; not done yet');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertEqualOrThrow(k.lines.length, 2, 'opening again does not fill it twice');
    let bar = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertEqualOrThrow(bar.lines.length, 0, 'the bar list is not filled from sales (the bar orders by its minimum / full levels)');
    bar = (await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: B, body: { lines: [{ supply_id: beer.id, quantity: 10 }] } })).data;
    assertOrThrow(bar.lines.length === 1 && bar.lines[0].supply_id === beer.id && bar.lines[0].quantity === 10, 'bar adds by hand: Angkor 10');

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

    console.log('\n─── keeps up with sales until Done ───');
    sell('p-angkor', 6, '-1 minutes');
    let barNow = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(barNow.lines.find((l: any) => l.supply_id === beer.id)?.quantity === 10, 'a sale does not change the bar’s list: Angkor stays 10');
    assertOrThrow(barNow.lines.find((l: any) => l.supply_id === eggs.id)?.quantity === 12, 'a line a person added stays as it is');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertEqualOrThrow(k.lines.find((l: any) => l.supply_id === beef.id).quantity, 2, 'beef the kitchen changed stays 2 kg');
    assertEqualOrThrow(k.lines.filter((l: any) => l.supply_id === beef.id).length, 1, 'still one beef line');

    console.log('\n─── done ───');
    const added = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data.lines.filter((l: any) => !l.sent && l.source === 'staff');
    assertOrThrow(added.length > 0 && added.every((l: any) => l.picked), 'what the kitchen added itself is ticked');
    await api(baseUrl, '/api/purchasing/list/pick-all', { method: 'POST', headers: K, body: { area: 'kitchen', picked: false } });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list/done', { method: 'POST', headers: K, body: {} })).status, 400, 'nothing ticked: Send to the manager is refused');
    await tickAll(K, 'kitchen');
    await api(baseUrl, '/api/purchasing/list/done', { method: 'POST', headers: K, body: {} });
    let all = (await api(baseUrl, '/api/purchasing/list/all', { headers: M })).data;
    assertOrThrow(all.areas.find((a: any) => a.area === 'kitchen').done_by_name === 'srv-kitchen', 'manager sees the kitchen is done, and by whom');
    assertOrThrow(all.areas.find((a: any) => a.area === 'bar').done_at === null, 'bar not done yet');
    assertOrThrow(typeof all.areas.find((a: any) => a.area === 'bar').since === 'string', 'manager sees from when each list counts');
    sell('p-burger', 20, '-1 minutes');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/list', { headers: K })).data.lines.find((l: any) => l.supply_id === eggs.id).quantity, 60, 'after Done the kitchen list stays as they left it');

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
    await tickAll(B, 'bar');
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
    const barAfter = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(!barAfter.lines.some((l: any) => !l.sent && l.supply_id === beer.id), 'after the order, nothing new on the bar list');

    console.log('\n─── short or cancelled: back on the next list ───');
    await api(baseUrl, `/api/purchasing/orders/${eggOrder.id}/ordered`, { method: 'POST', headers: M, body: {} });
    const eggLine = db.prepare('SELECT id FROM purchase_order_lines WHERE order_id = ?').get(eggOrder.id);
    const got = await api(baseUrl, `/api/purchasing/orders/${eggOrder.id}/receive`, { method: 'POST', headers: M, body: { paid_with: 'other', lines: [{ line_id: eggLine.id, received_quantity: 40, unit: 'each' }] } });
    assertOrThrow(got.status === 200 && got.data.back_on_list === 1, 'Egg Farm brought 40 of 60: 1 item back on the list');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const eggsBack = k.lines.filter((l: any) => !l.sent && l.supply_id === eggs.id);
    assertOrThrow(eggsBack.length === 1 && eggsBack[0].quantity === 26, 'the 20 missing eggs join the 6 already asked for: 26, one line');
    const meatOrder = sent.data.orders.find((o: any) => o.vendor_name === 'Sok Meat');
    const cancelled = await api(baseUrl, `/api/purchasing/orders/${meatOrder.id}/cancel`, { method: 'POST', headers: M, body: {} });
    assertOrThrow(cancelled.status === 200 && cancelled.data.back_on_list === 1, 'Sok Meat cannot deliver: cancelled, beef back on the list');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.some((l: any) => !l.sent && l.supply_id === beef.id && l.quantity > 0), 'beef is on the kitchen list again');
    const full = await api(baseUrl, `/api/purchasing/orders/${marketOrder.id}/receive`, { method: 'POST', headers: M, body: { paid_with: 'other' } });
    assertOrThrow(full.status === 200 && full.data.back_on_list === 0, 'everything came: nothing goes back');

    console.log('\n─── after sending, the next list starts ───');
    await tickAll(K, 'kitchen'); await tickAll(B, 'bar');
    await api(baseUrl, '/api/purchasing/list/done', { method: 'POST', headers: K, body: {} });
    await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} });
    sell('p-burger', 4, '+0 seconds');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.done_at === null && k.lines.some((l: any) => !l.sent && l.supply_id === eggs.id && l.quantity === 4), 'a sale after the send shows on the kitchen list (4 eggs); it is not stuck on "sent"');

    console.log('\n─── the kitchen sees what it ordered until it arrives ───');
    const sentEggs = k.lines.find((l: any) => l.sent && l.supply_id === eggs.id);
    assertOrThrow(sentEggs && sentEggs.quantity === 26 && sentEggs.ordered_at, 'the 26 eggs sent stay on the kitchen list with a tick, not yet delivered');
    const eggsOrderId = db.prepare('SELECT order_id FROM purchase_list_lines WHERE id = ?').get(sentEggs.id).order_id;
    await api(baseUrl, `/api/purchasing/orders/${eggsOrderId}/ordered`, { method: 'POST', headers: M, body: {} });
    await api(baseUrl, `/api/purchasing/orders/${eggsOrderId}/receive`, { method: 'POST', headers: M, body: { paid_with: 'other' } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(!k.lines.some((l: any) => l.sent && l.supply_id === eggs.id), 'delivered: the sent eggs leave the kitchen list');
    const autoEggs = k.lines.find((l: any) => !l.sent && l.supply_id === eggs.id);
    await api(baseUrl, `/api/purchasing/list/lines/${autoEggs.id}`, { method: 'PUT', headers: K, body: { quantity: 10 } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const raised = k.lines.find((l: any) => l.id === autoEggs.id);
    assertOrThrow(raised.quantity === 10 && raised.edited === true && raised.used === 4, 'chef raises 4 → 10: kept, marked as changed, sales 4 shown');

    console.log('\n─── nothing lost overnight ───');
    const yesterday = db.prepare(`INSERT INTO purchase_lists (list_date, created_at) VALUES ('2000-01-01', ?)`).run(now()).lastInsertRowid;
    db.prepare(`UPDATE purchase_list_lines SET list_id = ? WHERE id = ?`).run(yesterday, autoEggs.id);
    db.prepare(`INSERT INTO purchase_list_lines (list_id, area, supply_id, quantity, unit, source, created_at, updated_at) VALUES (?, 'kitchen', ?, 3, 'kg', 'pos', ?, ?)`).run(yesterday, salt.id, now(), now());
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.some((l: any) => l.id === autoEggs.id && l.quantity === 10), 'yesterday’s unsent 10 eggs (changed by the chef) move onto today’s list');
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === salt.id && l.quantity === 3), 'yesterday’s untouched register line is dropped (worked out again from sales)');

    console.log('\n─── kitchen groups (no supplier names for the chef) ───');
    const { itemGroup } = require('../main/services/purchase-list');
    const groups: Array<[string, string]> = [['Beef mince', 'meat'], ['Shrimp / prawn', 'meat'], ['Bread burger bun', 'bread'], ['Chicken eggs', 'dairy'],
      ['Ketchup', 'sauce'], ['Fish sauce', 'sauce'], ['Garlic powder', 'dry'], ['Tomato', 'veg'], ['Tomato Juice', 'drinks'], ['Beefeater Gin', 'drinks'], ['Napkins', 'other']];
    for (const [name, want] of groups) assertOrThrow(itemGroup(name, null) === want, `${name} → ${want} (got ${itemGroup(name, null)})`);
    assertOrThrow(itemGroup('Napkins', 'Seafood') === 'meat', 'a group set on the ingredient wins over the name');
    assertOrThrow(k.lines.every((l: any) => typeof l.group === 'string'), 'every kitchen line carries its group');

    console.log('\n─── drinks go to the bar, not the kitchen ───');
    const oj = createSupply(db, { name: 'Orange juice', baseUnit: 'l', stockQuantity: 0, actorUserId: ownerId });
    db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-brekkie', 'c-burgers', 'Big breakfast', 8, 1, 9)`).run();
    db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-brekkie', 'p-brekkie', 1, 1)`).run();
    db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES ('ri-oj', 'r-brekkie', ?, 0.25, 'l')`).run(oj.id);
    sell('p-brekkie', 6, '+0 seconds');
    db.prepare('UPDATE purchase_list_areas SET done_at = NULL').run();
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === oj.id), 'a breakfast sold with juice: the juice is not on the kitchen list');
    let barList = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(barList.lines.some((l: any) => l.supply_id === oj.id && l.source === 'pos'), 'the juice is on the bar list, from sales');
    await api(baseUrl, '/api/purchasing/list/lines', { method: 'POST', headers: K, body: { area: 'kitchen', lines: [{ supply_id: oj.id, quantity: 2, unit: 'l' }] } });
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    barList = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(!k.lines.some((l: any) => l.supply_id === oj.id), 'the kitchen asks for juice: not on the kitchen list');
    assertOrThrow(barList.lines.some((l: any) => l.supply_id === oj.id && l.area === 'bar' && l.quantity >= 3), '…it is added to the bar list (2 l on top of the 1.5 l from sales)');
    db.prepare('UPDATE supplies SET low_stock_threshold = 2 WHERE id = ?').run(oj.id);
    db.prepare(`UPDATE purchase_list_lines SET removed_at = datetime('now') WHERE supply_id = ?`).run(oj.id);
    sell('p-brekkie', 6, '+0 seconds');
    barList = (await api(baseUrl, '/api/purchasing/list', { headers: B })).data;
    assertOrThrow(!barList.lines.some((l: any) => l.supply_id === oj.id && l.source === 'pos'), 'a drink the bar counts (has a minimum) stays in Bar → To order, not on the list too');

    console.log('\n─── send one supplier at a time ───');
    db.prepare('UPDATE purchase_list_areas SET done_at = NULL').run();
    sell('p-burger', 10, '+0 seconds');
    await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'Sok Meat' } });
    const sok = db.prepare(`SELECT id FROM vendors WHERE name = 'Sok Meat'`).get().id;
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const beefOpen = k.lines.find((l: any) => !l.sent && l.supply_id === beef.id);
    const eggsOpen = k.lines.find((l: any) => !l.sent && l.supply_id === eggs.id);
    assertOrThrow(beefOpen && eggsOpen, 'burgers sold: beef and eggs on the kitchen list');
    await api(baseUrl, `/api/purchasing/list/lines/${beefOpen.id}/move`, { method: 'POST', headers: M, body: { vendor: sok, always: false } });
    const cutBefore = JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_cut'`).get()?.value || '{}');
    await api(baseUrl, `/api/purchasing/list/lines/${beefOpen.id}/pick`, { method: 'PUT', headers: K, body: { picked: true } });
    const one = (await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: { vendor: sok } })).data;
    assertOrThrow(one.orders.length === 1 && one.orders[0].vendor_name === 'Sok Meat', 'Send for one supplier makes only that order');
    sell('p-burger', 2, '+0 seconds');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    assertOrThrow(k.lines.some((l: any) => l.sent && l.supply_id === beef.id), 'the beef shows as sent');
    const beefBack = k.lines.find((l: any) => !l.sent && l.supply_id === beef.id);
    assertOrThrow(beefBack && !beefBack.picked, 'beef sold after it was sent comes back on the list, not ticked');
    // (Sales in the same second as the send count on both sides in a fast test; real sales are seconds apart.)
    const partialNow = JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_partial'`).get()?.value || '{}');
    assertOrThrow(typeof partialNow.kitchen?.[beef.id] === 'string', 'the beef remembers when it was sent');
    assertOrThrow(k.lines.some((l: any) => !l.sent && l.supply_id === eggs.id), 'the eggs (another supplier) are still waiting to be sent');
    assertEqualOrThrow(JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_cut'`).get()?.value).kitchen, cutBefore.kitchen, 'the list keeps counting from the same start until all of it is sent');
    await tickAll(K, 'kitchen'); await tickAll(B, 'bar');
    await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} });
    const partialAfter = JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_partial'`).get()?.value || '{}');
    assertOrThrow(!partialAfter.kitchen, 'all sent: the next list starts fresh');

    console.log('\n─── ticks: only ticked lines go; the rest stay on the list and add up ───');
    const fish = createSupply(db, { name: 'Fish fillet', nameKm: 'ត្រីហ្វីលេ', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-fish', 'c-burgers', 'Fish and chips', 7, 1, 9)`).run();
    db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-fish', 'p-fish', 1, 1)`).run();
    db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES ('ri-f', 'r-fish', ?, 200, 'g')`).run(fish.id);
    // Fish sold, then beef sold; only the beef is ticked and sent. The fish waits.
    db.prepare('UPDATE purchase_list_areas SET done_at = NULL').run();
    await new Promise((r) => setTimeout(r, 1100));
    sell('p-fish', 3, '+0 seconds'); sell('p-burger', 2, '+0 seconds');
    await new Promise((r) => setTimeout(r, 1100));
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const tb = k.lines.find((l: any) => !l.sent && l.supply_id === beef.id);
    const tf = k.lines.find((l: any) => !l.sent && l.supply_id === fish.id);
    assertOrThrow(tb && tf && !tb.picked && !tf.picked, 'the register lines start as suggestions (not ticked)');
    assertOrThrow(!tf.used_before, 'nothing is "earlier" on a fresh list');
    const cutBeforeTicks = JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_cut'`).get()?.value).kitchen;
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/list/lines/${tb.id}/pick`, { method: 'PUT', headers: B, body: { picked: true } })).status, 403, 'the bar cannot tick the kitchen’s line');
    await api(baseUrl, `/api/purchasing/list/lines/${tb.id}/pick`, { method: 'PUT', headers: K, body: { picked: true } });
    await api(baseUrl, '/api/purchasing/list/done', { method: 'POST', headers: K, body: {} });
    const mgr = (await api(baseUrl, '/api/purchasing/list/all', { headers: M })).data;
    assertOrThrow(mgr.groups.every((g: any) => g.lines.every((l: any) => l.picked)), 'the manager is sent only ticked lines');
    assertOrThrow(mgr.not_ordered.some((l: any) => l.supply_id === fish.id), 'the fish shows as not ordered yet');
    const tsent = (await api(baseUrl, '/api/purchasing/list/send', { method: 'POST', headers: M, body: {} })).data;
    const sentLines = db.prepare('SELECT supply_id FROM purchase_order_lines WHERE order_id IN (' + tsent.orders.map((o: any) => o.id).join(',') + ')').all().map((r: any) => r.supply_id);
    assertOrThrow(sentLines.includes(beef.id) && !sentLines.includes(fish.id), 'only the ticked beef was ordered, not the fish');
    assertEqualOrThrow(JSON.parse(db.prepare(`SELECT value FROM settings WHERE key = 'purchase_list_cut'`).get()?.value).kitchen, cutBeforeTicks, 'the kitchen list keeps counting from the same start while the fish waits');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const fishLeft = k.lines.find((l: any) => !l.sent && l.supply_id === fish.id);
    assertOrThrow(fishLeft && fishLeft.quantity === tf.quantity && !fishLeft.picked, 'the fish stays on the list, same amount, not ticked (not lost)');
    assertOrThrow(Math.abs(Number(fishLeft.used_before) - 0.6) < 1e-9, `the fish shows 0.6 kg from before the order (${fishLeft.used_before})`);
    await new Promise((r) => setTimeout(r, 1100));
    sell('p-fish', 2, '+0 seconds');
    k = (await api(baseUrl, '/api/purchasing/list', { headers: K })).data;
    const fishMore = k.lines.find((l: any) => !l.sent && l.supply_id === fish.id);
    assertOrThrow(Math.abs(Number(fishMore.used) - 1) < 1e-9 && Math.abs(Number(fishMore.used_before) - 0.6) < 1e-9, `new sales add on to the fish still waiting: ${fishMore.used_before} before + ${Number(fishMore.used) - Number(fishMore.used_before)} new`);
    assertOrThrow(!k.lines.some((l: any) => !l.sent && l.supply_id === beef.id && l.used_before), 'the beef that was sent has nothing "earlier"');

    console.log('\n─── garnish: one item on many dishes ───');
    const parsley = createSupply(db, { name: 'Parsley', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-pie', 'c-burgers', 'Beef pie', 7, 1, 10)`).run();
    const g0 = (await api(baseUrl, `/api/purchasing/garnish?supply=${parsley.id}`, { headers: K })).data;
    assertOrThrow(g0.dishes.some((d: any) => d.id === 'p-pie' && !d.has_recipe && d.per_plate === null), 'the chef sees every dish, including ones with no recipe');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/garnish', { method: 'POST', headers: K, body: { supply_id: parsley.id, quantity: 0, unit: 'g', add: ['p-pie'] } })).status, 400, 'an amount is needed');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/garnish', { method: 'POST', headers: K, body: { supply_id: parsley.id, quantity: 5, unit: 'l', add: ['p-pie'] } })).status, 400, 'a unit that does not fit (litres of parsley) is refused');
    const g1 = (await api(baseUrl, '/api/purchasing/garnish', { method: 'POST', headers: K, body: { supply_id: parsley.id, quantity: 5, unit: 'g', add: ['p-burger', 'p-pie'] } })).data;
    assertOrThrow(g1.added === 2, '5 g of parsley added to the burger and the pie');
    assertOrThrow(g1.dishes.find((d: any) => d.id === 'p-burger').per_plate === 0.005 && g1.dishes.find((d: any) => d.id === 'p-pie').per_plate === 0.005, 'both show 5 g per plate');
    assertOrThrow(g1.garnishes.some((x: any) => x.id === parsley.id), 'parsley is remembered as a garnish');
    const burgerLines = db.prepare("SELECT COUNT(*) AS n FROM recipe_items ri JOIN recipes r ON r.id = ri.recipe_id WHERE r.product_id = 'p-burger'").get().n;
    assertOrThrow(burgerLines >= 3, 'the burger keeps its beef and eggs and gets parsley too');
    const again = (await api(baseUrl, '/api/purchasing/garnish', { method: 'POST', headers: K, body: { supply_id: parsley.id, quantity: 3, unit: 'g', add: ['p-burger'] } })).data;
    assertOrThrow(again.updated === 1 && again.dishes.find((d: any) => d.id === 'p-burger').per_plate === 0.003, 'ticking again changes the amount, never adds it twice');
    const { importRecipes } = require('../main/services/recipes');
    const up = importRecipes(db, { rows: [{ productName: 'Beef pie', ingredientName: 'Cambodian beef', quantity: 200, unit: 'g' }], dryRun: false });
    assertOrThrow(up.to_create.length === 1 && up.already_have_recipe.length === 0, 'a recipe upload still fills the pie (it only had the garnish)');
    const pieLines = db.prepare("SELECT s.name FROM recipe_items ri JOIN recipes r ON r.id = ri.recipe_id JOIN supplies s ON s.id = ri.supply_id WHERE r.product_id = 'p-pie' ORDER BY s.name").all().map((r: any) => r.name);
    assertOrThrow(pieLines.includes('Parsley') && pieLines.includes('Cambodian beef'), 'the uploaded recipe keeps the parsley');
    const off = (await api(baseUrl, '/api/purchasing/garnish', { method: 'POST', headers: K, body: { supply_id: parsley.id, quantity: 3, unit: 'g', remove: ['p-burger'] } })).data;
    assertOrThrow(off.removed === 1 && off.dishes.find((d: any) => d.id === 'p-burger').per_plate === null, 'unticking takes the parsley off the burger');

    console.log('\n─── garnish grid: every dish against every garnish ───');
    const lime = createSupply(db, { name: 'Lime', baseUnit: 'each', stockQuantity: 0, actorUserId: ownerId });
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/garnish-grid', { headers: K })).status, 403, 'kitchen staff cannot open the garnish grid');
    const grid0 = (await api(baseUrl, `/api/purchasing/garnish-grid?add=${lime.id}`, { headers: M })).data;
    assertOrThrow(grid0.columns.some((c: any) => c.id === parsley.id) && grid0.columns.some((c: any) => c.id === lime.id), 'the grid shows parsley and the added lime');
    assertOrThrow(grid0.columns.find((c: any) => c.id === lime.id).unit === 'each' && grid0.columns.find((c: any) => c.id === parsley.id).unit === 'g', 'parsley in grams, lime by the piece');
    assertOrThrow(grid0.dishes.find((d: any) => d.id === 'p-pie').ticks[parsley.id] === 5 && grid0.columns.find((c: any) => c.id === parsley.id).quantity === 5, 'the pie shows its 5 g of parsley, the usual amount');
    // Tick parsley on the burger, lime on the pie and burger; parsley moves from 5 g to 4 g.
    const saved = (await api(baseUrl, '/api/purchasing/garnish-grid', { method: 'POST', headers: M, body: {
      columns: [{ id: parsley.id, quantity: 4, unit: 'g' }, { id: lime.id, quantity: 1, unit: 'each' }],
      ticks: { [parsley.id]: ['p-pie', 'p-burger'], [lime.id]: ['p-pie', 'p-burger'] },
      before: { [parsley.id]: 5, [lime.id]: 1 },
    } })).data;
    const pie = saved.dishes.find((d: any) => d.id === 'p-pie');
    const burger = saved.dishes.find((d: any) => d.id === 'p-burger');
    assertOrThrow(pie.ticks[parsley.id] === 4 && burger.ticks[parsley.id] === 4, 'parsley is now 4 g on both');
    assertOrThrow(pie.ticks[lime.id] === 1 && burger.ticks[lime.id] === 1, 'a dish can have two garnishes');
    // Untick lime on the burger only.
    const fewer = (await api(baseUrl, '/api/purchasing/garnish-grid', { method: 'POST', headers: M, body: {
      columns: [{ id: parsley.id, quantity: 4, unit: 'g' }, { id: lime.id, quantity: 1, unit: 'each' }],
      ticks: { [parsley.id]: ['p-pie', 'p-burger'], [lime.id]: ['p-pie'] },
      before: { [parsley.id]: 4, [lime.id]: 1 },
    } })).data;
    assertOrThrow(fewer.removed === 1 && fewer.dishes.find((d: any) => d.id === 'p-burger').ticks[lime.id] === undefined, 'unticking takes the lime off the burger only');
    assertOrThrow(db.prepare("SELECT COUNT(*) AS n FROM recipe_items ri JOIN recipes r ON r.id = ri.recipe_id WHERE r.product_id = 'p-burger' AND ri.supply_id = ?").get(beef.id).n === 1, 'the burger keeps its beef');
    // A recipe with its own amount keeps it when the column amount changes.
    db.prepare("UPDATE recipe_items SET quantity = 10, unit = 'g' WHERE supply_id = ? AND recipe_id = (SELECT id FROM recipes WHERE product_id = 'p-pie')").run(parsley.id);
    const keep = (await api(baseUrl, '/api/purchasing/garnish-grid', { method: 'POST', headers: M, body: {
      columns: [{ id: parsley.id, quantity: 2, unit: 'g' }], ticks: { [parsley.id]: ['p-pie', 'p-burger'] }, before: { [parsley.id]: 4 },
    } })).data;
    assertOrThrow(keep.dishes.find((d: any) => d.id === 'p-pie').ticks[parsley.id] === 10 && keep.dishes.find((d: any) => d.id === 'p-burger').ticks[parsley.id] === 2, 'the pie keeps its own 10 g; the burger follows the new 2 g');
    // Khmer dish names.
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/dish-khmer', { method: 'PUT', headers: K, body: { items: [{ id: 'p-pie', name_km: 'x' }] } })).status, 403, 'kitchen staff cannot rename dishes');
    const km = (await api(baseUrl, '/api/purchasing/dish-khmer', { method: 'PUT', headers: M, body: { items: [{ id: 'p-pie', name_km: ' នំប៉ាយសាច់គោ ' }] } })).data;
    assertOrThrow(km.saved === 1, 'the Khmer name is saved');
    const grid2 = (await api(baseUrl, '/api/purchasing/garnish-grid', { headers: M })).data;
    assertEqualOrThrow(grid2.dishes.find((d: any) => d.id === 'p-pie').name_km, 'នំប៉ាយសាច់គោ', 'the grid shows the Khmer name');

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
