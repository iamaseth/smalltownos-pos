/**
 * BackStreet: one open order per table (audit Gaps C and B, December 2026).
 * - A second new order on a table that already has an open one is refused (409
 *   table_has_open_order, with the open order's id) so the POS adds the items to it.
 * - A table with an open order can't be set to Available, Cleaning or Reserved.
 * - Takeaway, tabs and other tables are not affected; once paid, the table takes a new order.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/one-order-per-table.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-one-order-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};
const { initTestDb, createApp, startServer, seedOwnerUser, seedCategory, seedProduct, seedTable, api, assertOrThrow, assertEqualOrThrow } = require('./helpers/test-setup');
const { tableRoutes } = require('../main/routes/tables');
const { orderRoutes } = require('../main/routes/orders');

async function main() {
  console.log('One open order per table');
  console.log('='.repeat(50));
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/tables': tableRoutes, '/api/orders': orderRoutes });
  const { server, baseUrl } = await startServer(app);
  try {
    seedCategory(db, 'cat-a', 'Drinks');
    seedProduct(db, 'p-beer', 'cat-a', 'Angkor Draft', 1.5);
    seedTable(db, 'tbl-f11', 11, 4);
    seedTable(db, 'tbl-f4', 4, 4);
    const post = (body: unknown) => api(baseUrl, '/api/orders', { method: 'POST', headers: authHeader, body: JSON.stringify(body) });
    const openOn = (tableId: string) => (db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE table_id = ? AND status NOT IN ('completed','cancelled')`).get(tableId) as { n: number }).n;

    const first = await post({ type: 'dine_in', table_id: 'tbl-f11', items: [{ product_id: 'p-beer', quantity: 2 }] });
    assertEqualOrThrow(first.status, 201, 'first order on F11 is accepted');
    const second = await post({ type: 'dine_in', table_id: 'tbl-f11', items: [{ product_id: 'p-beer', quantity: 1 }] });
    assertEqualOrThrow(second.status, 409, 'a second new order on F11 is refused');
    assertEqualOrThrow(second.data.code, 'table_has_open_order', 'the refusal says the table has an open order');
    assertEqualOrThrow(Number(second.data.order_id), Number(first.data.order.id), 'the refusal names the open order, so the POS can add to it');
    assertOrThrow(/already has an open order/.test(second.data.error), `the message explains it (${second.data.error})`);
    assertEqualOrThrow(openOn('tbl-f11'), 1, 'F11 still has exactly one open order');

    const added = await api(baseUrl, `/api/orders/${first.data.order.id}/items`, { method: 'POST', headers: authHeader, body: JSON.stringify({ items: [{ product_id: 'p-beer', quantity: 1 }] }) });
    assertOrThrow(added.status === 200 || added.status === 201, `adding the items to the open order works (${added.status})`);

    const takeaway = await post({ type: 'takeaway', items: [{ product_id: 'p-beer', quantity: 1 }] });
    assertEqualOrThrow(takeaway.status, 201, 'To Go orders are not affected');
    const tab = await post({ type: 'dine_in', tab_name: 'F11 – Mike', items: [{ product_id: 'p-beer', quantity: 1 }] });
    assertEqualOrThrow(tab.status, 201, 'a named tab for a second group at the table still works');
    const other = await post({ type: 'dine_in', table_id: 'tbl-f4', items: [{ product_id: 'p-beer', quantity: 1 }] });
    assertEqualOrThrow(other.status, 201, 'other tables are not affected');

    for (const status of ['available', 'cleaning', 'reserved']) {
      const r = await api(baseUrl, '/api/tables/tbl-f4/status', { method: 'PATCH', headers: authHeader, body: JSON.stringify({ status }) });
      assertEqualOrThrow(r.status, 409, `F4 with an open order can't be set to ${status}`);
      assertEqualOrThrow(r.data.code, 'table_has_open_order', `the ${status} refusal says why`);
    }
    const f4 = db.prepare(`SELECT status FROM tables WHERE id = 'tbl-f4'`).get() as { status: string };
    assertEqualOrThrow(f4.status, 'occupied', 'F4 stays occupied');
    const occupied = await api(baseUrl, '/api/tables/tbl-f4/status', { method: 'PATCH', headers: authHeader, body: JSON.stringify({ status: 'occupied' }) });
    assertEqualOrThrow(occupied.status, 200, 'setting it occupied is still allowed');

    db.prepare(`UPDATE orders SET status = 'completed', completed_at = datetime('now') WHERE table_id = 'tbl-f11'`).run();
    db.prepare(`UPDATE tables SET status = 'available' WHERE id = 'tbl-f11'`).run();
    const next = await post({ type: 'dine_in', table_id: 'tbl-f11', items: [{ product_id: 'p-beer', quantity: 1 }] });
    assertEqualOrThrow(next.status, 201, 'after the table is paid, a new order on F11 is accepted');
    const free = await api(baseUrl, '/api/tables/tbl-f11/status', { method: 'PATCH', headers: authHeader, body: JSON.stringify({ status: 'cleaning' }) });
    assertEqualOrThrow(free.status, 409, 'and that new order keeps F11 from being set to cleaning');
    console.log('\nAll one-order-per-table checks passed');
  } finally {
    server.close();
  }
}
main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
