/**
 * QR pairing: one bank payment for two or three tickets ("paid together"), and a guest who sent a
 * bit more than one ticket (tip). A payment that is LESS than the ticket(s) never matches.
 * Run: node tests/run-electron-node-test.cjs tests/bank-pairing.test.ts
 */
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => require('os').tmpdir(), getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};
const { matchDeposits } = require('../main/services/bank-check');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }
const T = (hm: string) => Date.parse(`2026-12-11T${hm}:00+07:00`);
const pos = (hm: string, amount: number) => ({ t: T(hm), time: hm, amount, method: 'qr', order: '', table: '', takenBy: 'ly', billId: 1, lineIndex: 0, match: null as number | null });
const dep = (id: number, hm: string, amount: number, currency = 'USD') => ({ id, t: T(hm), time: hm, amount, currency, usd: amount, kind: 'khqr', match: null as number | null });

console.log('Friday 11 Dec');
{
  const p = [pos('12:13', 3), pos('18:17', 18.75), pos('18:55', 11.25), pos('20:25', 29.75), pos('20:34', 23.5)];
  const d = [dep(1, '18:52', 30.25), dep(2, '20:24', 35), dep(3, '20:34', 23.5)];
  const { tips, together } = matchDeposits(d, p, []);
  assert(together.get(p[1]) === d[0] && together.get(p[2]) === d[0], '18:17 $18.75 + 18:55 $11.25 = the 18:52 $30.25 payment');
  assert(tips.some(([a, b]: any) => a === p[3] && b === d[1]), '20:25 $29.75 + $5.25 tip = the 20:24 $35.00 payment');
  assert(p[4].match === 2 && !together.has(p[4]), 'an exact match stays an exact match');
  assert(p[0].match === null, 'Baptiste 12:13 $3.00 stays "no money arrived"');
}
console.log('Never hide a shortfall');
{
  const p = [pos('19:00', 10), pos('19:05', 10)];
  const d = [dep(1, '19:06', 19)];
  matchDeposits(d, p, []);
  assert(p[0].match === null && p[1].match === null && d[0].match === null, 'two $10 tickets and a $19 payment: no match (bank has less)');
  const p2 = [pos('19:00', 20)];
  matchDeposits([dep(1, '19:01', 18)], p2, []);
  assert(p2[0].match === null, 'a $20 ticket and an $18 payment: no match');
}
console.log('Limits');
{
  const p = [pos('19:00', 10), pos('19:20', 10)];
  matchDeposits([dep(1, '19:10', 23)], p, []);
  assert(p[0].match === null && p[1].match === null, 'paid together allows only up to $1 / 5% extra');
  const far = [pos('18:20', 10), pos('19:31', 10)];
  matchDeposits([dep(1, '19:30', 20)], far, []);
  assert(far[0].match === null && far[1].match === null, 'tickets more than 45 minutes from the payment are not paired');
  const tipFar = [pos('19:00', 20)];
  matchDeposits([dep(1, '19:15', 25)], tipFar, []);
  assert(tipFar[0].match === null, 'a bigger tip needs the payment within 10 minutes');
  const tipBig = [pos('19:00', 10)];
  matchDeposits([dep(1, '19:02', 17)], tipBig, []);
  assert(tipBig[0].match === null, 'more than $6 / 25% extra is not called a tip');
  const three = [pos('21:00', 5), pos('21:03', 6), pos('21:08', 7.5)];
  const { together } = matchDeposits([dep(1, '21:09', 18.5)], three, []);
  assert(three.every((x) => together.has(x)), 'three tickets can be paid together');
  const khr = [pos('21:00', 5), pos('21:03', 5)];
  matchDeposits([dep(1, '21:05', 40000, 'KHR')], khr, []);
  assert(khr[0].match === null, 'riel payments are not paired (only exact riel matching)');
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
