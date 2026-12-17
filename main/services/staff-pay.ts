/**
 * BackStreet staff pay: salary details, advances and the monthly salary list.
 *
 * Who: the `staff.pay` permission (owners by default; the owner allows Ly and Bobo). Morning
 * managers do not have it, so they can neither see salaries nor give advances.
 *
 * Kept here: salary, pay day, phone, Telegram, the person's payment QR picture, foreign yes/no and
 * the work permit expiry DATE, and ticks for which papers are on file. Never kept here: ID or
 * passport numbers, home addresses or copies of documents (those live in the private Drive folder).
 *
 * Advances are always taken off the next salary in full. An advance from the cash drawer is also a
 * pay-out of the open shift ("Staff advance · name"), so the drawer count still adds up.
 *
 * Salary for a month (e.g. December) is due on the person's pay day of the next month (1 January).
 * The till does not move money: the owner pays by scanning the person's QR in the bank app and
 * presses Paid (a screenshot is optional), or marks it paid in cash.
 */
import { getDatabase, localDateInTimezone, now, withTxn } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { getOpenSession } from './shift-session-gate';
import { recordTillPayOut } from './till-payout';

type Db = ReturnType<typeof getDatabase>;

export class StaffPayError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

const MAX_PHOTO_CHARS = 2_000_000;
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const ADVANCE_SOURCES = ['drawer', 'aba', 'acleda', 'cash'] as const;
export type AdvanceSource = typeof ADVANCE_SOURCES[number];
export const PAID_VIA = ['qr', 'cash'] as const;

const ready = new WeakSet<object>();

