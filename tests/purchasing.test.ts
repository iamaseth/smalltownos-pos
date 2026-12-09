/**
 * Purchasing phase 1 (records and API): orders, receiving, market and other purchases,
 * cash from the till, vendors, remembered words and the receive-in-packs fix.
 * Run: node tests/run-electron-node-test.cjs tests/purchasing.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchasing-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const {
  initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now,
} = require('./helpers/test-setup');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply, getSupply, receiveDelivery } = require('../main/services/supplies');
const { buildShiftReport } = require('../main/services/shift-report');
const { expectedByCurrency } = require('../main/routes/cash-handover');
const { defaultPermissionIdsForRole } = require('../shared/permissions');
const { lineCostsUsd } = require('../main/services/purchasing');
const { understandSpoken, buildPrompt } = require('../main/services/purchasing-ai');
const { guessCurrency, parseAmountMinor, guessExpenseType, namesLookAlike, parseSpokenLine, splitSpoken } = require('../shared/purchasing');

function seedRoleUser(db: any, id: string, role: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

function stock(db: any, id: string): number {
  return Number(db.prepare('SELECT stock_quantity FROM supplies WHERE id = ?').get(id).stock_quantity);
}

async function main(): Promise<void> {
  console.log('Purchasing');
  const db = initTestDb();
  const { authHeader: O, userId: ownerId } = seedOwnerUser(db);
  const M = seedRoleUser(db, 'mgr-1', 'manager');
  const K = seedRoleUser(db, 'chef-1', 'chef');
  const C = seedRoleUser(db, 'cashier-1', 'cashier');
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('usd_khr_exchange_rate', '4000')`).run();

  const beef = createSupply(db, { name: 'Cambodian beef', baseUnit: 'kg', stockQuantity: 1, unitCost: 8, actorUserId: ownerId });
  const eggs = createSupply(db, { name: 'Eggs', baseUnit: 'each', stockQuantity: 10, unitCost: 0.1, actorUserId: ownerId });
  const beer = createSupply(db, { name: 'Angkor can', baseUnit: 'each', stockQuantity: 0, packSize: 12, actorUserId: ownerId });

  const app = createApp({ '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    console.log('\n─── permissions ───');
    assertOrThrow(defaultPermissionIdsForRole('chef').includes('purchasing.order'), 'kitchen (chef) can make orders');
    assertOrThrow(!defaultPermissionIdsForRole('chef').includes('purchasing.receive'), 'kitchen cannot receive by default');
    assertOrThrow(defaultPermissionIdsForRole('manager').includes('purchasing.receive') && defaultPermissionIdsForRole('manager').includes('purchasing.vendors.manage'), 'manager can receive and manage vendors');
    assertOrThrow(!defaultPermissionIdsForRole('server').some((p: string) => p.startsWith('purchasing.')), 'waiters see nothing of purchasing');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/orders', { headers: C })).status, 403, 'cashier has no purchasing by default');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/market', { method: 'POST', headers: K, body: {} })).status, 403, 'kitchen cannot record a market purchase');

    console.log('\n─── vendors ───');
    const v1 = await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'Chhay Market', phone: '012 345 678', telegram: '@chhay', send_via: 'telegram' } });
    assertEqualOrThrow(v1.status, 201, 'manager adds a vendor');
    const chhay = v1.data.vendor;
    assertEqualOrThrow(chhay.telegram, '@chhay', 'telegram is kept');
    const dup = await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'chhay  market' } });
    assertOrThrow(dup.status === 409 && dup.data.code === 'vendor_exists', 'same name is refused');
    const similar = await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'Chhay Markets' } });
    assertOrThrow(similar.status === 409 && similar.data.code === 'vendor_similar' && similar.data.matches[0].id === chhay.id, 'a close name offers "Use that one"');
    const forced = await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'Chhay Markets', confirm_new: true } });
    assertEqualOrThrow(forced.status, 201, 'staff can still add it on purpose');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: K, body: { name: 'X' } })).status, 403, 'kitchen cannot add vendors');

    console.log('\n─── order: draft, send, receive ───');
    const created = await api(baseUrl, '/api/purchasing/orders', {
      method: 'POST', headers: K,
      body: { note: 'for Friday', lines: [{ supply_id: beef.id, quantity: 3, unit: 'kg' }, { supply_id: eggs.id, quantity: 30 }, { new_item: { name: 'Lemongrass', unit: 'kg' }, quantity: 1 }] },
    });
    assertEqualOrThrow(created.status, 201, 'kitchen makes an order with no vendor');
    const order = created.data.order;
    assertOrThrow(order.number === 'P-0001' && order.status === 'draft' && order.lines.length === 3, 'order P-0001 is a draft with 3 lines');
    const lemongrass = db.prepare(`SELECT * FROM supplies WHERE name = 'Lemongrass'`).get();
    assertOrThrow(lemongrass && lemongrass.needs_review === 1 && lemongrass.base_unit === 'kg', 'unknown item becomes a new ingredient marked needs review');
    assertEqualOrThrow(stock(db, beef.id), 1, 'an order alone does not change stock');

    const sent = await api(baseUrl, `/api/purchasing/orders/${order.id}/ordered`, { method: 'POST', headers: K, body: { sent_via: 'telegram' } });
    assertOrThrow(sent.data.order.status === 'ordered' && sent.data.order.sent_via === 'telegram', 'sending marks it Ordered');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}`, { method: 'PUT', headers: K, body: { note: 'x' } })).status, 409, 'an ordered order is not edited');
    const waiting = await api(baseUrl, '/api/purchasing/orders?status=ordered,confirmed', { headers: K });
    assertOrThrow(waiting.data.orders.length === 1 && waiting.data.orders[0].line_count === 3, 'it shows in Waiting to arrive');

    const beefLine = order.lines.find((l: any) => l.supply_id === beef.id);
    const eggLine = order.lines.find((l: any) => l.supply_id === eggs.id);
    const lemonLine = order.lines.find((l: any) => l.supply_id === lemongrass.id);
    const received = await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, {
      method: 'POST', headers: M,
      body: {
        vendor_id: chhay.id,
        lines: [{ line_id: beefLine.id, received_quantity: 2 }, { line_id: eggLine.id, received_quantity: 30, price_minor: 12000, currency: 'KHR' }, { line_id: lemonLine.id, received_quantity: 0 }],
        bill_total_minor: 2000, bill_currency: 'USD', paid_with: 'other',
      },
    });
    assertEqualOrThrow(received.status, 200, 'manager receives the order');
    const r = received.data.order;
    assertOrThrow(r.status === 'received' && r.vendor_name === 'Chhay Market' && r.paid_with === 'other' && r.cash_movement_id === null, 'received, vendor kept, paid another way');
    assertEqualOrThrow(stock(db, beef.id), 3, 'beef: 1 + 2 kg that arrived (short shows as short)');
    assertEqualOrThrow(stock(db, eggs.id), 40, 'eggs: 10 + 30');
    assertEqualOrThrow(stock(db, lemongrass.id), 0, 'lemongrass did not come');
    assertEqualOrThrow(r.lines.find((l: any) => l.id === beefLine.id).received_quantity, 2, 'received amount is on the line');
    const eggCost = getSupply(db, eggs.id).unit_cost;
    assertOrThrow(Math.abs(eggCost - ((10 * 0.1 + 3) / 40)) < 1e-6, 'eggs cost: 12,000 riel at 4,000 = $3 for 30, averaged with stock');
    const beefCost = getSupply(db, beef.id).unit_cost;
    assertOrThrow(Math.abs(beefCost - ((1 * 8 + 17) / 3)) < 1e-6, 'beef gets the rest of the $20 bill ($17), averaged with stock');
    assertEqualOrThrow(getSupply(db, beef.id).vendor_id, chhay.id, 'Chhay is remembered for beef');
    assertOrThrow(db.prepare('SELECT 1 FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(eggs.id, chhay.id), 'eggs added to what Chhay sells');
    assertOrThrow(!db.prepare('SELECT 1 FROM supply_vendors WHERE supply_id = ? AND vendor_id = ?').get(lemongrass.id, chhay.id), 'items that did not arrive are not linked');
    const again = await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: K, body: { lines: [{ supply_id: beef.id, quantity: 1 }] } });
    assertEqualOrThrow(again.data.order.lines[0].usual_vendor_name, 'Chhay Market', 'next order shows "Usually: Chhay Market"');
    assertEqualOrThrow((await api(baseUrl, `/api/purchasing/orders/${order.id}/receive`, { method: 'POST', headers: M, body: {} })).status, 409, 'an order is received once');
    const vendorItems = await api(baseUrl, `/api/purchasing/vendors/${chhay.id}/items`, { headers: K });
    assertEqualOrThrow(vendorItems.data.items.length, 2, "the vendor's item list grows from deliveries");

    const cancel = await api(baseUrl, `/api/purchasing/orders/${again.data.order.id}/cancel`, { method: 'POST', headers: K });
    assertEqualOrThrow(cancel.data.order.status, 'cancelled', 'a draft can be cancelled');

    console.log('\n─── receive in packs uses the vendor pack ───');
    db.prepare(`INSERT INTO supply_vendors (id, supply_id, vendor_id, pack_size, created_at, updated_at) VALUES ('sv_beer', ?, ?, 24, ?, ?)`).run(beer.id, chhay.id, now(), now());
    receiveDelivery(db, { vendorId: chhay.id, lines: [{ supplyId: beer.id, packs: 2 }], actorUserId: ownerId });
    assertEqualOrThrow(stock(db, beer.id), 48, "2 cases from Chhay are 2 x 24, the vendor's case size");
    receiveDelivery(db, { lines: [{ supplyId: beer.id, packs: 1 }], actorUserId: ownerId });
    assertEqualOrThrow(stock(db, beer.id), 60, 'with no vendor the item pack (12) is used');

    console.log('\n─── cash from till ───');
    const noShift = await api(baseUrl, '/api/purchasing/market', { method: 'POST', headers: M, body: { lines: [{ supply_id: eggs.id, quantity: 10, price_minor: 5000, currency: 'KHR' }], paid_with: 'till' } });
    assertOrThrow(noShift.status === 409 && noShift.data.code === 'till_not_allowed', 'till refused when no shift is open');
    assertEqualOrThrow(stock(db, eggs.id), 40, 'and nothing was saved');
    const me0 = await api(baseUrl, '/api/purchasing/me', { headers: M });
    assertOrThrow(me0.data.till.allowed === false && me0.data.till.reason === 'No shift is open', '/me says why Cash from till is off');

    const sessionId = Number(db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, opening_float_cents, status) VALUES (?, 'Owner', ?, 10000, 'open')`).run(ownerId, now()).lastInsertRowid);
    const session = db.prepare('SELECT * FROM cash_sessions WHERE id = ?').get(sessionId);
    const before = expectedByCurrency(db, session, now());
    const reportBefore = buildShiftReport(sessionId);

    const market = await api(baseUrl, '/api/purchasing/market', {
      method: 'POST', headers: M,
      body: { lines: [{ supply_id: beef.id, quantity: 2, price_minor: 60000, currency: 'KHR' }, { supply_id: eggs.id, quantity: 10, price_minor: 150, currency: 'USD' }], paid_with: 'till' },
    });
    assertEqualOrThrow(market.status, 201, 'market purchase saved');
    const m = market.data.order;
    assertOrThrow(m.kind === 'market' && m.status === 'received' && m.vendor_name === 'Market' && m.vendor_id === null, 'vendor is Market');
    assertOrThrow(m.total_khr_riel === 60000 && m.total_usd_cents === 150, 'riel and dollars kept separate');
    assertEqualOrThrow(stock(db, beef.id), 5, 'market adds to stock');
    assertEqualOrThrow(getSupply(db, beef.id).vendor_id, chhay.id, 'buying at the market does not change the usual vendor');
    const movement = db.prepare('SELECT * FROM cash_drawer_movements WHERE id = ?').get(m.cash_movement_id);
    assertOrThrow(movement.movement_type === 'pay_out' && movement.cash_session_id === sessionId && movement.amount_khr_riel === 60000 && movement.amount_cents === 150, 'one shift pay-out for both currencies');
    assertOrThrow(movement.reason.startsWith('Market: Cambodian beef 2 kg'), 'reason says what was bought');
    const after = expectedByCurrency(db, session, now());
    assertEqualOrThrow(before.expected_khr_riel - after.expected_khr_riel, 60000, 'closing count expects 60,000 riel less');
    assertEqualOrThrow(before.expected_usd_cents - after.expected_usd_cents, 150, 'and $1.50 less');
    const reportAfter = buildShiftReport(sessionId);
    assertEqualOrThrow(reportAfter.spent.length, reportBefore.spent.length + 1, 'shows as Spent on the shift report');

    const other = await api(baseUrl, '/api/purchasing/other', { method: 'POST', headers: M, body: { description: 'Wifi USB adapter', amount_minor: 1500, currency: 'USD', paid_with: 'till' } });
    assertEqualOrThrow(other.status, 201, 'other purchase saved');
    assertOrThrow(other.data.order.kind === 'other' && other.data.order.lines[0].expense_type === 'equipment' && other.data.order.lines[0].supply_id === null, 'type guessed as equipment, no stock item');
    assertEqualOrThrow(stock(db, beef.id) + stock(db, eggs.id), 5 + 50, 'other adds no stock');
    assertEqualOrThrow(buildShiftReport(sessionId).spent.length, reportBefore.spent.length + 2, 'other paid from till is also Spent');
    const otherOutside = await api(baseUrl, '/api/purchasing/other', { method: 'POST', headers: M, body: { description: 'Band Saturday', amount_minor: 4000, currency: 'USD', paid_with: 'other', expense_type: 'music' } });
    assertOrThrow(otherOutside.status === 201 && otherOutside.data.order.cash_movement_id === null, 'paid by bank: no till movement');

    db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('chef-1', 'purchasing.receive', 'allow', ?)`).run(ownerId);
    const chefTill = await api(baseUrl, '/api/purchasing/other', { method: 'POST', headers: K, body: { description: 'Soap', amount_minor: 4000, currency: 'KHR', paid_with: 'till' } });
    assertOrThrow(chefTill.status === 409 && chefTill.data.code === 'till_not_allowed', 'till refused without the cash permission');

    console.log('\n─── finding items ───');
    const several = await api(baseUrl, '/api/purchasing/items?q=e', { headers: K });
    assertOrThrow(several.data.items.length >= 2 && several.data.remembered === null, 'search lists matches');
    await api(baseUrl, '/api/purchasing/words', { method: 'POST', headers: K, body: { word: 'Beef', supply_id: beef.id } });
    const remembered = await api(baseUrl, '/api/purchasing/items?q=beef', { headers: K });
    assertEqualOrThrow(remembered.data.remembered.id, beef.id, '"beef" is remembered as Cambodian beef');
    const forManager = await api(baseUrl, '/api/purchasing/items?q=BEEF', { headers: M });
    assertEqualOrThrow(forManager.data.items[0].id, beef.id, 'everyone gets the shared memory first');

    const beefMince = createSupply(db, { name: 'Beef mince', baseUnit: 'kg', actorUserId: ownerId });
    const anyOrder = await api(baseUrl, '/api/purchasing/items?q=' + encodeURIComponent('beef cambodian'), { headers: M });
    assertOrThrow(anyOrder.data.items.length === 1 && anyOrder.data.items[0].id === beef.id && !anyOrder.data.partial, 'words in any order: "beef cambodian"');
    const hamburger = await api(baseUrl, '/api/purchasing/items?q=' + encodeURIComponent('hamburger beef'), { headers: M });
    assertOrThrow(hamburger.data.partial === true && hamburger.data.items.some((i: any) => i.id === beefMince.id) && hamburger.data.items.some((i: any) => i.id === beef.id), '"hamburger beef" offers all the beef');
    const remembersBut = await api(baseUrl, '/api/purchasing/items?q=beef', { headers: M });
    assertOrThrow(remembersBut.data.remembered.id === beef.id && remembersBut.data.items.some((i: any) => i.id === beefMince.id), 'a remembered word still lists the other choices');

    console.log('\n─── categories ───');
    await api(baseUrl, `/api/purchasing/items/${eggs.id}/category`, { method: 'PUT', headers: M, body: { category: 'Dairy & eggs' } });
    await api(baseUrl, `/api/purchasing/items/${beer.id}/category`, { method: 'PUT', headers: M, body: { category: 'Drinks' } });
    const cats = await api(baseUrl, '/api/purchasing/categories', { headers: K });
    assertEqualOrThrow(cats.data.categories.length, 2, 'categories listed');
    const sokha = (await api(baseUrl, '/api/purchasing/vendors', { method: 'POST', headers: M, body: { name: 'Sokha Drinks' } })).data.vendor;
    const added = await api(baseUrl, `/api/purchasing/vendors/${sokha.id}/items`, { method: 'POST', headers: M, body: { category: 'Drinks' } });
    assertEqualOrThrow(added.data.added, 1, 'a whole category is added to a vendor at once');

    console.log('\n─── helpers ───');
    assertEqualOrThrow(guessCurrency('40000'), 'KHR', '40000 is riel');
    assertEqualOrThrow(guessCurrency('15'), 'USD', '15 is dollars');
    assertEqualOrThrow(guessCurrency('2.50'), 'USD', 'decimals are dollars');
    assertEqualOrThrow(guessCurrency('5 dollar'), 'USD', '"dollar" is dollars');
    assertEqualOrThrow(guessCurrency('500 riel'), 'KHR', '"riel" is riel');
    assertEqualOrThrow(guessCurrency('12,000'), 'KHR', '12,000 is riel');
    assertEqualOrThrow(parseAmountMinor('$15', 'USD'), 1500, '$15 is 1500 cents');
    assertEqualOrThrow(parseAmountMinor('12,000', 'KHR'), 12000, '12,000 riel');
    assertEqualOrThrow(guessExpenseType('artist for Saturday'), 'music', 'artist is music');
    assertEqualOrThrow(guessExpenseType('fix the fridge'), 'repair', 'fix is repair');
    assertOrThrow(namesLookAlike('Sokha', 'Sokhaa') && !namesLookAlike('Sokha', 'Dara'), 'close names look alike, different ones do not');
    const split = lineCostsUsd([
      { supply: { unit_cost: 0 }, baseQty: 1, price: null, currency: null },
      { supply: { unit_cost: 0 }, baseQty: 3, price: null, currency: null },
    ], { amount: 800, currency: 'USD' }, 4000);
    assertOrThrow(split[0] === 2 && split[1] === 6, 'with no cost known, the bill is shared by amount');

    console.log('\n─── spoken or typed lines ───');
    const spokenBeef = parseSpokenLine('beef 2 kg 40,000');
    assertOrThrow(spokenBeef.name === 'beef' && spokenBeef.quantity === 2 && spokenBeef.unit === 'kg' && spokenBeef.priceMinor === 40000 && spokenBeef.currency === 'KHR', '"beef 2 kg 40,000" → beef, 2 kg, 40,000 riel');
    const iceLine = parseSpokenLine('ice 2 bags $2');
    assertOrThrow(iceLine.quantity === 2 && iceLine.unit === 'each' && iceLine.unitWord === 'bags' && iceLine.priceMinor === 200 && iceLine.currency === 'USD', '"ice 2 bags $2" → 2 bags, $2');
    const chicken = parseSpokenLine('chicken five kilo');
    assertOrThrow(chicken.name === 'chicken' && chicken.quantity === 5 && chicken.unit === 'kg' && chicken.priceMinor === null, 'number words: "five kilo" → 5 kg');
    assertEqualOrThrow(parseSpokenLine('beef two kilo forty thousand').priceMinor, 40000, '"forty thousand" → 40,000 riel');
    assertEqualOrThrow(parseSpokenLine('uh').name, '', 'filler only → nothing to add');
    const wifi = parseSpokenLine('wifi USB adapter, 15 dollars');
    assertOrThrow(wifi.name === 'wifi USB adapter' && wifi.priceMinor === 1500 && wifi.currency === 'USD' && wifi.quantity === null, 'Other: name and $15');
    assertEqualOrThrow(parseSpokenLine('Coca-Cola 2 cases').unit, 'pack', 'cases are packs');
    assertEqualOrThrow(splitSpoken('beef 2 kg 40,000 ... lime 50 pieces 5,000 ... ice 2 dollars').length, 3, 'pauses split the lines');
    assertEqualOrThrow(splitSpoken('chicken five kilo, uh, fish three').length, 3, 'commas split the lines but not 40,000');

    const km = parseSpokenLine('សាច់គោពីរគីឡូបួនម៉ឺនរៀល');
    assertOrThrow(km.name === 'សាច់គោ' && km.quantity === 2 && km.unit === 'kg' && km.priceMinor === 40000 && km.currency === 'KHR', 'Khmer without spaces: beef 2 kg 40,000 riel');
    const kmDigits = parseSpokenLine('ក្រូចឆ្មា ៥០ ដុំ ៥០០០ រៀល');
    assertOrThrow(kmDigits.quantity === 50 && kmDigits.unit === 'each' && kmDigits.priceMinor === 5000, 'Khmer digits and ដុំ (pieces)');
    assertEqualOrThrow(parseSpokenLine('ទឹកកក ២ ថង់ ២ ដុល្លារ').priceMinor, 200, 'ដុល្លារ is dollars');
    assertEqualOrThrow(parseSpokenLine('ស្ករ ពីរពាន់ប្រាំរយរៀល').priceMinor, 2500, 'ពីរពាន់ប្រាំរយ is 2,500');
    assertEqualOrThrow(parseSpokenLine('អឺ').name, '', 'Khmer filler is ignored');
    assertEqualOrThrow(splitSpoken('សាច់គោ ពីរ គីឡូ។ ក្រូចឆ្មា ៥០ ដុំ').length, 2, '។ splits Khmer lines');
    assertEqualOrThrow(JSON.stringify(splitSpoken('I need chicken, beef and shrimp')), JSON.stringify(['I need chicken', 'beef', 'shrimp']), '"chicken, beef and shrimp" → 3 lines');
    assertEqualOrThrow(parseSpokenLine('I need chicken').name, 'chicken', '"I need" is filler');
    assertEqualOrThrow(splitSpoken('beef 2 kilo and chicken 3 kilo').length, 2, '"and" between items splits');
    assertEqualOrThrow(splitSpoken('beef two thousand and five hundred riel').length, 1, '"and" inside a number does not split');
    assertEqualOrThrow(splitSpoken('សាច់មាន់ និង សាច់គោ').length, 2, 'និង splits Khmer items');

    console.log('\n─── list for the phone ───');
    const listed = (await api(baseUrl, '/api/purchasing/orders?status=received', { headers: K })).data.orders.find((o: any) => o.number === 'P-0001');
    assertOrThrow(listed.created_by_role === 'chef' && /Cambodian beef 3 kg/.test(listed.items_summary) && listed.usual_vendor_name === 'Chhay Market', 'list shows who (Kitchen), the items and the usual vendor');
    const saved = await api(baseUrl, '/api/purchasing/orders', { method: 'POST', headers: K, body: { lines: [{ supply_id: eggs.id, quantity: 12 }] } });
    const orderedNotSent = await api(baseUrl, `/api/purchasing/orders/${saved.data.order.id}/ordered`, { method: 'POST', headers: K, body: {} });
    assertOrThrow(orderedNotSent.data.order.status === 'ordered' && orderedNotSent.data.order.sent_at === null, 'Save order → Ordered, not sent yet');

    console.log('\n─── suggested order from sales ───');
    db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('c-food', 'FOOD', 1), ('c-drinks', 'DRINKS', 2)`).run();
    db.prepare(`INSERT INTO categories (id, name, sort_order, parent_id) VALUES ('c-burgers', 'Burgers', 1, 'c-food'), ('c-beer', 'Beer', 1, 'c-drinks')`).run();
    db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES ('p-burger', 'c-burgers', 'Burger', 6, 1, 1), ('p-angkor', 'c-beer', 'Angkor', 2, 1, 2), ('p-nothing', 'c-burgers', 'Fries', 2, 1, 3)`).run();
    db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES ('r-burger', 'p-burger', 1, 0), ('r-angkor', 'p-angkor', 1, 1)`).run();
    db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES ('ri-1', 'r-burger', ?, 150, 'g'), ('ri-2', 'r-burger', ?, 1, 'each'), ('ri-3', 'r-angkor', ?, 1, 'each')`).run(beef.id, eggs.id, beer.id);
    const sell = (product: string, qty: number, when: string, opts: { status?: string; voided?: boolean; orderStatus?: string } = {}) => {
      const num = `S-${Math.random().toString(36).slice(2, 9)}`;
      db.prepare(`INSERT INTO orders (order_number, type, status, subtotal, total, created_at, updated_at) VALUES (?, 'dine_in', ?, 0, 0, datetime('now', ?), datetime('now', ?))`).run(num, opts.orderStatus ?? 'completed', when, when);
      const orderId = db.prepare('SELECT id FROM orders WHERE order_number = ?').get(num).id;
      db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, tax_amount, total, status, created_at, updated_at, voided_at)
        VALUES (?, ?, ?, 1, ?, 1, 0, 1, ?, datetime('now', ?), datetime('now', ?), ?)`).run(orderId, product, product, qty, opts.status ?? 'served', when, when, opts.voided ? now() : null);
    };
    sell('p-burger', 20, '-2 days'); sell('p-burger', 15, '-4 days'); sell('p-angkor', 70, '-3 days'); sell('p-nothing', 35, '-3 days');
    sell('p-burger', 100, '-3 days', { status: 'cancelled' }); sell('p-burger', 100, '-3 days', { voided: true });
    sell('p-burger', 100, '-3 days', { orderStatus: 'cancelled' }); sell('p-burger', 100, '+0 seconds'); sell('p-burger', 100, '-20 days');
    const sBeforeStock = [stock(db, beef.id), stock(db, eggs.id)];
    const sug = await api(baseUrl, '/api/purchasing/suggestions?days=7&cover=2', { headers: K });
    assertEqualOrThrow(sug.status, 200, 'kitchen can see suggestions');
    const sBeef = sug.data.items.find((i: any) => i.supply_id === beef.id);
    // 35 burgers × 150 g = 5.25 kg in 7 days → 0.75 kg a day → 1.5 kg for 2 days
    assertOrThrow(sBeef && sBeef.per_day === 0.75 && sBeef.suggested === 1.5 && sBeef.order_unit === "kg", "beef from Draft burgers: 0.75 kg a day, 1.5 kg for 2 days");
    assertOrThrow(sBeef.estimate === true && sBeef.area === 'kitchen', 'Draft recipe → marked estimate; burgers are kitchen');
    const sEggs = sug.data.items.find((i: any) => i.supply_id === eggs.id);
    assertEqualOrThrow(sEggs.suggested, 10, '35 eggs in 7 days → 5 a day → 10 for 2 days');
    const sBeer = sug.data.items.find((i: any) => i.supply_id === beer.id);
    assertOrThrow(sBeer.area === 'bar' && sBeer.estimate === false && sBeer.suggested === 20, 'Angkor: bar, approved recipe, 70/7×2 = 20');
    assertOrThrow(sug.data.units_sold === 140 && sug.data.units_with_recipe === 105 && sug.data.coverage_percent === 75, 'cancelled, voided, today and old sales are left out; Fries has no recipe (75% covered)');
    const kitchenOnly = await api(baseUrl, '/api/purchasing/suggestions?area=kitchen', { headers: K });
    assertOrThrow(!kitchenOnly.data.items.some((i: any) => i.supply_id === beer.id), 'kitchen filter hides bar items');
    assertOrThrow(stock(db, beef.id) === sBeforeStock[0] && stock(db, eggs.id) === sBeforeStock[1], 'suggestions never change stock');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/suggestions', { headers: C })).status, 403, 'cashier cannot see suggestions');

    console.log('\n─── AI reads what was said ───');
    delete process.env.GOOGLE_AI_API_KEY;
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: K })).data.ai, false, 'no key → phone uses the rules');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/understand', { method: 'POST', headers: K, body: { text: 'beef' } })).status, 503, 'no key → 503, phone falls back');
    process.env.GOOGLE_AI_API_KEY = 'test-key';
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/me', { headers: K })).data.ai, true, 'key set → phone uses AI');
    const shrimp = createSupply(db, { name: 'Shrimp', nameKm: 'បង្គា', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    const chickenMeat = createSupply(db, { name: 'Chicken meat', baseUnit: 'kg', stockQuantity: 0, actorUserId: ownerId });
    let sentPrompt = '';
    const fakeAi = (answer: unknown) => (async (_url: string, init: any) => {
      sentPrompt = JSON.parse(init.body).contents[0].parts[0].text;
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) };
    }) as any;
    const numberOf = (id: string) => {
      const listing = sentPrompt.split('Inventory (number | English | Khmer | unit):\n')[1].split('\n\n')[0].split('\n');
      return listing.findIndex((l: string) => l.includes(db.prepare('SELECT name FROM supplies WHERE id = ?').get(id).name)) + 1;
    };
    // first call only to learn the numbers the prompt gave each item
    await understandSpoken(db, { text: 'x', userId: 'chef-1' }, fakeAi({ lines: [] }));
    const nChicken = numberOf(chickenMeat.id); const nShrimp = numberOf(shrimp.id); const nBeef = numberOf(beef.id);
    const aiOut = await understandSpoken(db, { text: 'I need chicken beef and shrimp two kilo each', userId: 'chef-1' }, fakeAi({ lines: [
      { said: 'chicken', name: 'chicken', item: nChicken, quantity: 2, unit: 'kg' },
      { said: 'beef', name: 'beef', item: 0, choices: [nBeef, 9999], quantity: 2, unit: 'kilo' },
      { said: 'shrimp', name: 'shrimp', item: nShrimp, quantity: 2, unit: 'kg', price: 5, currency: 'USD' },
      { said: 'lemongrass', name: 'Lemongrass', item: 0, choices: [] },
      { said: 'uh', name: '', item: 0 },
    ] }));
    assertEqualOrThrow(aiOut.lines.length, 4, 'chicken, beef, shrimp and a new item; empty filler line dropped');
    assertOrThrow(aiOut.lines[0].item.id === chickenMeat.id && aiOut.lines[0].quantity === 2 && aiOut.lines[0].unit === 'kg', 'chicken matched, 2 kg');
    assertOrThrow(aiOut.lines[1].item.id === beef.id && aiOut.lines[1].unit === 'kg', 'one real choice → matched; unknown number dropped; "kilo" → kg');
    assertEqualOrThrow(aiOut.lines[2].price_minor, null, 'prices ignored on an order');
    assertOrThrow(aiOut.lines[3].item === null && aiOut.lines[3].name === 'Lemongrass', 'not in inventory → new item by name');
    assertOrThrow(sentPrompt.includes('បង្គា') && sentPrompt.includes('Ignore prices.'), 'prompt carries Khmer names and the order rule');
    const aiMarket = await understandSpoken(db, { text: 'shrimp 2 kilo 40000 riel', withPrice: true, userId: 'chef-1' }, fakeAi({ lines: [
      { said: 'shrimp', name: 'shrimp', item: nShrimp, quantity: 2, unit: 'kg', price: 40000, currency: 'KHR' },
    ] }));
    assertOrThrow(aiMarket.lines[0].price_minor === 40000 && aiMarket.lines[0].currency === 'KHR', 'market: 40,000 riel kept');
    assertOrThrow(buildPrompt('x', [], [{ word: 'beef', name: 'Cambodian beef' }], false).includes('"beef" → Cambodian beef'), 'remembered words go to the AI');
    let aiFailed = false;
    try { await understandSpoken(db, { text: 'beef', userId: 'chef-1' }, (async () => ({ ok: false, status: 500 })) as any); } catch { aiFailed = true; }
    assertOrThrow(aiFailed, 'AI error → error, phone falls back to the rules');
    delete process.env.GOOGLE_AI_API_KEY;

    console.log('\n─── nothing else changed ───');
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'purchase_%' ORDER BY name`).all().map((t: any) => t.name);
    assertOrThrow(['purchase_order_lines', 'purchase_orders', 'purchase_receipts', 'purchase_vendor_links', 'purchase_word_memory'].every((n) => tables.includes(n)), 'new tables exist next to purchase_receipts');
  } finally {
    server.close();
    closeDatabase();
  }
  console.log('\nAll purchasing checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
