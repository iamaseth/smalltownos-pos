/**
 * BackStreet Riverside — Events → Acts (services/event-acts.ts).
 * Night spans past midnight; warnings only (same night, overlap, < 40 min between the places, no time);
 * the price starts as the last price for that act at that place; posters and invoices (one each,
 * replaced); posts with their send times; Bassac Lane kept apart (own totals, never in the week
 * schedule's fees); who may open it. Talent pay: drawer (Riverside only, open shift, a pay-out on the
 * shift), bank, other; no price = no pay; undo except from the drawer; paid price stays; who may pay.
 * Run: node tests/run-electron-node-test.cjs tests/event-acts.test.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-event-acts-'));
Module._load = function (request: string) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8') },
    };
  }
  return originalLoad.apply(this, arguments as any);
};
process.env.JWT_SECRET = require('crypto').randomBytes(24).toString('hex');

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initTestDb } = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const { eventActsRoutes } = require('../main/routes/event-acts');
const { talentPayRoutes } = require('../main/routes/talent-pay');
const acts = require('../main/services/event-acts');
const events = require('../main/services/events');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const PNG = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')}`;
const PDF = `data:application/pdf;base64,${Buffer.from('%PDF-1.4 test').toString('base64')}`;

async function main() {
  initTestDb();
  const db = require('../main/db').getDatabase();

  console.log('night span and warnings (pure)');
  assert(JSON.stringify(acts.nightSpan('23:40', '02:40')) === JSON.stringify([1420, 1600]), '23:40–02:40 runs past midnight (one night)');
  assert(acts.nightSpan('01:00', null)[0] === 1500, '01:00 counts as late the same night');
  const s = (id: string, venue: string, start: string | null, end: string | null, talentId = 'nita', date = '2026-12-12') => ({ id, talentId, venue, date, start, end });
  const kaz = s('a', 'bassac', '23:40', '02:40');
  assert(acts.slotWarnings(s('b', 'riverside', '01:00', '02:00'), [kaz], 'DJ Nita').some((w: string) => w.includes('overlap')), 'overlap across midnight is found');
  const gap = acts.slotWarnings(s('b', 'riverside', '03:00', '04:00'), [kaz], 'DJ Nita');
  assert(gap.some((w: string) => w.startsWith('Only 20 min between Bassac Lane')), 'less than 40 min between the places is announced');
  const ok = acts.slotWarnings(s('b', 'riverside', '19:00', '21:00'), [kaz], 'DJ Nita');
  assert(ok.length === 1 && ok[0].includes('also booked this night at Bassac Lane'), 'far apart: only "also booked this night"');
  assert(acts.slotWarnings(s('b', 'riverside', '19:00', '21:00'), [s('c', 'riverside', '19:00', '21:00', 'nita', '2026-12-13')], 'DJ Nita').length === 0, 'another night: no warning');
  assert(acts.slotWarnings(s('b', 'riverside', '19:00', null), [s('c', 'riverside', '20:00', null, 'other')], 'X').length === 0, 'another act: no warning');
  assert(acts.slotWarnings(s('b', 'riverside', null, null), [], 'X')[0].startsWith('No time yet'), 'no time yet is announced');

  console.log('post send times');
  assert(acts.postSendAt({ date: '2026-12-12', start: '19:30' }, '3d', '18:00') === '2026-12-09 18:00', '3 days before at 18:00');
  assert(acts.postSendAt({ date: '2026-12-12', start: '19:30' }, '2h', null) === '2026-12-12 17:30', '2 hours before');
  assert(acts.postSendAt({ date: '2026-12-12', start: '01:00' }, '2h', null) === '2026-12-12 23:00', '2 hours before an after-midnight start: the night before');
  assert(acts.postSendAt({ date: '2026-12-12', start: '00:30' }, '1h', null) === '2026-12-12 23:30', '1 hour before 00:30 is 23:30 that night');
  assert(acts.postSendAt({ date: '2026-12-12', start: null }, 'same', '12:00') === null, 'no time yet: not scheduled');

  console.log('one calendar: the old week schedule moves in once');
  events.weekPage('2026-12-14');
  db.prepare(`INSERT INTO event_types (id, name, colour, default_start, active, created_at, updated_at) VALUES ('ty1', 'Tai chi', 'green', '06:30', 1, datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO events (id, type_id, event_date, starts_at, status, created_by, created_at, updated_by, updated_at) VALUES ('ev1', 'ty1', '2026-12-14', '06:30', 'planned', 'own', datetime('now'), 'own', datetime('now'))`).run();
  db.prepare(`INSERT INTO events (id, type_id, event_date, starts_at, status, created_by, created_at, updated_by, updated_at) VALUES ('ev2', 'ty1', '2026-12-15', '06:30', 'cancelled', 'own', datetime('now'), 'own', datetime('now'))`).run();
  const moved = acts.actsMonth('2026-12', 'riverside').bookings.filter((b: { act: string }) => b.act === 'Tai chi');
  assert(moved.length === 1 && moved[0].start === '06:30' && moved[0].end === '07:30' && moved[0].date === '2026-12-14', 'Tai chi (no one on it) became a Riverside act, 1 hour');
  assert((db.prepare("SELECT status FROM events WHERE id = 'ev1'").get() as { status: string }).status === 'moved', 'the old row is kept, marked moved');
  assert(acts.riversideShows('2026-12-01', '2026-12-31').length === 1, 'the reports read Riverside acts (the cancelled one is not moved)');
  const wk = acts.actsMonth(null, 'riverside', '2026-12-14', '2026-12-20');
  assert(wk.days.length === 7 && wk.days[0] === '2026-12-14' && wk.bookings.length === 1, 'a week view loads just that week');

  console.log('bookings');
  const addUser = (id: string, role: string) => db.prepare(`INSERT OR IGNORE INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, id, `${id}@ea.test`, role);
  addUser('own', 'owner'); addUser('srv', 'server');
  const nita = acts.addAct({ name: 'DJ Nita', usualFeeCents: 7500 }).id;
  const pp = acts.addAct({ name: 'Perez & Patrick' }).id;
  let threw = ''; try { acts.addAct({ name: 'dj nita' }); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'duplicate', 'no second act with the same name');
  const b1 = acts.saveBooking({ venue: 'bassac', talentId: nita, date: '2026-12-12', start: '21:30', end: '23:40' }, 'own');
  assert(b1.warnings.length === 0, 'first booking: no warnings');
  const p1 = acts.actsMonth('2026-12', 'bassac');
  assert(p1.bookings[0].priceCents === 7500, 'new booking starts at the usual price');
  acts.saveBooking({ id: b1.id, priceCents: 5000 }, 'own');
  const b2 = acts.saveBooking({ venue: 'bassac', talentId: nita, date: '2026-12-19' }, 'own');
  assert(acts.actsMonth('2026-12', 'bassac').bookings.find((b: { id: string }) => b.id === b2.id).priceCents === 5000, 'next booking at that place starts at the last price there');
  const b3 = acts.saveBooking({ venue: 'riverside', talentId: nita, date: '2026-12-12', start: '22:00', end: '23:00' }, 'own');
  assert(b3.warnings.some((w: string) => w.includes('overlap')), 'overlap is announced, and the booking is still saved');
  assert(acts.actsMonth('2026-12', 'riverside').bookings[0].priceCents === 7500, 'Riverside price starts from Riverside (usual), not Bassac Lane');
  threw = ''; try { acts.saveBooking({ id: b3.id, end: '23:00', start: '' }, 'own'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('start time first'), 'an end time needs a start time');
  threw = ''; try { acts.saveBooking({ id: b3.id, start: '21:33', end: '20:33' }, 'own'); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'end_before_start', '21:33–20:33 is refused (an end before the start is only after midnight)');
  const ppb = acts.saveBooking({ venue: 'riverside', talentId: pp, date: '2026-12-12', start: '19:30', end: '21:30', priceCents: 10000 }, 'own');
  assert(acts.actsMonth('2026-12', 'riverside').bookings.find((b: { id: string }) => b.id === ppb.id).priceCents === 10000, 'price typed for the listing is kept');

  console.log('Bassac Lane kept apart');
  const r = acts.actsMonth('2026-12', 'riverside');
  assert(r.totals.riversideCents === 17500 && r.totals.bassacCents === 10000, 'each place has its own total');
  assert(r.bookings.every((b: { venue: string }) => b.venue === 'riverside'), 'the Riverside page shows only Riverside bookings');
  const week = events.weekPage('2026-12-07');
  assert(week.metrics.feesThisMonthCents === 0, 'acts are not in the week schedule fees (so not in Riverside reports)');

  console.log('posters and invoices');
  const f1 = acts.saveFile({ bookingId: ppb.id, kind: 'poster', data: PNG }, 'own').id;
  const f2 = acts.saveFile({ bookingId: ppb.id, kind: 'poster', data: PNG }, 'own').id;
  const page = acts.actsMonth('2026-12', 'riverside').bookings.find((b: { id: string }) => b.id === ppb.id);
  assert(page.poster.id === f2, 'a new poster replaces the old one');
  threw = ''; try { acts.fileFor(f1); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'not_found', 'the old poster file is gone');
  threw = ''; try { acts.saveFile({ bookingId: ppb.id, kind: 'poster', data: PDF }, 'own'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('has to be a photo'), 'a poster cannot be a PDF');
  acts.saveFile({ bookingId: ppb.id, kind: 'invoice', data: PDF }, 'own');
  assert(acts.actsMonth('2026-12', 'riverside').bookings.find((b: { id: string }) => b.id === ppb.id).invoice.mime === 'application/pdf', 'an invoice can be a PDF');

  console.log('posts');
  threw = ''; try { acts.addPost({ bookingId: ppb.id, when: '3d', channels: ['facebook'] }, 'own'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('time of day'), 'a day post needs its time');
  threw = ''; try { acts.addPost({ bookingId: ppb.id, when: '2h', channels: [] }, 'own'); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('Tick at least one'), 'a post needs a channel');
  acts.addPost({ bookingId: ppb.id, when: '3d', at: '18:00', channels: ['all'], body: 'Live tonight' }, 'own');
  const post2 = acts.addPost({ bookingId: ppb.id, when: '2h', channels: ['instagram', 'telegram'] }, 'own').id;
  const posts = acts.actsMonth('2026-12', 'riverside').bookings.find((b: { id: string }) => b.id === ppb.id).posts;
  assert(posts.length === 2 && posts[0].channels.length === 4, 'All = Facebook, Instagram, TikTok and Telegram');
  assert(posts[1].sendAt === '2026-12-12 17:30', 'the post time follows the act time');
  acts.saveBooking({ id: ppb.id, start: '20:00', end: '22:00' }, 'own');
  assert(acts.actsMonth('2026-12', 'riverside').bookings.find((b: { id: string }) => b.id === ppb.id).posts[1].sendAt === '2026-12-12 18:00', 'change the act time and the posts move with it');
  acts.markPost({ id: post2 }, 'Owner');
  assert(acts.actsMonth('2026-12', 'riverside').totals.postsWaiting === 1, 'a post marked done is no longer waiting');

  console.log('remove');
  acts.removeBooking({ id: ppb.id });
  assert(!acts.actsMonth('2026-12', 'riverside').bookings.some((b: { id: string }) => b.id === ppb.id), 'booking removed with its posts and files');
  assert((db.prepare('SELECT COUNT(*) AS n FROM event_posts WHERE booking_id = ?').get(ppb.id) as { n: number }).n === 0, 'its posts are gone');
  db.prepare("UPDATE event_bookings SET paid_at = datetime('now') WHERE id = ?").run(b1.id);
  threw = ''; try { acts.removeBooking({ id: b1.id }); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'paid', 'a paid booking stays');

  console.log('who may open it');
  const appx = express();
  appx.use(express.json({ limit: '20mb' }));
  appx.use((req: any, _res: any, next: any) => { try { req.user = jwt.verify(String(req.headers.authorization || '').replace('Bearer ', ''), getJWTSecret()); } catch { /* none */ } next(); });
  appx.use('/api/office/events/acts', eventActsRoutes);
  const tok = (id: string, role: string) => `Bearer ${jwt.sign({ userId: id, role }, getJWTSecret())}`;
  const own = await request(appx).get('/api/office/events/acts/month?month=2026-12&venue=bassac').set('Authorization', tok('own', 'owner'));
  assert(own.status === 200 && own.body.venueName === 'Bassac Lane', 'owner opens Bassac Lane');
  const srv = await request(appx).get('/api/office/events/acts/month').set('Authorization', tok('srv', 'server'));
  assert(srv.status === 403, 'a server without events · manage cannot');
  const bad = await request(appx).post('/api/office/events/acts/booking').set('Authorization', tok('own', 'owner')).send({ month: '2026-12', venue: 'riverside', booking: { venue: 'elsewhere', talentId: nita, date: '2026-12-01' } });
  assert(bad.status === 400 && /Riverside or Bassac Lane/.test(bad.body.error), 'only the two places');

  console.log('talent pay');
  const kazId = acts.addAct({ name: 'DJ Kazatet', usualFeeCents: 9000 }).id;
  const rv = acts.saveBooking({ venue: 'riverside', talentId: kazId, date: '2026-12-05', start: '23:40', end: '02:40' }, 'own').id;
  const bl = acts.saveBooking({ venue: 'bassac', talentId: kazId, date: '2026-12-06', start: '21:00' }, 'own').id;
  const bv = acts.saveBooking({ venue: 'riverside', talentId: kazId, date: '2026-12-08', start: '21:00' }, 'own').id;
  const np = acts.saveBooking({ venue: 'riverside', talentId: pp, date: '2026-12-07', start: '19:00' }, 'own').id; // no usual price
  const me = { id: 'own', name: 'Owner' };
  let list = acts.payList();
  assert(list.toPay.some((b: { id: string }) => b.id === rv) && list.hows.some((h: { id: string }) => h.id === 'drawer'), 'Riverside: acts to pay, drawer offered');
  assert(!list.toPay.some((b: { id: string }) => b.id === bl), 'Bassac Lane acts are not in Payroll');
  for (const how of ['drawer', 'bank', 'other']) { threw = ''; try { acts.markPaid({ id: bl, how }, me); } catch (e) { threw = (e as { code: string }).code; } assert(threw === 'not_here', `Bassac Lane cannot be paid here (${how})`); }
  acts.payInvoice({ id: rv, data: PNG }, me);
  threw = ''; try { acts.markPaid({ id: rv, how: 'drawer' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'no_shift', 'no open shift: nothing from the drawer');
  threw = ''; try { acts.markPaid({ id: np, how: 'bank' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'no_price', 'no price: cannot be paid');
  db.prepare(`INSERT INTO cash_sessions (opened_by, opened_by_name, opened_at, status) VALUES ('own', 'Owner', datetime('now'), 'open')`).run();
  threw = ''; try { acts.markPaid({ id: bv, how: 'bank' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'no_invoice', 'no invoice: cannot be paid (the performer must give one)');
  const bcrypt = require('bcryptjs');
  addUser('cash1', 'cashier'); addUser('srv2', 'server');
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('2468', 4), 'cash1');
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(bcrypt.hashSync('1357', 4), 'srv2');
  threw = ''; try { acts.markPaid({ id: rv, how: 'drawer' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'no_pin', 'from the drawer: the cashier must type their PIN');
  threw = ''; try { acts.markPaid({ id: rv, how: 'drawer', cashierPin: '9999' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'wrong_pin', 'a wrong PIN is refused');
  threw = ''; try { acts.markPaid({ id: rv, how: 'drawer', cashierPin: '1357' }, me); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('cannot take cash'), "a server's PIN is refused (cannot take cash from the drawer)");
  acts.markPaid({ id: rv, how: 'drawer', cashierPin: '2468' }, me);
  const mv = db.prepare("SELECT id, movement_type, amount_cents, reason, created_by FROM cash_drawer_movements ORDER BY id DESC LIMIT 1").get() as { id: number; movement_type: string; amount_cents: number; reason: string; created_by: string };
  assert(mv.movement_type === 'pay_out' && mv.amount_cents === 9000 && mv.reason.startsWith('Talent · DJ Kazatet') && mv.created_by === 'cash1', 'drawer: a $90 pay-out on the shift, by the cashier');
  const rc = db.prepare("SELECT r.notes, m.kind FROM purchase_receipts r JOIN media_uploads m ON m.id = r.media_id ORDER BY r.id DESC LIMIT 1").get() as { notes: string; kind: string } | undefined;
  assert(!!rc && rc.notes === `drawer-movement:${mv.id}` && rc.kind === 'purchase_receipt', "the invoice photo goes with the pay-out (today's spending at closing)");
  assert(acts.payList().paid.find((b: { id: string }) => b.id === rv).paid.note.includes('cash given by cash1'), 'who handed over the cash is kept');
  threw = ''; try { acts.saveFile({ bookingId: rv, kind: 'invoice', data: PNG }, 'own'); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'paid', 'a paid invoice stays (it is with the payment)');
  threw = ''; try { acts.markPaid({ id: rv, how: 'bank' }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'already_paid', 'paid once only');
  threw = ''; try { acts.undoPaid({ id: rv }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'from_drawer', 'a drawer payment stays (it is on the shift report)');
  threw = ''; try { acts.saveBooking({ id: rv, priceCents: 5000 }, 'own'); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'paid', 'a paid price stays');
  acts.saveFile({ bookingId: bv, kind: 'invoice', data: PNG }, 'own');
  acts.markPaid({ id: bv, how: 'bank', note: 'ABA' }, me);
  list = acts.payList();
  const pb = list.paid.find((b: { id: string }) => b.id === bv);
  assert(pb.paid.howName === 'Bank' && pb.paid.by === 'Owner' && pb.invoice, 'paid list: how, who, invoice');
  acts.undoPaid({ id: bv }, me);
  assert(acts.payList().toPay.some((b: { id: string }) => b.id === bv), 'a bank payment can be undone');
  assert((db.prepare("SELECT COUNT(*) AS n FROM cash_drawer_movements WHERE reason LIKE 'Talent%'").get() as { n: number }).n === 1, 'only the drawer payment touched the drawer');

  const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const fut = acts.saveBooking({ venue: 'riverside', talentId: kazId, date: tomorrow, start: '21:00' }, 'own').id;
  const pl = acts.payList();
  assert(pl.toPay.find((b: { id: string }) => b.id === fut).done === false && pl.toPay.find((b: { id: string }) => b.id === np).done === true, 'a coming act is not "played" yet; a past one is');

  acts.payLater({ id: fut, payBy: '2026-12-31', note: 'band asked for end of month' }, me);
  const pl2 = acts.payList();
  const later2 = pl2.toPay.find((b: { id: string }) => b.id === fut);
  assert(later2 && later2.payBy === '2026-12-31' && !later2.paid, 'pay later: still to pay, with the date to pay by');
  assert(acts.actsMonth(tomorrow.slice(0, 7), 'riverside').bookings.find((b: { id: string }) => b.id === fut).payBy === '2026-12-31', 'Events shows the pay-by date too');
  threw = ''; try { acts.payLater({ id: rv }, me); } catch (e) { threw = (e as { code: string }).code; }
  assert(threw === 'already_paid', 'a paid act cannot be put off');

  const { payablesOverview } = require('../main/services/payables-overview');
  const ov = payablesOverview('2026-12', '2026-12-14', true);
  const tRows = ov.rows.filter((r: { group: string }) => r.group === 'talent');
  assert(ov.counts.talent === tRows.length && tRows.length > 0, 'Payables → Who we pay has a Talent group');
  assert(!tRows.some((r: { open: { act: string } }) => r.open.act === bl), 'no Bassac Lane act in Payables');
  assert(tRows.some((r: { open: { act: string }; paidCents: number }) => r.open.act === rv && r.paidCents === 9000), 'an act paid this month counts as paid');
  const owed = tRows.filter((r: { dueCents: number }) => r.dueCents > 0).reduce((a: number, r: { dueCents: number }) => a + r.dueCents, 0);
  assert(owed > 0 && ov.totals.dueCents >= owed, "acts still owed are in Payables' Still to pay");

  console.log('who may pay');
  appx.use('/api/talent-pay', talentPayRoutes);
  addUser('ly', 'manager'); addUser('mong', 'server');
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at) VALUES ('ly', 'events.pay', 'allow', 'own', datetime('now'), datetime('now'))`).run();
  db.prepare(`INSERT INTO user_permission_overrides (user_id, permission_id, effect, updated_by, created_at, updated_at) VALUES ('mong', 'events.manage', 'allow', 'own', datetime('now'), datetime('now'))`).run();
  const lyList = await request(appx).get('/api/talent-pay').set('Authorization', tok('ly', 'manager'));
  assert(lyList.status === 200 && lyList.body.toPay.length >= 1, 'Ly (events · pay) sees what to pay');
  const lyInv = await request(appx).get(`/api/talent-pay/invoice/${lyList.body.toPay.find((b: { id: string }) => b.id === bv).invoice.id}`).set('Authorization', tok('ly', 'manager'));
  assert(lyInv.status === 200, 'and can open the invoice');
  assert((await request(appx).get('/api/office/events/acts/month').set('Authorization', tok('ly', 'manager'))).status === 403, 'but not plan events');
  assert((await request(appx).get('/api/talent-pay').set('Authorization', tok('mong', 'server'))).status === 403, 'the coordinator (events · manage) cannot pay');
  const lyPay = await request(appx).post('/api/talent-pay/paid').set('Authorization', tok('ly', 'manager')).send({ id: bv, how: 'other', note: 'cash from owner' });
  assert(lyPay.status === 200 && lyPay.body.page.paid.find((b: { id: string }) => b.id === bv).paid.by === 'ly', 'Ly marks it paid; her name is kept');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