function ensureTables(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_pay (
      user_id TEXT PRIMARY KEY,
      salary_cents INTEGER NOT NULL DEFAULT 0,
      pay_day INTEGER NOT NULL DEFAULT 1,
      phone TEXT,
      telegram TEXT,
      qr_photo TEXT,
      qr_label TEXT,
      is_foreign INTEGER NOT NULL DEFAULT 0,
      permit_expires TEXT,
      paper_contract INTEGER NOT NULL DEFAULT 0,
      paper_id INTEGER NOT NULL DEFAULT 0,
      paper_permit INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      updated_by_name TEXT
    );
    CREATE TABLE IF NOT EXISTS staff_advances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      given_on TEXT NOT NULL,
      source TEXT NOT NULL,
      note TEXT,
      given_by TEXT,
      given_by_name TEXT,
      drawer_movement_id INTEGER,
      taken_off_month TEXT,
      removed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_staff_advances_user ON staff_advances(user_id);
    CREATE TABLE IF NOT EXISTS staff_salary_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      month TEXT NOT NULL,
      salary_cents INTEGER NOT NULL,
      advances_cents INTEGER NOT NULL,
      paid_cents INTEGER NOT NULL,
      paid_via TEXT NOT NULL,
      proof_photo TEXT,
      paid_at TEXT NOT NULL,
      paid_by TEXT,
      paid_by_name TEXT,
      UNIQUE(user_id, month)
    );
  `);
  // Part payments of wages owed for a month (for_month) and the month wages are counted from.
  const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  if (!cols('staff_advances').has('for_month')) db.exec('ALTER TABLE staff_advances ADD COLUMN for_month TEXT');
  if (!cols('staff_pay').has('tracked_from')) db.exec('ALTER TABLE staff_pay ADD COLUMN tracked_from TEXT');
  // The day the person started working (owner enters it): no wages owed before it; the first month by days worked.
  if (!cols('staff_pay').has('start_date')) db.exec('ALTER TABLE staff_pay ADD COLUMN start_date TEXT');
  ready.add(db);
}

export interface Actor { id: string | null; name: string }

export interface StaffPay {
  userId: string;
  name: string;
  role: string;
  salaryCents: number;
  payDay: number;
  /** First day of work (YYYY-MM-DD), or null when not entered. */
  startDate: string | null;
  phone: string | null;
  telegram: string | null;
  hasQr: boolean;
  qrLabel: string | null;
  isForeign: boolean;
  permitExpires: string | null;
  papers: { contract: boolean; id: boolean; permit: boolean };
  /** Advances not yet taken off a salary. */
  openAdvancesCents: number;
}

export interface Advance {
  id: number;
  userId: string;
  amountCents: number;
  givenOn: string;
  source: AdvanceSource;
  note: string | null;
  givenBy: string | null;
  takenOffMonth: string | null;
  /** Set when this is part of the wages owed for that month (not an advance). */
  forMonth: string | null;
}

function text(value: unknown, max: number): string | null {
  const v = String(value ?? '').replace(/\s+/g, ' ').trim();
  return v ? v.slice(0, max) : null;
}

function cents(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new StaffPayError(400, 'bad_amount', `${label} must be a number of dollars.`);
  const c = Math.round(n * 100);
  if (c > 10_000_000) throw new StaffPayError(400, 'bad_amount', `${label} is too large.`);
  return c;
}

function cleanPhoto(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !PHOTO.test(value)) throw new StaffPayError(400, 'photo_bad', 'The picture must be a JPEG, PNG or WebP image.');
  if (value.length > MAX_PHOTO_CHARS) throw new StaffPayError(400, 'photo_too_large', 'The picture is too large.');
  return value;
}

function staffRow(db: Db, userId: string): { id: string; name: string; role: string; is_active: number } {
  const row = db.prepare('SELECT id, name, role, is_active FROM users WHERE id = ?').get(userId) as { id: string; name: string; role: string; is_active: number } | undefined;
  if (!row) throw new StaffPayError(404, 'no_staff', 'That person is not on the staff list.');
  return row;
}

function openAdvances(db: Db, userId: string): number {
  const row = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS c FROM staff_advances WHERE user_id = ? AND removed_at IS NULL AND taken_off_month IS NULL').get(userId) as { c: number };
  return Number(row.c);
}

interface PayRow {
  user_id: string; salary_cents: number; pay_day: number; phone: string | null; telegram: string | null; qr_photo: string | null;
  qr_label: string | null; is_foreign: number; permit_expires: string | null; paper_contract: number; paper_id: number; paper_permit: number;
  start_date?: string | null;
}

function toPay(db: Db, user: { id: string; name: string; role: string }, row: PayRow | undefined): StaffPay {
  return {
    userId: String(user.id),
    name: user.name,
    role: user.role,
    salaryCents: Number(row?.salary_cents ?? 0),
    payDay: Number(row?.pay_day ?? 1),
    startDate: row?.start_date ?? null,
    phone: row?.phone ?? null,
    telegram: row?.telegram ?? null,
    hasQr: Boolean(row?.qr_photo),
    qrLabel: row?.qr_label ?? null,
    isForeign: Boolean(row?.is_foreign),
    permitExpires: row?.permit_expires ?? null,
    papers: { contract: Boolean(row?.paper_contract), id: Boolean(row?.paper_id), permit: Boolean(row?.paper_permit) },
    openAdvancesCents: openAdvances(db, String(user.id)),
  };
}

/** Everyone active on the staff list, schedule-only staff included (not the owner or device logins), with their pay details. */
export function listPay(db: Db = getDatabase()): StaffPay[] {
  ensureTables(db);
  const users = db.prepare(`
    SELECT id, name, role FROM users
    WHERE is_active = 1 AND role != 'owner'
      AND name NOT LIKE 'Register %' AND name NOT LIKE '%approval code%'
    ORDER BY LOWER(name)
  `).all() as { id: string; name: string; role: string }[];
  const rows = new Map((db.prepare('SELECT * FROM staff_pay').all() as PayRow[]).map((r) => [String(r.user_id), r]));
  return users.map((u) => toPay(db, u, rows.get(String(u.id))));
}

export function getPay(userId: string, db: Db = getDatabase()): StaffPay {
  ensureTables(db);
  const user = staffRow(db, userId);
  return toPay(db, user, db.prepare('SELECT * FROM staff_pay WHERE user_id = ?').get(userId) as PayRow | undefined);
}

export function savePay(userId: string, input: Record<string, unknown>, actor: Actor, db: Db = getDatabase()): StaffPay {
  ensureTables(db);
  staffRow(db, userId);
  const payDay = Number(input.payDay ?? 1);
  if (!Number.isInteger(payDay) || payDay < 1 || payDay > 28) throw new StaffPayError(400, 'bad_pay_day', 'Pay day must be between 1 and 28.');
  const permit = text(input.permitExpires, 10);
  if (permit && !DATE.test(permit)) throw new StaffPayError(400, 'bad_date', 'Work permit expiry must be a date.');
  const startDate = text(input.startDate, 10);
  if (startDate && !DATE.test(startDate)) throw new StaffPayError(400, 'bad_date', 'Start date must be a date.');
  const telegram = text(input.telegram, 40);
  const phone = text(input.phone, 30);
  if (phone && !/^[+\d][\d\s-]{5,}$/.test(phone)) throw new StaffPayError(400, 'bad_phone', 'Phone should be digits only.');
  const values = {
    salary: cents(input.salary ?? 0, 'Salary'),
    payDay,
    phone,
    telegram,
    qrLabel: text(input.qrLabel, 60),
    foreign: input.isForeign ? 1 : 0,
    permit: input.isForeign ? permit : null,
    contract: input.papers && (input.papers as Record<string, unknown>).contract ? 1 : 0,
    id: input.papers && (input.papers as Record<string, unknown>).id ? 1 : 0,
    paperPermit: input.isForeign && input.papers && (input.papers as Record<string, unknown>).permit ? 1 : 0,
  };
  // Wages are counted as owed from the month before the salary is first entered (that month is
  // usually being paid now), unless older payments exist.
  const before = db.prepare('SELECT salary_cents, tracked_from FROM staff_pay WHERE user_id = ?').get(userId) as { salary_cents: number; tracked_from: string | null } | undefined;
  if (values.salary > 0 && !before?.tracked_from) {
    const today = localDateInTimezone(new Date(), tenantTimezone()).slice(0, 7);
    db.prepare('INSERT INTO staff_pay (user_id, tracked_from) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET tracked_from = excluded.tracked_from').run(userId, prevMonth(today));
  }
  db.prepare(`
    INSERT INTO staff_pay (user_id, salary_cents, pay_day, phone, telegram, qr_label, is_foreign, permit_expires, paper_contract, paper_id, paper_permit, updated_at, updated_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET salary_cents = excluded.salary_cents, pay_day = excluded.pay_day, phone = excluded.phone,
      telegram = excluded.telegram, qr_label = excluded.qr_label, is_foreign = excluded.is_foreign, permit_expires = excluded.permit_expires,
      paper_contract = excluded.paper_contract, paper_id = excluded.paper_id, paper_permit = excluded.paper_permit,
      updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name
  `).run(userId, values.salary, values.payDay, values.phone, values.telegram, values.qrLabel, values.foreign, values.permit,
    values.contract, values.id, values.paperPermit, now(), actor.name);
  if (input.startDate !== undefined) {
    // Wages are owed from the month they started (the first month by days worked).
    db.prepare('UPDATE staff_pay SET start_date = ?, tracked_from = COALESCE(?, tracked_from) WHERE user_id = ?').run(startDate, startDate ? startDate.slice(0, 7) : null, userId);
  }
  return getPay(userId, db);
}

export function setQr(userId: string, photo: unknown, actor: Actor, db: Db = getDatabase()): StaffPay {
  ensureTables(db);
  staffRow(db, userId);
  const clean = cleanPhoto(photo);
  db.prepare(`
    INSERT INTO staff_pay (user_id, qr_photo, updated_at, updated_by_name) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET qr_photo = excluded.qr_photo, updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name
  `).run(userId, clean, now(), actor.name);
  return getPay(userId, db);
}

function decode(dataUrl: string): { mime: string; bytes: Buffer } {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.*)$/.exec(dataUrl);
  if (!m) throw new StaffPayError(404, 'no_picture', 'No picture.');
  return { mime: m[1], bytes: Buffer.from(m[2], 'base64') };
}

export function qrPicture(userId: string, db: Db = getDatabase()): { mime: string; bytes: Buffer } {
  ensureTables(db);
  const row = db.prepare('SELECT qr_photo FROM staff_pay WHERE user_id = ?').get(userId) as { qr_photo: string | null } | undefined;
  if (!row?.qr_photo) throw new StaffPayError(404, 'no_qr', 'No QR yet.');
  return decode(row.qr_photo);
}

function toAdvance(r: Record<string, unknown>): Advance {
  return {
    id: Number(r.id), userId: String(r.user_id), amountCents: Number(r.amount_cents), givenOn: String(r.given_on),
    source: r.source as AdvanceSource, note: (r.note as string) ?? null, givenBy: (r.given_by_name as string) ?? null,
    takenOffMonth: (r.taken_off_month as string) ?? null,
    forMonth: (r.for_month as string) ?? null,
  };
}

export function listAdvances(userId: string, db: Db = getDatabase()): Advance[] {
  ensureTables(db);
  return (db.prepare('SELECT * FROM staff_advances WHERE user_id = ? AND removed_at IS NULL ORDER BY given_on DESC, id DESC LIMIT 50').all(userId) as Record<string, unknown>[]).map(toAdvance);
}

export function giveAdvance(input: { userId: unknown; amount: unknown; source: unknown; note?: unknown; on?: unknown; forMonth?: string | null }, actor: Actor, db: Db = getDatabase()): Advance {
  ensureTables(db);
  const userId = String(input.userId ?? '');
  const person = staffRow(db, userId);
  const amount = cents(input.amount, 'Amount');
  if (amount === 0) throw new StaffPayError(400, 'bad_amount', 'Enter how much was given.');
  const source = String(input.source) as AdvanceSource;
  if (!ADVANCE_SOURCES.includes(source)) throw new StaffPayError(400, 'bad_source', 'Choose where the money came from.');
  const on = text(input.on, 10) ?? localDateInTimezone(new Date(), tenantTimezone());
  if (!DATE.test(on)) throw new StaffPayError(400, 'bad_date', 'Choose a date.');
  const note = text(input.note, 120);
  return withTxn(() => {
    let movementId: number | null = null;
    if (source === 'drawer') {
      const session = getOpenSession(db);
      if (!session) throw new StaffPayError(409, 'no_shift', 'No shift is open, so nothing can come from the drawer. Choose ABA, ACLEDA or cash.');
      if (!actor.id) throw new StaffPayError(401, 'no_user', 'Sign in again.');
      const what = input.forMonth ? `Staff wages ${input.forMonth}` : 'Staff advance';
      movementId = recordTillPayOut(db, { sessionId: session.id, usdCents: amount, khrRiel: 0, reason: `${what} · ${person.name}`.slice(0, 120), mediaId: null, userId: actor.id });
    }
    const id = Number(db.prepare(`
      INSERT INTO staff_advances (user_id, amount_cents, given_on, source, note, given_by, given_by_name, drawer_movement_id, created_at, for_month)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, amount, on, source, note, actor.id, actor.name, movementId, now(), input.forMonth ?? null).lastInsertRowid);
    return toAdvance(db.prepare('SELECT * FROM staff_advances WHERE id = ?').get(id) as Record<string, unknown>);
  });
}

