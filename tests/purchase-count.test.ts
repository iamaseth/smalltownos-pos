/**
 * BackStreet stock counts on the phone: which items are bar or kitchen (from recipes), On hand,
 * today's spot check (5 random, the same all day, no expected numbers shown), and saving counts
 * (a stock 'count' movement with who and when; the difference comes back after saving).
 * Run: node tests/run-electron-node-test.cjs tests/purchase-count.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-purchase-count-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const jwt = require('jsonwebtoken');
const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { purchasingRoutes } = require('../main/routes/purchasing');
const { getJWTSecret } = require('../main/routes/auth');
const { createSupply } = require('../main/services/supplies');

function seedRoleUser(db: any, id: string, role: string): Record<string, string> {
  db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, ?, ?)`)
    .run(id, id, `${id}@test.local`, role, now(), now());
  return { Authorization: `Bearer ${jwt.sign({ userId: id, email: `${id}@test.local`, role }, getJWTSecret(), { expiresIn: '1h' })}` };
}

async function main(): Promise<void> {
  console.log('Purchase counts');
  const db = initTestDb();
  const { userId: ownerId } = seedOwnerUser(db);
  const M = seedRoleUser(db, 'mgr-1', 'manager');
  const B = seedRoleUser(db, 'srv-bar', 'server');
  const S = seedRoleUser(db, 'srv-other', 'server');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by) VALUES ('srv-bar', 'purchasing.order', 'allow', ?)`).run(ownerId);

  const items: Record<string, any> = {};
  const add = (name: string, unit: string, stock: number, pack?: number) => {
    items[name] = createSupply(db, { name, baseUnit: unit, stockQuantity: stock, actorUserId: ownerId });
    if (pack) db.prepare('UPDATE supplies SET pack_size = ? WHERE id = ?').run(pack, items[name].id);
  };
  add('Angkor can', 'each', 40); add('Coke', 'each', 10); add('7-Up', 'each', 8); add('Soda water', 'each', 24);
  add('Jameson', 'ml', 1400, 700); add('House red', 'ml', 3000, 750); add('Beef', 'kg', 5);
  db.prepare(`INSERT INTO categories (id, name, sort_order) VALUES ('c-food', 'FOOD', 1), ('c-drinks', 'DRINKS', 2)`).run();
  const products: Array<[string, string, string]> = [
    ['p-angkor', 'c-drinks', 'Angkor can'], ['p-coke', 'c-drinks', 'Coke'], ['p-7up', 'c-drinks', '7-Up'], ['p-soda', 'c-drinks', 'Soda water'],
    ['p-jameson', 'c-drinks', 'Jameson'], ['p-red', 'c-drinks', 'House red'], ['p-burger', 'c-food', 'Beef'],
  ];
  for (const [pid, cat, supply] of products) {
    db.prepare(`INSERT INTO products (id, category_id, name, price, is_active, sort_order) VALUES (?, ?, ?, 2, 1, 1)`).run(pid, cat, pid);
    db.prepare(`INSERT INTO recipes (id, product_id, yield_quantity, is_active) VALUES (?, ?, 1, 1)`).run(`r-${pid}`, pid);
    db.prepare(`INSERT INTO recipe_items (id, recipe_id, supply_id, quantity, unit) VALUES (?, ?, ?, 1, 'each')`).run(`ri-${pid}`, `r-${pid}`, items[supply].id);
  }
  db.prepare(`UPDATE supplies SET low_stock_threshold = 12 WHERE id = ?`).run(items['Coke'].id);
  db.prepare(`INSERT INTO settings (key, value) VALUES ('purchase_list_people', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ 'srv-bar': 'bar' }));

  const app = createApp({ '/api/purchasing': purchasingRoutes });
  const { baseUrl, server } = await startServer(app);
  try {
    console.log('\n─── who and what ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count/on-hand', { headers: S })).status, 403, 'without Purchasing: no access');
    const hand = (await api(baseUrl, '/api/purchasing/count/on-hand', { headers: B })).data;
    const names = hand.items.map((i: any) => i.name);
    assertOrThrow(names.length === 6 && !names.includes('Beef'), 'bar: the 6 drink items, not the kitchen’s beef');
    assertEqualOrThrow(hand.items[0].name, 'Coke', 'low items first (Coke 10, minimum 12)');
    assertOrThrow(hand.items[0].low === true && hand.items.find((i: any) => i.name === 'Jameson').on_hand === 2 && hand.items.find((i: any) => i.name === 'Jameson').unit_label === 'bottles', 'Jameson in bottles: 1400 ml = 2 bottles');
    assertEqualOrThrow(hand.counted_ever, false, 'never counted yet');
    const kitchen = (await api(baseUrl, '/api/purchasing/count/on-hand?area=kitchen', { headers: M })).data;
    assertOrThrow(kitchen.items.length === 1 && kitchen.items[0].name === 'Beef', 'manager can look at the kitchen too');

    console.log('\n─── spot check ───');
    const spot = (await api(baseUrl, '/api/purchasing/count/spot', { headers: B })).data;
    assertEqualOrThrow(spot.items.length, 5, '5 items');
    assertOrThrow(spot.items.every((i: any) => i.on_hand === undefined), 'no expected numbers shown');
    const again = (await api(baseUrl, '/api/purchasing/count/spot', { headers: B })).data;
    assertEqualOrThrow(again.items.map((i: any) => i.supply_id).join(), spot.items.map((i: any) => i.supply_id).join(), 'the same 5 all day');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count', { method: 'POST', headers: B, body: { kind: 'spot', counts: [{ supply_id: items['Beef'].id, quantity: 1 }] } })).status, 400, 'cannot count a kitchen item on the bar list');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count', { method: 'POST', headers: B, body: { kind: 'spot', counts: [{ supply_id: items['Coke'].id, quantity: -1 }] } })).status, 400, 'no negative counts');
    const saved = (await api(baseUrl, '/api/purchasing/count', { method: 'POST', headers: B, body: { kind: 'spot', counts: [{ supply_id: items['Angkor can'].id, quantity: 36 }, { supply_id: items['Jameson'].id, quantity: 2 }] } })).data;
    const angkor = saved.results.find((r: any) => r.name === 'Angkor can');
    assertOrThrow(angkor.expected === 40 && angkor.counted === 36 && angkor.difference === -4, 'Angkor: expected 40, counted 36 → 4 missing');
    assertEqualOrThrow(saved.results.find((r: any) => r.name === 'Jameson').difference, 0, 'Jameson matches');
    assertEqualOrThrow(db.prepare('SELECT stock_quantity AS q FROM supplies WHERE id = ?').get(items['Angkor can'].id).q, 36, 'stock is now 36');
    const mv = db.prepare(`SELECT movement_type, actor_user_id, reason FROM supply_movements WHERE supply_id = ? ORDER BY id DESC LIMIT 1`).get(items['Angkor can'].id);
    assertOrThrow(mv.movement_type === 'count' && mv.actor_user_id === 'srv-bar' && /Spot/.test(mv.reason), 'saved as a count, by who, marked spot check');

    console.log('\n─── full count ───');
    const full = (await api(baseUrl, '/api/purchasing/count', { method: 'POST', headers: B, body: { kind: 'full', counts: [{ supply_id: items['House red'].id, quantity: 3 }] } })).data;
    assertOrThrow(full.results[0].expected === 4 && full.results[0].difference === -1, 'house red in bottles: expected 4, counted 3');
    assertEqualOrThrow(db.prepare('SELECT stock_quantity AS q FROM supplies WHERE id = ?').get(items['House red'].id).q, 2250, '3 bottles = 2250 ml');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count/on-hand', { headers: B })).data.counted_ever, true, 'now counted');

    console.log('\n─── bottles and cases ───');
    db.prepare('UPDATE supplies SET pack_size = 24 WHERE id = ?').run(items['Angkor can'].id);
    let hand2 = (await api(baseUrl, '/api/purchasing/count/on-hand', { headers: B })).data.items;
    const ang = hand2.find((i: any) => i.name === 'Angkor can');
    assertOrThrow(ang.kind === 'case' && ang.unit_label === 'cases' && ang.on_hand === 1.5, 'Angkor counts in cases of 24: 36 cans = 1.5 cases');
    const bc = (await api(baseUrl, '/api/purchasing/count', { method: 'POST', headers: B, body: { kind: 'full', counts: [
      { supply_id: items['Angkor can'].id, full: 3, loose: 7, photo: 55 },
      { supply_id: items['Jameson'].id, full: 1, part: 0.5 },
    ] } })).data;
    assertEqualOrThrow(db.prepare('SELECT stock_quantity AS q FROM supplies WHERE id = ?').get(items['Angkor can'].id).q, 79, '3 cases + 7 loose = 79 cans');
    assertEqualOrThrow(db.prepare('SELECT stock_quantity AS q FROM supplies WHERE id = ?').get(items['Jameson'].id).q, 1050, '1 bottle + a half-open one = 1050 ml');
    assertOrThrow(bc.results.find((r: any) => r.name === 'Jameson').difference === -0.5, 'Jameson: expected 2 bottles, counted 1.5 → half a bottle missing');
    assertOrThrow(/photo #55/.test(db.prepare(`SELECT reason FROM supply_movements WHERE supply_id = ? ORDER BY id DESC LIMIT 1`).get(items['Angkor can'].id).reason), 'the photo is kept with the count');

    console.log('\n─── minimum / full and To order ───');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count/levels', { method: 'PUT', headers: B, body: { area: 'bar', supply_id: items['Coke'].id, min: 2, full: 6 } })).status, 403, 'bar staff cannot set levels');
    assertEqualOrThrow((await api(baseUrl, '/api/purchasing/count/levels', { method: 'PUT', headers: M, body: { area: 'bar', supply_id: items['Coke'].id, min: 6, full: 2 } })).status, 400, 'full must be more than the minimum');
    const sug = (await api(baseUrl, `/api/purchasing/count/suggest?area=bar&supply_id=${items['Coke'].id}`, { headers: M })).data;
    assertOrThrow(sug.min >= 1 && sug.full > sug.min, 'a suggestion: minimum and full');
    db.prepare(`INSERT INTO vendors (id, name, created_at, updated_at) VALUES ('v-cam', 'Cambrew', ?, ?)`).run(now(), now());
    for (const n of ['Coke', '7-Up', 'Angkor can']) db.prepare(`UPDATE supplies SET vendor_id = 'v-cam' WHERE id = ?`).run(items[n].id);
    await api(baseUrl, '/api/purchasing/count/levels', { method: 'PUT', headers: M, body: { area: 'bar', supply_id: items['Angkor can'].id, min: 3, full: 10 } });
    await api(baseUrl, '/api/purchasing/count/levels', { method: 'PUT', headers: M, body: { area: 'bar', supply_id: items['7-Up'].id, min: 2, full: 20 } });
    let plan = (await api(baseUrl, '/api/purchasing/count/to-order', { headers: B })).data;
    assertOrThrow(!plan.needs_count && plan.groups.length === 0, 'Angkor 3.3 cases (above 3), 7-Up 8 (above 2): nothing to order');
    await api(baseUrl, '/api/purchasing/count/levels', { method: 'PUT', headers: M, body: { area: 'bar', supply_id: items['Coke'].id, min: 12, full: 30 } });
    plan = (await api(baseUrl, '/api/purchasing/count/to-order', { headers: B })).data;
    const cam = plan.groups[0];
    assertOrThrow(plan.groups.length === 1 && cam.vendor_name === 'Cambrew' && cam.low_names.join() === 'Coke', 'Coke 10 is at its minimum 12: Cambrew comes up');
    const q = (n: string) => cam.items.find((i: any) => i.name === n)?.quantity;
    assertOrThrow(q('Coke') === 20 && q('7-Up') === 12 && q('Angkor can') === 7, 'the whole Cambrew order is topped up to full: Coke 20, 7-Up 12, Angkor 7 cases');
    const made = await api(baseUrl, '/api/purchasing/count/make-order', { method: 'POST', headers: B, body: { vendor_id: 'v-cam' } });
    assertOrThrow(made.status === 201 && made.data.order.status === 'draft' && made.data.order.vendor_id === 'v-cam', 'Make order: a Cambrew order waits for the manager');
    const angLine = made.data.order.lines.find((l: any) => l.supply_id === items['Angkor can'].id);
    assertOrThrow(angLine.quantity === 7 && angLine.unit === 'pack', 'Angkor ordered as 7 cases');

    console.log('\n✅ Purchase count tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => { console.error(error); closeDatabase(); process.exit(1); });
