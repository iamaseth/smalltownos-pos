/**
 * BackStreet ingredient update: rename with old_name, set Khmer, group and our number (VEG-01),
 * keep the same ingredient (stock, recipes), refuse clashes.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/ingredient-update-import.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-ingredient-update-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb, assertOrThrow, assertEqualOrThrow, getResults, resetCounters, seedOwnerUser,
} = require('./helpers/test-setup');
const { createSupply, importSupplies, listSupplies } = require('../main/services/supplies');

function expectError(fn: () => void, statusCode: number, label: string): void {
  let thrown: any = null;
  try { fn(); } catch (error: any) { thrown = error; }
  assertOrThrow(thrown !== null, `${label} should throw`);
  assertEqualOrThrow(thrown.statusCode, statusCode, label);
}

async function main() {
  console.log('Ingredient update import');
  console.log('='.repeat(50));
  resetCounters();
  const db = initTestDb();
  const actor = seedOwnerUser(db).userId;
  const bell = createSupply(db, { name: 'Bell pepper', baseUnit: 'kg', actorUserId: actor });
  const salt = createSupply(db, { name: 'Salt', baseUnit: 'kg', actorUserId: actor });
  createSupply(db, { name: 'Angkor Draft', baseUnit: 'l', actorUserId: actor });
  db.prepare('UPDATE supplies SET stock_quantity = 3.5 WHERE id = ?').run(bell.id);
  const idOf = (n: string) => (db.prepare('SELECT id FROM supplies WHERE name = ?').get(n) as any)?.id;
  const row = (r: any) => db.prepare('SELECT * FROM supplies WHERE id = ?').get(r);

  const rows = [
    { name: 'Green bell pepper', nameKm: 'ម្ទេសប្លោកបៃតង', baseUnit: 'kg', category: 'Vegetables', oldName: 'Bell pepper', productNumber: 'veg-01' },
    { name: 'salt', nameKm: 'អំបិល', baseUnit: 'kg', category: 'Spices & seasoning', productNumber: 'SPI-01' },
    { name: 'Red bell pepper', nameKm: 'ម្ទេសប្លោកក្រហម', baseUnit: 'kg', category: 'Vegetables', productNumber: 'VEG-02' },
  ];
  const preview = importSupplies(db, { rows, dryRun: true, actorUserId: actor });
  assertEqualOrThrow(preview.errors.length, 0, 'preview has no errors');
  assertEqualOrThrow(preview.to_update.length, 2, 'two ingredients will be updated');
  assertEqualOrThrow(preview.to_create.length, 0, 'a look-alike new name waits for the owner');
  assertEqualOrThrow(preview.possible_duplicates.length, 1, 'Red bell pepper is shown as a look-alike');
  const ticked = importSupplies(db, { rows, dryRun: true, approvedRows: [3], actorUserId: actor });
  assertEqualOrThrow(ticked.to_create.length, 1, 'after the owner ticks it, it will be added');
  const up = preview.to_update.find((u: any) => u.old_name === 'Bell pepper');
  assertOrThrow(up && up.name === 'Green bell pepper' && up.product_number === 'VEG-01', 'preview shows the rename and the new number');
  assertEqualOrThrow((row(bell.id) as any).name, 'Bell pepper', 'preview changes nothing');

  importSupplies(db, { rows, dryRun: false, approvedRows: [3], actorUserId: actor });
  const b = row(bell.id) as any;
  assertEqualOrThrow(b.name, 'Green bell pepper', 'renamed');
  assertEqualOrThrow(b.name_km, 'ម្ទេសប្លោកបៃតង', 'Khmer set');
  assertEqualOrThrow(b.category, 'Vegetables', 'group set');
  assertEqualOrThrow(b.product_number, 'VEG-01', 'our number set (upper case)');
  assertEqualOrThrow(Number(b.stock_quantity), 3.5, 'same ingredient: stock kept');
  const s = row(salt.id) as any;
  assertEqualOrThrow(s.name, 'Salt', '"salt" in the file does not rename "Salt"');
  assertEqualOrThrow(s.product_number, 'SPI-01', 'its number is set');
  assertEqualOrThrow((row(idOf('Red bell pepper')) as any).product_number, 'VEG-02', 'new ingredient gets its number');
  assertOrThrow(/^[A-Z]/.test(String((row(idOf('Angkor Draft')) as any).product_number)) && (row(idOf('Angkor Draft')) as any).product_number !== 'VEG-01', 'items not in the file keep their number');
  assertEqualOrThrow(listSupplies(db, {}).length, 4, 'no duplicates');

  const again = importSupplies(db, { rows, dryRun: true, actorUserId: actor });
  assertEqualOrThrow(again.errors.length, 0, 'the same file again has no errors (rename already done)');
  assertEqualOrThrow(again.to_update.length + again.to_create.length + again.possible_duplicates.length, 0, 'the same file again changes nothing');

  console.log('\nClashes');
  const clash = importSupplies(db, { rows: [{ name: 'Salt', baseUnit: 'kg', productNumber: 'VEG-01' }], dryRun: true, actorUserId: actor });
  assertOrThrow(clash.errors.length === 1 && /already belongs/.test(clash.errors[0].error), 'a number taken by another ingredient is refused');
  const twice = importSupplies(db, { rows: [{ name: 'A1', baseUnit: 'kg', productNumber: 'X-01' }, { name: 'A2', baseUnit: 'kg', productNumber: 'x-01' }], dryRun: true, actorUserId: actor });
  assertOrThrow(twice.errors.length === 1 && /twice/.test(twice.errors[0].error), 'the same number twice in a file is refused');
  const badOld = importSupplies(db, { rows: [{ name: 'Z', baseUnit: 'kg', oldName: 'Nothing like this' }], dryRun: true, actorUserId: actor });
  assertEqualOrThrow(badOld.errors.length, 1, 'renaming an ingredient that does not exist is refused');
  const taken = importSupplies(db, { rows: [{ name: 'Salt', baseUnit: 'kg', oldName: 'Green bell pepper' }], dryRun: true, actorUserId: actor });
  assertEqualOrThrow(taken.errors.length, 1, 'renaming onto another ingredient\'s name is refused');
  const conflict = importSupplies(db, { rows: [{ name: 'Salt', nameKm: 'ក', baseUnit: 'kg' }, { name: 'Salt', nameKm: 'ខ', baseUnit: 'kg' }], dryRun: true, actorUserId: actor });
  assertEqualOrThrow(conflict.errors.length, 1, 'one ingredient changed two different ways is refused');
  const same = importSupplies(db, { rows: [{ name: 'Salt', nameKm: 'ក', baseUnit: 'kg' }, { name: 'Salt', nameKm: 'ក', baseUnit: 'kg' }], dryRun: true, actorUserId: actor });
  assertEqualOrThrow(same.errors.length, 0, 'the same change twice is fine');
  const swap = importSupplies(db, { approvedRows: [1, 2], rows: [{ name: 'Green bell pepper', baseUnit: 'kg', productNumber: 'VEG-02' }, { name: 'Red bell pepper', baseUnit: 'kg', productNumber: 'VEG-01' }], dryRun: false, actorUserId: actor });
  assertOrThrow(swap.errors.length === 0 && (row(bell.id) as any).product_number === 'VEG-02' && (row(idOf('Red bell pepper')) as any).product_number === 'VEG-01', 'two ingredients can swap numbers in one file');

  console.log('='.repeat(50));
  const { passed, failed, total } = getResults();
  console.log(`${passed}/${total} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test failed with error:', err);
  process.exit(1);
});