/** A mistake can be removed while it is not yet taken off a salary. Drawer advances stay: the cash really left the drawer. */
export function removeAdvance(id: number, actor: Actor, db: Db = getDatabase()): void {
  ensureTables(db);
  const row = db.prepare('SELECT * FROM staff_advances WHERE id = ? AND removed_at IS NULL').get(id) as Record<string, unknown> | undefined;
  if (!row) throw new StaffPayError(404, 'no_advance', 'That advance is not there.');
  if (row.taken_off_month) throw new StaffPayError(409, 'taken_off', 'This advance was already taken off a salary.');
  if (row.source === 'drawer') throw new StaffPayError(409, 'from_drawer', 'This advance came from the drawer and is on the shift report, so it stays.');
  db.prepare('UPDATE staff_advances SET removed_at = ?, note = COALESCE(note, \'\') || ? WHERE id = ?').run(now(), ` (removed by ${actor.name})`, id);
}

export interface SalaryLine {
  userId: string;
  name: string;
  salaryCents: number;
  advancesCents: number;
  toPayCents: number;
  hasQr: boolean;
  qrLabel: string | null;
  /** Advances are bigger than the salary: the person owes the rest. */
  owesCents: number;
  permitExpires: string | null;
  paid: null | { cents: number; via: string; at: string; by: string | null; hasProof: boolean };
}

