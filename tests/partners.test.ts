/**
 * BackStreet Riverside — Office → Partners: losses carried forward, partner loans paid back first
 * (oldest first), the reserve, the 46/44/10 split, approving months in order, asking for money.
 * Run: node tests/run-electron-node-test.cjs tests/partners.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-partners-'));
Module._load = function (request: string) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' }, safeStorage: { isEncryptionAvailable: () => false } };
  return originalLoad.apply(this, arguments as any);
};
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const P = require('../main/services/partners');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

initDatabase();
const db = getDatabase();
upsertSettings({ country: 'KH', currency: 'USD', timezone: 'Asia/Phnom_Penh', partners_reserve_pct: '10' });
// First sale in January 2027, so the months are Jan, Feb, Mar (+ April, still open).
const o = Number(db.prepare(`INSERT INTO orders (order_number, type, status, total, created_at, updated_at) VALUES ('P-1', 'dine_in', 'completed', 1, '2027-01-05 10:00:00', '2027-01-05 10:00:00')`).run().lastInsertRowid);
db.prepare(`INSERT INTO bills (bill_number, order_id, total, paid_amount, payment_status, payment_details, paid_at, created_at) VALUES ('PB-1', ?, 1, 1, 'paid', '[]', '2027-01-05 10:00:00', '2027-01-05 10:00:00')`).run(o);
const profits: Record<string, number> = { '2027-01': -150000, '2027-02': 400000, '2027-03': 300000 };
const profitOf = (m: string) => ({ cents: profits[m] ?? 0, costsMissing: false });
const today = '2027-04-10';
const page = () => P.partnersPage(today, db, profitOf);
const month = (m: string) => page().months.find((x: any) => x.month === m);

console.log('Partners');
const p0 = page();
assert(p0.partners.map((p: any) => `${p.name} ${p.sharePct}`).join(', ') === 'Thida 46, Ashik 44, Davidas 10', 'Thida 46%, Ashik 44%, Davidas 10%');
const thida = p0.partners[0].id; const ashik = p0.partners[1].id; const davidas = p0.partners[2].id;
assert(p0.partners[2].boughtInCents === 1630000 && p0.partners[2].owedCents === 0, 'Davidas bought in $16,300: not a loan, nothing owed');

console.log('Your example: January loss, a Thida loan, then profit');
P.addPartnerLoan({ partnerId: thida, amount: 310, cameIn: 'paid_bill', note: 'EDC December', date: '2027-01-03' }, 'owner', today, db);
P.addPartnerLoan({ partnerId: thida, amount: 1000, cameIn: 'bank', note: 'Transfer to ACLEDA', date: '2027-01-15' }, 'owner', today, db);
const jan = month('2027-01');
assert(jan.status === 'nothing' && jan.lossCarriedCents === 150000 && jan.shares.length === 0, 'Jan −$1,500: nobody paid, $1,500 carried');
const feb = month('2027-02');
assert(feb.lossCoveredCents === 150000, 'Feb: the $1,500 loss is covered first');
assert(feb.loansBackCents === 131000 && feb.loansBack[0].cents === 31000, 'then Thida\'s loans paid back, oldest first ($310, then $1,000)');
assert(feb.reserveCents === 11900, `then the reserve: 10% of $1,190 = $119 (got ${feb.reserveCents})`);
assert(feb.splitCents === 107100, 'then $1,071 to split');
const s = Object.fromEntries(feb.shares.map((x: any) => [x.partnerId, x.cents]));
assert(s[thida] + s[ashik] + s[davidas] === 107100 && s[davidas] === 10710, 'split 46/44/10 adds up exactly (Davidas $107.10)');
assert(month('2027-04').status === 'not_ready', 'April is not over: not ready');

console.log('Approving');
let err = ''; try { P.approveMonth('2027-03', 'owner', today, {}, db, profitOf); } catch (e: any) { err = e.message; }
assert(/first/.test(err), 'March can\'t be approved before February');
P.approveMonth('2027-02', 'owner', today, {}, db, profitOf);
const after = page();
assert(month('2027-01').status === 'paid' && month('2027-02').status === 'paid', 'approving Feb also closes Jan (nothing to pay)');
assert(after.partners[0].owedCents === 0 && after.partners[0].paidBackCents === 131000, 'Thida: owed $0 after her $1,310 was paid back');
assert(after.partners[0].payoutsCents === s[thida], 'Thida\'s payout recorded');
profits['2027-02'] = 999999;
assert(month('2027-02').profitCents === 400000, 'an approved month stays as approved, even if the books change later');
const mar = month('2027-03');
assert(mar.status === 'ready' && mar.loansBackCents === 0 && mar.reserveCents === 30000 && mar.splitCents === 270000, 'March: no loans left, $300 reserve, $2,700 to split');
assert(page().reserveTotalCents === 11900, 'reserve kept: only approved months count ($119 from Feb)');

console.log('Undo');
let undoErr = ''; try { P.undoMonth('2027-01', db); } catch (e: any) { undoErr = e.message; }
assert(/latest/.test(undoErr), 'only the latest approved month can be undone');
P.undoMonth('2027-02', db);
assert(month('2027-02').status === 'ready' && page().partners[0].owedCents === 131000, 'undo Feb: Thida is owed $1,310 again');

console.log('Costs missing');
profits['2027-02'] = 400000;
const cm = (m: string) => ({ cents: profits[m] ?? 0, costsMissing: m === '2027-02' });
assert(P.partnersPage(today, db, cm).months.find((x: any) => x.month === '2027-02').status === 'costs_missing', 'no purchases recorded: "costs missing"');
let cmErr = ''; try { P.approveMonth('2027-02', 'owner', today, {}, db, cm); } catch (e: any) { cmErr = e.message; }
assert(/costs are missing/.test(cmErr), 'can\'t be approved by accident');
P.approveMonth('2027-02', 'owner', today, { costsChecked: true }, db, cm);
assert(P.partnersPage(today, db, cm).months.find((x: any) => x.month === '2027-02').status === 'paid', 'the owner can approve after checking the costs');

console.log('Asking partners for money');
P.askPartners({ amount: 3000, reason: 'January loss' }, 'owner', today, db);
const call = page().calls[0];
const share = Object.fromEntries(call.shares.map((x: any) => [x.partnerId, x.shareCents]));
assert(share[thida] === 138000 && share[ashik] === 132000 && share[davidas] === 30000, 'shares by ownership: $1,380 / $1,320 / $300');
P.addPartnerLoan({ partnerId: thida, amount: 2700, note: 'Covering Ashik too', callId: call.id }, 'owner', today, db);
const c2 = page().calls[0];
assert(c2.shares.find((x: any) => x.partnerId === thida).paidInCents === 270000 && c2.shares.find((x: any) => x.partnerId === ashik).paidInCents === 0, 'Thida paid $2,700, Ashik $0 (shown as not paid in)');
assert(page().partners[0].owedCents === 270000, 'what Thida put in is a loan to her');

console.log('Checks');
let e1 = ''; try { P.addPartnerLoan({ partnerId: 999, amount: 10, note: 'x' }, 'o', today, db); } catch (e: any) { e1 = e.message; }
assert(/whose money/.test(e1), 'a partner must be chosen');
let e2 = ''; try { P.addPartnerLoan({ partnerId: thida, amount: 10, note: '' }, 'o', today, db); } catch (e: any) { e2 = e.message; }
assert(/what the money was for/.test(e2), 'what it was for is required');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
