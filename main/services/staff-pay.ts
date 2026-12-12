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
  ready.add(db);
}

export interface Actor { id: string | null; name: string }

export interface StaffPay {
  userId: string;
  name: string;
  role: string;
  salaryCents: number;
  payDay: number;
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
}

function toPay(db: Db, user: { id: string; name: string; role: string }, row: PayRow | undefined): StaffPay {
  return {
    userId: String(user.id),
    name: user.name,
    role: user.role,
    salaryCents: Number(row?.salary_cents ?? 0),
    payDay: Number(row?.pay_day ?? 1),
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
  db.prepare(`
    INSERT INTO staff_pay (user_id, salary_cents, pay_day, phone, telegram, qr_label, is_foreign, permit_expires, paper_contract, paper_id, paper_permit, updated_at, updated_by_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET salary_cents = excluded.salary_cents, pay_day = excluded.pay_day, phone = excluded.phone,
      telegram = excluded.telegram, qr_label = excluded.qr_label, is_foreign = excluded.is_foreign, permit_expires = excluded.permit_expires,
      paper_contract = excluded.paper_contract, paper_id = excluded.paper_id, paper_permit = excluded.paper_permit,
      updated_at = excluded.updated_at, updated_by_name = excluded.updated_by_name
  `).run(userId, values.salary, values.payDay, values.phone, values.telegram, values.qrLabel, values.foreign, values.permit,
    values.contract, values.id, values.paperPermit, now(), actor.name);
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
  };
}

export function listAdvances(userId: string, db: Db = getDatabase()): Advance[] {
  ensureTables(db);
  return (db.prepare('SELECT * FROM staff_advances WHERE user_id = ? AND removed_at IS NULL ORDER BY given_on DESC, id DESC LIMIT 50').all(userId) as Record<string, unknown>[]).map(toAdvance);
}

export function giveAdvance(input: { userId: unknown; amount: unknown; source: unknown; note?: unknown; on?: unknown }, actor: Actor, db: Db = getDatabase()): Advance {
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
      movementId = recordTillPayOut(db, { sessionId: session.id, usdCents: amount, khrRiel: 0, reason: `Staff advance · ${person.name}`.slice(0, 120), mediaId: null, userId: actor.id });
    }
    const id = Number(db.prepare(`
      INSERT INTO staff_advances (user_id, amount_cents, given_on, source, note, given_by, given_by_name, drawer_movement_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(userId, amount, on, source, note, actor.id, actor.name, movementId, now()).lastInsertRowid);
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
    const adv = p.openAdvancesCents;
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
    const advances = db.prepare('SELECT id, amount_cents FROM staff_advances WHERE user_id = ? AND removed_at IS NULL AND taken_off_month IS NULL').all(userId) as { id: number; amount_cents: number }[];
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