export interface SalaryMonth {
  month: string;
  /** The pay date (1st of the next month for pay day 1). */
  dueOn: string;
  lines: SalaryLine[];
  totals: { salaryCents: number; advancesCents: number; toPayCents: number; paidCents: number; leftCents: number };
}

export function prevMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** Taken off this month's salary: parts paid for this month, and advances given up to the end of it
 *  (an advance in December is taken off the December salary, never off November's). */
function countedFor(db: Db, userId: string, month: string): { id: number; amount_cents: number; for_month: string | null }[] {
  return db.prepare(`
    SELECT id, amount_cents, for_month FROM staff_advances
    WHERE user_id = ? AND removed_at IS NULL AND taken_off_month IS NULL
      AND (for_month = ? OR (for_month IS NULL AND substr(given_on, 1, 7) <= ?))
  `).all(userId, month, month) as { id: number; amount_cents: number; for_month: string | null }[];
}

function nextMonthDay(month: string, day: number): string {
  const [y, m] = month.split('-').map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The salary list for a worked month. Paid lines keep the numbers they were paid with. */
export function salaryMonth(month: string, db: Db = getDatabase()): SalaryMonth {
  ensureTables(db);
  if (!MONTH.test(month)) throw new StaffPayError(400, 'bad_month', 'Choose a month.');
  const payments = new Map((db.prepare('SELECT * FROM staff_salary_payments WHERE month = ?').all(month) as Record<string, unknown>[]).map((p) => [String(p.user_id), p]));
  const lines: SalaryLine[] = [];
  for (const p of listPay(db)) {
    const done = payments.get(p.userId);
    if (done) {
      lines.push({
        userId: p.userId, name: p.name, salaryCents: Number(done.salary_cents), advancesCents: Number(done.advances_cents),
        toPayCents: Number(done.paid_cents), hasQr: p.hasQr, qrLabel: p.qrLabel, owesCents: 0, permitExpires: p.permitExpires,
        paid: { cents: Number(done.paid_cents), via: String(done.paid_via), at: String(done.paid_at), by: (done.paid_by_name as string) ?? null, hasProof: Boolean(done.proof_photo) },
      });
      payments.delete(p.userId);
      continue;
    }
    if (p.salaryCents <= 0) continue;
    const adv = countedFor(db, p.userId, month).reduce((a, r) => a + Number(r.amount_cents), 0);
    lines.push({
      userId: p.userId, name: p.name, salaryCents: p.salaryCents, advancesCents: adv, toPayCents: Math.max(0, p.salaryCents - adv),
      hasQr: p.hasQr, qrLabel: p.qrLabel, owesCents: Math.max(0, adv - p.salaryCents), permitExpires: p.permitExpires, paid: null,
    });
  }
  // Paid to someone who has since left the staff list: still shown.
  for (const done of payments.values()) {
    const user = db.prepare('SELECT name FROM users WHERE id = ?').get(done.user_id) as { name: string } | undefined;
    lines.push({
      userId: String(done.user_id), name: user?.name ?? 'Former staff', salaryCents: Number(done.salary_cents), advancesCents: Number(done.advances_cents),
      toPayCents: Number(done.paid_cents), hasQr: false, qrLabel: null, owesCents: 0, permitExpires: null,
      paid: { cents: Number(done.paid_cents), via: String(done.paid_via), at: String(done.paid_at), by: (done.paid_by_name as string) ?? null, hasProof: Boolean(done.proof_photo) },
    });
  }
  const payDays = listPay(db).filter((p) => p.salaryCents > 0).map((p) => p.payDay);
  const dueDay = payDays.length ? Math.min(...payDays) : 1;
  const sum = (f: (l: SalaryLine) => number) => lines.reduce((a, l) => a + f(l), 0);
  const paidCents = sum((l) => (l.paid ? l.paid.cents : 0));
  const toPay = sum((l) => l.toPayCents);
  return {
    month,
    dueOn: nextMonthDay(month, dueDay),
    lines,
    totals: { salaryCents: sum((l) => l.salaryCents), advancesCents: sum((l) => l.advancesCents), toPayCents: toPay, paidCents, leftCents: toPay - paidCents },
  };
}

export function paySalary(input: { userId: unknown; month: unknown; via: unknown; proof?: unknown }, actor: Actor, db: Db = getDatabase()): SalaryMonth {
  ensureTables(db);
  const userId = String(input.userId ?? '');
  const month = String(input.month ?? '');
  if (!MONTH.test(month)) throw new StaffPayError(400, 'bad_month', 'Choose a month.');
  const via = String(input.via);
  if (!(PAID_VIA as readonly string[]).includes(via)) throw new StaffPayError(400, 'bad_via', 'Choose how it was paid.');
  const proof = cleanPhoto(input.proof);
  staffRow(db, userId);
  withTxn(() => {
    if (db.prepare('SELECT 1 FROM staff_salary_payments WHERE user_id = ? AND month = ?').get(userId, month)) {
      throw new StaffPayError(409, 'already_paid', 'This salary is already marked paid.');
    }
    const pay = getPay(userId, db);
    if (pay.salaryCents <= 0) throw new StaffPayError(400, 'no_salary', 'Add the salary first.');
    const advances = countedFor(db, userId, month);
    const adv = advances.reduce((a, r) => a + Number(r.amount_cents), 0);
    if (adv > pay.salaryCents) throw new StaffPayError(409, 'advance_too_big', `Advances are $${((adv - pay.salaryCents) / 100).toFixed(2)} more than the salary. Talk to the person first.`);
    db.prepare(`
      INSERT INTO staff_salary_payments (user_id, month, salary_cents, advances_cents, paid_cents, paid_via, proof_photo, paid_at, paid_by, paid_by_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, month, pay.salaryCents, adv, pay.salaryCents - adv, via, proof, now(), actor.id, actor.name);
    const mark = db.prepare('UPDATE staff_advances SET taken_off_month = ? WHERE id = ?');
    for (const a of advances) mark.run(month, a.id);
  });
  return salaryMonth(month, db);
}

/** Undo a Paid pressed by mistake: the advances come back as not yet taken off. */
export function undoSalary(userId: string, month: string, db: Db = getDatabase()): SalaryMonth {
  ensureTables(db);
  if (!MONTH.test(month)) throw new StaffPayError(400, 'bad_month', 'Choose a month.');
  withTxn(() => {
    const done = db.prepare('SELECT id FROM staff_salary_payments WHERE user_id = ? AND month = ?').get(userId, month);
    if (!done) throw new StaffPayError(404, 'not_paid', 'This salary is not marked paid.');
    db.prepare('DELETE FROM staff_salary_payments WHERE user_id = ? AND month = ?').run(userId, month);
    db.prepare('UPDATE staff_advances SET taken_off_month = NULL WHERE user_id = ? AND taken_off_month = ?').run(userId, month);
  });
  return salaryMonth(month, db);
}

export function salaryProof(userId: string, month: string, db: Db = getDatabase()): { mime: string; bytes: Buffer } {
  ensureTables(db);
  const row = db.prepare('SELECT proof_photo FROM staff_salary_payments WHERE user_id = ? AND month = ?').get(userId, month) as { proof_photo: string | null } | undefined;
  if (!row?.proof_photo) throw new StaffPayError(404, 'no_picture', 'No screenshot.');
  return decode(row.proof_photo);
}


/* ── Staff pay mini app (Ly / Thida): what is still owed to each person, paying wages in parts,
 * and advances. No limit on advances: Ly or Thida decide. ── */

export interface OwedMonth {
  month: string; dueOn: string; daysLate: number; salaryCents: number; paidCents: number; advancesCents: number; owedCents: number;
  /** First month only: started on this day, so wages are by days worked. */
  partFrom?: string; daysWorked?: number; daysInMonth?: number;
}
export interface OwedPerson {
  userId: string; name: string; salaryCents: number; payDay: number; startDate: string | null;
  months: OwedMonth[]; owedCents: number; oldestDaysLate: number;
  /** Advances given this month (taken off this month's salary when it is due). */
  advancesThisMonthCents: number;
  /** Paid in full for the last month that is due. */
  upToDate: boolean;
}
export interface OwedPage { today: string; month: string; totalOwedCents: number; people: OwedPerson[] }

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function settled(db: Db, userId: string, month: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM staff_salary_payments WHERE user_id = ? AND month = ?').get(userId, month));
}

function owedMonth(db: Db, p: StaffPay, month: string, today: string): OwedMonth {
  const rows = countedFor(db, p.userId, month);
  const paid = rows.filter((r) => r.for_month === month).reduce((a, r) => a + Number(r.amount_cents), 0);
  const adv = rows.filter((r) => r.for_month !== month).reduce((a, r) => a + Number(r.amount_cents), 0);
  const dueOn = nextMonthDay(month, p.payDay);
  let salary = p.salaryCents;
  let part: Pick<OwedMonth, 'partFrom' | 'daysWorked' | 'daysInMonth'> = {};
  if (p.startDate && p.startDate.slice(0, 7) === month && Number(p.startDate.slice(8, 10)) > 1) {
    const [y, m] = month.split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const worked = dim - Number(p.startDate.slice(8, 10)) + 1;
    salary = Math.round((p.salaryCents * worked) / dim);
    part = { partFrom: p.startDate, daysWorked: worked, daysInMonth: dim };
  }
  return { month, dueOn, daysLate: Math.max(0, daysBetween(dueOn, today)), salaryCents: salary, paidCents: paid, advancesCents: adv, owedCents: salary - paid - adv, ...part };
}

/** Months whose wages are due (worked months before this one), from when wages are tracked. */
function dueMonths(db: Db, userId: string, current: string): string[] {
  const row = db.prepare('SELECT tracked_from, start_date FROM staff_pay WHERE user_id = ?').get(userId) as { tracked_from: string | null; start_date: string | null } | undefined;
  const firstPart = db.prepare('SELECT MIN(for_month) AS m FROM staff_advances WHERE user_id = ? AND for_month IS NOT NULL AND removed_at IS NULL').get(userId) as { m: string | null };
  // With a start date, nothing is owed before the month they started (unless a payment says otherwise).
  const start = row?.start_date && DATE.test(row.start_date) ? row.start_date.slice(0, 7) : null;
  let from = start
    ? [start, firstPart.m].filter((x): x is string => !!x && MONTH.test(x)).sort()[0]
    : [row?.tracked_from, firstPart.m].filter((x): x is string => !!x && MONTH.test(x)).sort()[0] ?? prevMonth(current);
  const out: string[] = [];
  for (let i = 0; from < current && i < 24; i++) { out.push(from); from = nextMonth(from); }
  return out;
}

export function owedPage(today: string = localDateInTimezone(new Date(), tenantTimezone()), db: Db = getDatabase()): OwedPage {
  ensureTables(db);
  const current = today.slice(0, 7);
  const people: OwedPerson[] = [];
  for (const p of listPay(db)) {
    if (p.salaryCents <= 0) continue;
    const months = dueMonths(db, p.userId, current).filter((m) => !settled(db, p.userId, m)).map((m) => owedMonth(db, p, m, today));
    const owed = months.reduce((a, m) => a + Math.max(0, m.owedCents), 0);
    const advThis = (db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS c FROM staff_advances WHERE user_id = ? AND removed_at IS NULL AND taken_off_month IS NULL AND for_month IS NULL AND substr(given_on, 1, 7) = ?`).get(p.userId, current) as { c: number }).c;
    people.push({
      userId: p.userId, name: p.name, salaryCents: p.salaryCents, payDay: p.payDay, startDate: p.startDate, months: months.filter((m) => m.owedCents !== 0),
      owedCents: owed, oldestDaysLate: months.filter((m) => m.owedCents > 0).reduce((a, m) => Math.max(a, m.daysLate), 0),
      advancesThisMonthCents: Number(advThis), upToDate: months.every((m) => m.owedCents <= 0),
    });
  }
  people.sort((a, b) => b.oldestDaysLate - a.oldestDaysLate || b.owedCents - a.owedCents || a.name.localeCompare(b.name));
  return { today, month: current, totalOwedCents: people.reduce((a, p) => a + p.owedCents, 0), people };
}

/** Pay someone: part of the wages owed for a month, or an advance. From the drawer it is also a
 *  pay-out of the open shift. When a month's wages are fully paid, that month is marked paid. */
export function payStaff(input: { userId: unknown; amount: unknown; source: unknown; kind: unknown; month?: unknown; note?: unknown }, actor: Actor, db: Db = getDatabase(), today: string = localDateInTimezone(new Date(), tenantTimezone())): { paid: Advance; page: OwedPage } {
  ensureTables(db);
  const userId = String(input.userId ?? '');
  staffRow(db, userId);
  const kind = String(input.kind ?? '');
  if (kind !== 'wages' && kind !== 'advance') throw new StaffPayError(400, 'bad_kind', 'Wages owed or advance?');
  if (kind === 'advance') {
    const paid = giveAdvance({ userId, amount: input.amount, source: input.source, note: input.note, on: today }, actor, db);
    return { paid, page: owedPage(today, db) };
  }
  const p = getPay(userId, db);
  if (p.salaryCents <= 0) throw new StaffPayError(400, 'no_salary', 'The owner has to add this person\'s salary first.');
  const due = dueMonths(db, userId, today.slice(0, 7)).filter((m) => !settled(db, userId, m)).map((m) => owedMonth(db, p, m, today)).filter((m) => m.owedCents > 0);
  const month = input.month ? String(input.month) : due[0]?.month;
  const target = due.find((m) => m.month === month);
  if (!month || !target) throw new StaffPayError(409, 'nothing_owed', 'Nothing is owed for that month. Choose Staff borrows money instead.');
  const amount = cents(input.amount, 'Amount');
  if (amount > target.owedCents) {
    throw new StaffPayError(409, 'more_than_owed', `Only $${(target.owedCents / 100).toFixed(2)} is owed for ${monthName(month)}. Pay that. The rest is money the staff borrows.`);
  }
  const paid = withTxn(() => {
    const made = giveAdvance({ userId, amount: input.amount, source: input.source, note: input.note, forMonth: month, on: today }, actor, db);
    if (amount === target.owedCents) {
      const rows = countedFor(db, userId, month);
      const parts = rows.filter((r) => r.for_month === month).reduce((a, r) => a + Number(r.amount_cents), 0);
      const adv = rows.filter((r) => r.for_month !== month).reduce((a, r) => a + Number(r.amount_cents), 0);
      db.prepare(`
        INSERT INTO staff_salary_payments (user_id, month, salary_cents, advances_cents, paid_cents, paid_via, proof_photo, paid_at, paid_by, paid_by_name)
        VALUES (?, ?, ?, ?, ?, 'parts', NULL, ?, ?, ?)
      `).run(userId, month, p.salaryCents, adv, parts, now(), actor.id, actor.name);
      const mark = db.prepare('UPDATE staff_advances SET taken_off_month = ? WHERE id = ?');
      for (const r of rows) mark.run(month, r.id);
    }
    return made;
  });
  return { paid, page: owedPage(today, db) };
}

export function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** One person's payments, newest first: wages parts, advances and months marked paid. */
export interface PayHistoryItem { on: string; kind: 'wages' | 'advance' | 'month_paid'; month: string | null; amountCents: number; source: string; by: string | null; note: string | null }
export function payHistory(userId: string, db: Db = getDatabase()): { name: string; items: PayHistoryItem[] } {
  ensureTables(db);
  const person = staffRow(db, userId);
  const items: PayHistoryItem[] = (db.prepare('SELECT * FROM staff_advances WHERE user_id = ? AND removed_at IS NULL ORDER BY given_on DESC, id DESC LIMIT 60').all(userId) as Record<string, unknown>[]).map((r) => ({
    on: String(r.given_on), kind: r.for_month ? 'wages' : 'advance', month: (r.for_month as string) ?? (r.taken_off_month as string) ?? null,
    amountCents: Number(r.amount_cents), source: String(r.source), by: (r.given_by_name as string) ?? null, note: (r.note as string) ?? null,
  }));
  for (const s of db.prepare("SELECT * FROM staff_salary_payments WHERE user_id = ? ORDER BY month DESC LIMIT 12").all(userId) as Record<string, unknown>[]) {
    items.push({ on: String(s.paid_at).slice(0, 10), kind: 'month_paid', month: String(s.month), amountCents: Number(s.paid_cents), source: String(s.paid_via), by: (s.paid_by_name as string) ?? null, note: null });
  }
  items.sort((a, b) => b.on.localeCompare(a.on));
  return { name: person.name, items };
}
