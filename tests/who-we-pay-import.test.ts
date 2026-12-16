/**
 * Payables → Who we pay → Import from a sheet: suppliers become vendors, bills and services go to
 * Who we pay, talent becomes acts in Events. Preview saves nothing; names already on the till are
 * never changed; one bad row stops the import.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/who-we-pay-import.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-who-we-pay-import-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const { initTestDb, createApp, startServer, seedOwnerUser, api, assertOrThrow, assertEqualOrThrow, closeDatabase, now } = require('./helpers/test-setup');
const { cleanPhone, cleanAccount, usualCents, targetOf, payeeKind } = require('../main/services/payee-import');

const HEAD = ['Name', 'Type', 'What for', 'Name on bank transfer', 'Bank account (from their invoice)', 'Phone (from their invoice)', 'How we pay', 'Usual amount', 'Seen', 'Check'];

async function main() {
  console.log('Section 1: reading the sheet cells');
  assertEqualOrThrow(cleanPhone('012 22 66 02 (Telegram)'), '012 22 66 02', 'phone without the note');
  assertEqualOrThrow(cleanPhone('see photo'), null, 'no phone in words');
  assertEqualOrThrow(cleanAccount('ABA 008 987 168 (name Long Vutha, handwritten)'), 'ABA 008 987 168', 'account without the note');
  assertEqualOrThrow(cleanAccount('Canadia Bank (account not shown)'), null, 'no account when not shown');
  assertEqualOrThrow(usualCents('$150.00'), 15000, '$150.00 → cents');
  assertEqualOrThrow(usualCents('$35–$140 a delivery'), null, 'a range is not a usual price');
  assertEqualOrThrow(targetOf('Supplier: drinks'), 'vendor', 'supplier → vendor');
  assertEqualOrThrow(targetOf('Supermarket'), 'vendor', 'supermarket → vendor');
  assertEqualOrThrow(targetOf('Talent and sound'), 'act', 'talent → act');
  assertEqualOrThrow(targetOf('Photographer'), 'act', 'photographer → act');
  assertEqualOrThrow(targetOf('Utility: water'), 'payee', 'water bill → Who we pay');
  assertEqualOrThrow(payeeKind('Utility: water', 'Phnom Penh Water'), 'water', 'water kind');
  assertEqualOrThrow(payeeKind('Internet', 'WiFi top-up'), 'internet', 'internet kind');
  assertEqualOrThrow(payeeKind('Service', 'Security company'), 'service', 'service kind');

  const db = initTestDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('telemetry_enabled', 'false', ?)").run(now());
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({});
  const { registerRoutes } = require('../main/routes/index');
  registerRoutes(app);
  const { baseUrl, server } = await startServer(app);
  try {
    // One vendor is already on the till, with a different phone.
    db.prepare(`INSERT INTO vendors (id, name, phone, is_active, created_at, updated_at) VALUES ('ven_lsh', 'LSH (LSH Supply)', '011 111 111', 1, ?, ?)`).run(now(), now());
    const table = [
      HEAD,
      ['LSH (LSH Supply)', 'Supplier: food', 'Cheese, bacon', '', '', '012 345 678', 'On credit', '$35–$140', '', 'Ask LSH for bank'],
      ['Cambodia beer (Leng Vutha)', 'Supplier: drinks', 'Draft', 'LENG VUTHA', 'ABA 008 987 168 (handwritten)', '', 'On credit, then ABA', '$150–$408.50', '', 'Check account'],
      ['L-Y market stall (Sam Ol Sum)', 'Supplier: market', 'Vegetables', 'SAM OL SUM', '', '012 22 66 02 (Telegram)', 'ABA', '$32–$42', '', ''],
      ['Phnom Penh Water (water bill)', 'Utility: water', 'Water bill', '', '', '', 'Monthly bill', '$27.50', '', 'Customer number'],
      ['Security company', 'Service', 'Security, monthly', '', '', '', 'Monthly, QR', 'Check the invoice', '', ''],
      ['George Clayton Richard (Clay George)', 'Talent and sound', 'Sound system', 'GEORGE CLAYTON RICHARD', 'ABA 000 199 167', '', 'ABA, weekly', '$50.00', '', ''],
      ['Vun Samply', 'Photographer', 'Photo shoots', 'VUN SAMPLY', '', '', 'ABA', '$40–$80', '', ''],
    ];

    console.log('Section 2: preview saves nothing');
    const pre = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table }, headers: authHeader });
    assertEqualOrThrow(pre.status, 200, `preview works (${JSON.stringify(pre.data).slice(0, 160)})`);
    assertEqualOrThrow(pre.data.dry_run, true, 'preview is the default');
    assertEqualOrThrow(pre.data.errors.length, 0, 'no problems');
    assertEqualOrThrow(pre.data.to_create.length, 6, 'six new');
    assertEqualOrThrow(pre.data.to_create.filter((l: any) => l.target === 'vendor').length, 2, 'two vendors');
    assertEqualOrThrow(pre.data.to_create.filter((l: any) => l.target === 'payee').length, 2, 'two in Who we pay');
    assertEqualOrThrow(pre.data.to_create.filter((l: any) => l.target === 'act').length, 2, 'two acts');
    assertEqualOrThrow(pre.data.already_there.length, 1, 'LSH already there');
    assertOrThrow(pre.data.already_there[0].differences.some((d: string) => d.includes('011 111 111')), 'the different phone is shown');
    assertEqualOrThrow((db.prepare('SELECT COUNT(*) n FROM vendors').get() as any).n, 1, 'no vendor saved by the preview');
    assertEqualOrThrow((db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'event_talent'").get() as any).n ? (db.prepare('SELECT COUNT(*) n FROM event_talent').get() as any).n : 0, 0, 'no act saved by the preview');

    console.log('Section 3: import');
    const done = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table, dry_run: false }, headers: authHeader });
    assertEqualOrThrow(done.status, 200, 'import works');
    assertEqualOrThrow(done.data.created, 6, 'six made');
    const beer = db.prepare("SELECT * FROM vendors WHERE name = 'Cambodia beer (Leng Vutha)'").get() as any;
    assertOrThrow(beer, 'beer supplier is a vendor');
    const beerPay = db.prepare('SELECT * FROM payees WHERE vendor_id = ?').get(beer.id) as any;
    assertEqualOrThrow(beerPay.their_account, 'ABA 008 987 168', 'its bank account kept in Who we pay');
    assertOrThrow(JSON.parse(beerPay.statement_names).includes('LENG VUTHA'), 'its bank name kept for statements');
    const market = db.prepare("SELECT * FROM vendors WHERE name LIKE 'L-Y market%'").get() as any;
    assertEqualOrThrow(market.phone, '012 22 66 02', 'phone without (Telegram)');
    const water = db.prepare("SELECT * FROM payees WHERE name LIKE 'Phnom Penh Water%'").get() as any;
    assertEqualOrThrow(water.kind, 'water', 'water bill is a water payee');
    assertOrThrow(String(water.notes).includes('Usual: $27.50'), 'usual amount kept in the notes');
    const clay = db.prepare("SELECT * FROM event_talent WHERE name LIKE 'George Clayton%'").get() as any;
    assertEqualOrThrow(clay.usual_fee_cents, 5000, 'act usual price $50');
    assertOrThrow(String(clay.contact).includes('ABA 000 199 167'), 'act bank account kept');
    const lsh = db.prepare("SELECT phone FROM vendors WHERE id = 'ven_lsh'").get() as any;
    assertEqualOrThrow(lsh.phone, '011 111 111', 'the vendor already there is not changed');

    console.log('Section 4: importing again makes nothing twice');
    const again = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table }, headers: authHeader });
    assertEqualOrThrow(again.data.to_create.length, 0, 'nothing new');
    assertEqualOrThrow(again.data.already_there.length, 7, 'all seven already there');

    console.log('Section 5: one bad row stops the import');
    const bad = [HEAD, ['New shop', 'Supplier: food', '', '', '', '', '', '', '', ''], ['New shop', 'Supplier: food', '', '', '', '', '', '', '', '']];
    const badPre = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table: bad }, headers: authHeader });
    assertEqualOrThrow(badPre.data.errors.length, 1, 'the name twice is a problem');
    const badDo = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table: bad, dry_run: false }, headers: authHeader });
    assertEqualOrThrow(badDo.status, 400, 'import refused');
    assertEqualOrThrow((db.prepare("SELECT COUNT(*) n FROM vendors WHERE name = 'New shop'").get() as any).n, 0, 'nothing half-done');
    const noHead = await api(baseUrl, '/api/payees/import', { method: 'POST', body: { table: [['a', 'b'], ['c', 'd']] }, headers: authHeader });
    assertEqualOrThrow(noHead.status, 400, 'a sheet without column names is refused');

    console.log('who-we-pay-import: all checks passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
