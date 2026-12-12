/**
 * BackStreet Riverside — the Office needs the owner PIN: a locked till signed in with the owner
 * login can't open Office, salaries, who we pay or computers.
 * Run: node tests/run-electron-node-test.cjs tests/office-pin.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-office-pin-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' }, safeStorage: { isEncryptionAvailable: () => false } };
  return originalLoad.apply(this, arguments as any);
};
const { initDatabase, getDatabase } = require('../main/db');
const { officePinProblem, needsOfficePin } = require('../main/services/office-pin');
const owner = require('../main/services/owner-devices');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

initDatabase();
const db = getDatabase();
const base = { role: 'owner' };
const code = (u: object, p: string, t?: string) => officePinProblem(u, t, p, db)?.code ?? null;

console.log('Which pages');
for (const p of ['/api/office/day', '/api/office/cashiers', '/api/staff-pay/salaries', '/api/payees', '/api/owner-device/list', '/api/owner-device/turn-on']) assert(needsOfficePin(p), `${p} needs the PIN`);
for (const p of ['/api/orders', '/api/bills/1/payments', '/api/register-access/unlock', '/api/owner-device/hello', '/api/owner-device/status', '/api/owner-device/recover', '/api/officers', '/api/deposits']) assert(!needsOfficePin(p), `${p} does not`);

console.log('Owner login without PIN (a locked till)');
assert(code(base, '/api/office/day') === 'office_pin', 'Office: asks for the PIN');
assert(code(base, '/api/staff-pay/salaries') === 'office_pin', 'salaries: asks for the PIN');
assert(code(base, '/api/payees') === 'office_pin', 'who we pay: asks for the PIN');
assert(code(base, '/api/owner-device/turn-off') === 'office_pin', 'computers: asks for the PIN');
assert(code(base, '/api/orders') === null, 'the POS itself is not affected');

console.log('With a PIN session or the Payables phone');
assert(code({ role: 'owner', registerSession: true }, '/api/office/day') === null, 'owner PIN session: open');
assert(code({ role: 'manager', registerSession: true }, '/api/payees') === null, 'Ly\'s PIN session: on to the permission check');
assert(code({ role: 'manager', payablesPhone: 'x' }, '/api/payees') === null, 'Payables phone: already limited, open');
assert(code({ role: 'cashier', phoneLink: 'x' }, '/api/office/day') === 'office_pin', 'a staff phone without PIN: asks');

console.log('Approved owner computer');
const { token } = owner.hello(null, 'test');
owner.turnOn(token, 'Laptop', db);
assert(code(base, '/api/office/day', token) === null, 'approved computer, approval on: no PIN needed');
const other = owner.hello(null, 'other').token;
assert(code(base, '/api/office/day', other) === 'office_pin', 'another computer still needs the PIN');
owner.turnOff(db);
assert(code(base, '/api/office/day', token) === 'office_pin', 'approval off: even the approved computer asks for the PIN');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
