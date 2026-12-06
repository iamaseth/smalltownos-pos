/**
 * BackStreet: Item Sales Report for the accountant — GET /api/reports/item-sales.
 * Usage: node tests/run-electron-node-test.cjs tests/item-sales-report.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-item-sales-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb, createApp, startServer, seedOwnerUser, seedManagerUser, seedCategory, seedProduct,
  assert, assertEqual, getResults, closeDatabase,
} = require('./helpers/test-setup');
const { reportRoutes } = require('../main/routes/reports');
const { shareCents } = require('../main/services/item-sales-report');
const { upsertSettings } = require('../main/db');
const ExcelJS = require('exceljs');

async function call(baseUrl: string, url: string, headers: Record<string, string>) {
  const res = await fetch(`${baseUrl}${url}`, { headers });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, type, disposition: res.headers.get('content-disposition') || '', body: body as any };
}

async function main() {
  console.log('Integration Test: Item Sales Report');
  const db = initTestDb();
  upsertSettings({ timezone: 'Asia/Phnom_Penh', business_day_start_time: '06:00', business_name: 'BackStreet Riverside', currency: 'USD', country: 'KH' });
  const { authHeader } = seedOwnerUser(db);
  const manager = seedManagerUser(db);
  seedCategory(db, 'cat-beer', 'Draft & Bottles');
  seedCategory(db, 'cat-food', 'Breakfast');
  seedCategory(db, 'cat-whiskey', 'Whiskey');
  db.prepare('UPDATE categories SET sort_order = ? WHERE id = ?').run(1, 'cat-beer');
  db.prepare('UPDATE categories SET sort_order = ? WHERE id = ?').run(2, 'cat-food');
  db.prepare('UPDATE categories SET sort_order = ? WHERE id = ?').run(3, 'cat-whiskey');
  seedProduct(db, 'p-draft', 'cat-beer', 'Cambodia Draft', 1);
  seedProduct(db, 'p-tower', 'cat-beer', 'Cambodia Tower', 16);
  seedProduct(db, 'p-guinness', 'cat-beer', 'Guinness', 5);
  seedProduct(db, 'p-amer', 'cat-food', 'American Breakfast', 5.5);
  seedProduct(db, 'p-jack', 'cat-whiskey', 'Jack Daniels', 5);
  // Extras: "Extra Drinks" group with Extra Coke (sold) and Extra Sprite (not sold).
  db.prepare("INSERT INTO addon_groups (id, name, sort_order) VALUES ('g-drinks', 'Extra Drinks', 1)").run();
  db.prepare("INSERT INTO addons (id, addon_group_id, name, price, sort_order) VALUES ('a-coke', 'g-drinks', 'Extra Coke', 1, 1)").run();
  db.prepare("INSERT INTO addons (id, addon_group_id, name, price, sort_order) VALUES ('a-sprite', 'g-drinks', 'Extra Sprite', 1, 2)").run();
  function addExtra(itemId: number, addonId: string | null, name: string, price: number, qty = 1) {
    db.prepare(`INSERT INTO order_item_addons (order_item_id, addon_id, addon_name, price, quantity, created_at)
      VALUES (?, ?, ?, ?, ?, '2026-10-10 12:00:00')`).run(itemId, addonId, name, price, qty);
  }
  db.prepare('UPDATE products SET cost = ? WHERE id = ?').run(0.4, 'p-draft');

  let n = 0;
  // Phnom Penh is UTC+7; business day 2026-10-09 runs 2026-10-08 23:00Z .. 2026-10-09 23:00Z.
  function bill(paidAtUtc: string, billDiscount: number, items: Array<[string, string, number, number, number?, string?]>, split?: { group: string; lines: Array<[number, number, number]> }): number[] {
    n += 1;
    const total = items.reduce((s, i) => s + i[3], 0) - billDiscount;
    db.prepare(`INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at, completed_at)
      VALUES (?, 'owner-test-001', 'dine_in', 'completed', ?, ?, ?, ?, ?)`).run(`O-${n}`, total, total, paidAtUtc, paidAtUtc, paidAtUtc);
    const orderId = Number((db.prepare('SELECT id FROM orders WHERE order_number = ?').get(`O-${n}`) as any).id);
    const ids: number[] = [];
    for (const [pid, name, qty, net, disc = 0, status = 'served'] of items) {
      const r = db.prepare(`INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, subtotal, discount_amount, tax_amount, total, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(orderId, pid, name, qty, (net + disc) / qty, net, disc, net, status, paidAtUtc, paidAtUtc);
      ids.push(Number(r.lastInsertRowid));
    }
    if (!split) {
      db.prepare(`INSERT INTO bills (bill_number, order_id, subtotal, discount_amount, total, paid_amount, balance, payment_status, paid_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'paid', ?, ?, ?)`).run(`B-${n}`, orderId, total + billDiscount, billDiscount, total, total, paidAtUtc, paidAtUtc, paidAtUtc);
      return ids;
    }
    split.lines.forEach(([lineIdx, qty, shareOf], k) => {
      const r = db.prepare(`INSERT INTO bills (bill_number, order_id, subtotal, discount_amount, total, paid_amount, balance, payment_status, paid_at, split_group_id, created_at, updated_at)
        VALUES (?, ?, 0, 0, 0, 0, 0, 'paid', ?, ?, ?, ?)`).run(`B-${n}-${k}`, orderId, paidAtUtc, split.group, paidAtUtc, paidAtUtc);
      db.prepare('INSERT INTO bill_items (bill_id, order_item_id, quantity, share_of) VALUES (?, ?, ?, ?)').run(Number(r.lastInsertRowid), ids[lineIdx], qty, shareOf);
    });
    return ids;
  }

  // Day 1 (Oct 9): 10 draft $10 + tower $16, bill discount $2.60 shared 10:16 -> 1.00 / 1.60
  bill('2026-10-09 05:00:00', 2.6, [['p-draft', 'Cambodia Draft', 10, 10], ['p-tower', 'Cambodia Tower', 1, 16]]);
  // Day 1: breakfast made Free (item discount = full price), plus a voided draft that must not count
  bill('2026-10-09 10:00:00', 0, [['p-amer', 'American Breakfast', 1, 0, 5.5], ['p-draft', 'Cambodia Draft', 3, 3, 0, 'voided']]);
  // 05:30 local on Oct 10 is still business day Oct 9 (Oct 9 22:30Z)
  bill('2026-10-09 22:30:00', 0, [['p-draft', 'Cambodia Draft', 2, 2]]);
  // Day 2 (Oct 10): 06:30 local = Oct 9 23:30Z -> business day Oct 10; item discount 0.50
  bill('2026-10-09 23:30:00', 0, [['p-draft', 'Cambodia Draft', 4, 3.5, 0.5]]);
  // Day 2: a tower split in half over two bills (each pays 1/2)
  bill('2026-10-10 12:00:00', 0, [['p-tower', 'Cambodia Tower', 1, 16]], { group: 'g1', lines: [[0, 1, 2], [0, 1, 2]] });
  // Day 2: 2 Jack & Coke ($5 + Extra Coke $1 each = $12), bill discount $1.20 shared 10:2 -> 1.00 / 0.20
  addExtra(bill('2026-10-10 13:00:00', 1.2, [['p-jack', 'Jack Daniels', 2, 12]])[0], 'a-coke', 'Extra Coke', 1);
  // Day 2: 1 Jack with 2 Extra Coke ($7), 50% item discount $3.50 shared 5:2 -> 2.50 / 1.00
  addExtra(bill('2026-10-10 14:00:00', 0, [['p-jack', 'Jack Daniels', 1, 3.5, 3.5]])[0], 'a-coke', 'Extra Coke', 1, 2);
  // Day 2: 1 Jack with an extra that is no longer on the menu (addon_id NULL) -> "Other extras"
  addExtra(bill('2026-10-10 15:00:00', 0, [['p-jack', 'Jack Daniels', 1, 5.5]])[0], null, 'Extra Lime', 0.5);
  // Outside the range (Oct 12) and an unpaid bill are ignored
  bill('2026-10-12 03:00:00', 0, [['p-draft', 'Cambodia Draft', 50, 50]]);

  const app = createApp({ '/api/reports': reportRoutes });
  const { baseUrl, server } = await startServer(app);
  const A = authHeader;
  try {
    console.log('\n1. Numbers');
    const r = await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-10-10', A);
    assertEqual(r.status, 200, 'owner can open the report');
    const rep = r.body;
    assertEqual(rep.days.join(','), '2026-10-09,2026-10-10', 'one column per business day');
    assertEqual(rep.categories.map((c: any) => c.name).join(','), 'Draft & Bottles,Breakfast,Whiskey', 'categories in menu order');
    const row = (name: string) => rep.categories.flatMap((c: any) => c.rows).find((x: any) => x.item === name);
    const draft = row('Cambodia Draft');
    assertEqual(draft.quantities.join(','), '12,4', 'draft: 12 on day 1 (incl. 05:30 next morning), 4 on day 2; voided and out-of-range left out');
    assertEqual(draft.totalSales, 16, 'draft total sales before discounts: 10 + 2 + 4');
    assertEqual(draft.discount, 0.5, 'draft item discount');
    assertEqual(draft.billDiscount, 1, 'draft share of the $2.60 bill discount (10 of 26)');
    assertEqual(draft.price, 14.5, 'price = total sales - discount - bill discount');
    assertEqual(draft.cost, 6.4, 'cost = product cost x quantity (0.40 x 16)');
    const tower = row('Cambodia Tower');
    assertEqual(tower.quantities.join(','), '1,1', 'tower: 1 on day 1, two half-shares of a split bill on day 2');
    assertEqual(tower.totalSales, 32, 'tower total sales');
    assertEqual(tower.billDiscount, 1.6, 'tower share of the bill discount');
    const amer = row('American Breakfast');
    assertEqual([amer.quantity, amer.totalSales, amer.discount, amer.price].join(','), '1,5.5,5.5,0', 'a Free item counts, with its full value as Discount');
    const g = row('Guinness');
    assert(g && g.quantity === 0 && g.totalSales === 0, 'items with no sales are listed with zeros');
    assertEqual(rep.categories[0].totalSales, 48, 'category total = sum of its Total Sales');
    assertEqual(rep.itemTotals.billDiscount, 3.6, 'item bill discounts: 2.60 + Jack 1.00');

    console.log('\n1b. Extras');
    const jack = row('Jack Daniels');
    assertEqual(jack.quantities.join(','), '0,4', 'Jack counted alone: 4 on day 2');
    assertEqual(jack.totalSales, 20, 'Jack total sales without the Coke: 4 x $5');
    assertEqual(jack.discount, 2.5, 'Jack share of the 50% item discount (5 of 7)');
    assertEqual(jack.billDiscount, 1, 'Jack share of the $1.20 bill discount (10 of 12)');
    assertEqual(jack.price, 16.5, 'Jack price');
    assertEqual(rep.extras.map((g: any) => g.name).join(','), 'Extra Drinks,Other extras', 'extras grouped by add-on group, gone extras last');
    const extra = (name: string) => rep.extras.flatMap((g: any) => g.rows).find((x: any) => x.item === name);
    const coke = extra('Extra Coke');
    assertEqual(coke.quantities.join(','), '0,4', 'Extra Coke: 2 x 1 + 1 x 2 = 4');
    assertEqual([coke.totalSales, coke.discount, coke.billDiscount, coke.price].join(','), '4,1,0.2,2.8', 'Extra Coke sales, its share of the item discount and of the bill discount');
    const sprite = extra('Extra Sprite');
    assert(sprite && sprite.quantity === 0 && sprite.totalSales === 0, 'extras with no sales are listed with zeros');
    assertEqual(extra('Extra Lime').totalSales, 0.5, 'an extra no longer on the menu still counts');
    assertEqual(rep.extrasTotals.totalSales, 4.5, 'extras total');
    assertEqual(rep.itemTotals.totalSales, 73.5, 'items total: 16 + 32 + 5.5 + 20');
    assertEqual(rep.totals.totalSales, 78, 'grand total = items + extras');
    assertEqual(rep.totals.billDiscount, 3.8, 'bill discounts add up to the bills exactly (2.60 + 1.20)');
    assertEqual(rep.totals.price, 64.7, 'grand price = what the bills charged: 44.90 + 10.80 + 3.50 + 5.50');


    console.log('\n2. Files');
    const x = await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-10-10&format=xlsx', A);
    assertEqual(x.status, 200, 'Excel file downloads');
    assert(x.disposition.includes('Item_Sales_Report_October_9_2026_-_October_10_2026.xlsx'), `named like the old report (${x.disposition})`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body);
    const ws = wb.worksheets[0];
    assertEqual(ws.getCell('B2').value, 'Item Sales Report Outlet Name: BackStreet Riverside', 'outlet name line');
    assertEqual(ws.getCell('B3').value, 'Date From: 2026-10-09 06:00:00', 'date from line');
    assertEqual(ws.getCell('B4').value, 'Date To: 2026-10-11 05:59:59', 'date to line covers the last business day until 05:59 next morning');
    const head = (ws.getRow(8).values as any[]).slice(2);
    assertEqual(head.join('|'), 'Category|Item Name|9 Oct|10 Oct|Price|Discount|Bill Discount|Cost|Total Sales|Category Total', 'same columns as the accountant\'s sample');
    assertEqual(ws.getCell('B9').value, 'Draft & Bottles', 'category on its first row');
    assertEqual(ws.getCell('C9').value, 'Cambodia Draft', 'item name');
    assertEqual(ws.getCell('K9').value, 48, 'category total on the first row');
    const cellsOf = (rowNo: number) => (ws.getRow(rowNo).values as any[]).slice(2);
    let extrasTitle = 0;
    let grandRow = 0;
    ws.eachRow((rowObj: any, rowNo: number) => {
      if (rowObj.getCell(2).value === 'Extras Sales Report') extrasTitle = rowNo;
      if (rowObj.getCell(2).value === 'Total (items + extras)') grandRow = rowNo;
    });
    assert(extrasTitle > 9, 'Excel has an Extras section below the items');
    assertEqual(cellsOf(extrasTitle + 1).join('|'), 'Extras Group|Extra Name|9 Oct|10 Oct|Price|Discount|Bill Discount|Cost|Total Sales|Group Total', 'extras columns');
    assertEqual(cellsOf(extrasTitle + 2).slice(0, 2).join('|'), 'Extra Drinks|Extra Coke', 'first extra row');
    assertEqual(ws.getCell(`J${grandRow}`).value, 78, 'grand total row in Excel');
    const c = await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-10-10&format=csv', A);
    const text = c.body.toString('utf8');
    assert(text.includes('Category,Item Name,9 Oct,10 Oct,Price,Discount,Bill Discount,Cost,Total Sales,Category Total'), 'CSV has the same columns');
    assert(text.includes('Draft & Bottles,Cambodia Draft,12,4,14.5,0.5,1,6.4,16,48'), 'CSV row matches');
    assert(text.includes('Items total,'), 'CSV items total');
    assert(text.includes('Extra Drinks,Extra Coke,0,4,2.8,1,0.2,0,4,4'), 'CSV extras row');
    assert(text.includes('Total (items + extras),,14,14,64.7,9.5,3.8,6.4,78,78'), 'CSV grand total: same money as the bills');

    console.log('\n2b. Tiny extras on a split bill never add value');
    // Codex P2: a $0 item with two $0.01 extras ($0.02), split equally over two bills: $0.01 each.
    seedProduct(db, 'p-water', 'cat-whiskey', 'Tap Water', 0);
    db.prepare("INSERT INTO addons (id, addon_group_id, name, price, sort_order) VALUES ('a-lemon', 'g-drinks', 'Lemon Slice', 0.01, 3)").run();
    db.prepare("INSERT INTO addons (id, addon_group_id, name, price, sort_order) VALUES ('a-ice', 'g-drinks', 'Ice Cup', 0.01, 4)").run();
    const [waterId] = bill('2026-10-10 16:00:00', 0, [['p-water', 'Tap Water', 1, 0.02]],
      { group: 'SPLIT-W', lines: [[0, 1, 2], [0, 1, 2]] });
    addExtra(waterId, 'a-lemon', 'Lemon Slice', 0.01);
    addExtra(waterId, 'a-ice', 'Ice Cup', 0.01);
    const rep2 = (await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-10-10', A)).body;
    const allRows = [...rep2.categories, ...rep2.extras].flatMap((g: any) => g.rows);
    const waterSales = ['Tap Water', 'Lemon Slice', 'Ice Cup'].reduce((s2, n2) => s2 + (allRows.find((x: any) => x.item === n2)?.totalSales || 0), 0);
    assertEqual(Math.round(waterSales * 100) / 100, 0.02, 'item + extras = $0.02, what the two halves charged (not $0.04)');
    assertEqual(rep2.totals.totalSales, 78.02, 'grand total grows by exactly $0.02');

    console.log('\n3. Checks');
    assertEqual((await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-10-10', manager.authHeader)).status, 403, 'managers cannot export (owner only, like the daily export)');
    assertEqual((await call(baseUrl, '/api/reports/item-sales?from=2026-10-10&to=2026-10-09', A)).status, 400, 'end before start is refused');
    assertEqual((await call(baseUrl, '/api/reports/item-sales?from=2026-01-01&to=2026-06-01', A)).status, 400, 'more than 62 days is refused');
    assertEqual((await call(baseUrl, '/api/reports/item-sales?from=2026-10-09&to=2026-11-30', A)).status, 200, 'Oct 9 - Nov 30 (53 days) works in one go');
    assertEqual(shareCents(100, [1, 1, 1]).join(','), '34,33,33', 'shared cents always add up');
  } finally {
    server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
  const { passed, failed } = getResults();
  console.log(`item-sales-report: ${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
