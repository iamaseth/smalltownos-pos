import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDatabase } from '../db';
import { requirePermission } from '../services/authorization';
import { OfficeError, confirmSameGuest, explainLine, officeDay, officeToday, officeWeek } from '../services/office-day';
import { undoExplanation } from '../services/office-explain';
import { CardError, cardPage, confirmPayout, setCardFeePercent, undoPayout } from '../services/office-card';
import { BankCheckError, setCardPayoutSenders } from '../services/bank-check';
import { BooksError, booksDay, booksMonth, booksSettings, menuGroups, profitAndLoss, saveBooksSettings, taxMonth } from '../services/office-books';
import { receivables } from '../services/office-receivables';
import { bankReconciliation } from '../services/office-bankrec';
import { DepositAppError, CODE_MINUTES, allowedPeople, createCode, listPhones, removePhone } from '../services/deposit-app';
import QRCode from 'qrcode';
import { OFFICE_ACCOUNTS } from '../../shared/office-accounts';
import { MoneyError, moneyOutDay, owedBills, spending } from '../services/office-money';
import { PurchasingError } from '../services/purchasing';
import { payBill } from '../services/purchase-payments';
import { SalesReportError, salesReport } from '../services/sales-report';
import { PartnersError, addPartnerLoan, approveMonth, askPartners, partnersPage, removePartnerLoan, setReserve, undoMonth } from '../services/partners';
import { cashierPerformance } from '../services/office-performance';
import { ShiftDetailError, shiftDetail } from '../services/cashier-shifts';
import { PAYER_KINDS, PayerError, accounts, addPayer, listPayers, removePayer, setAccountName } from '../services/office-payers';
import { DepositError, depositsPage, receiptPhoto, saveDeposit, setDepositsStart, undoDeposit } from '../services/office-deposits';
import { listSignIns } from '../services/sign-in-log';

/**
 * BackStreet Office (/office): the owner's money pages. Owner only, checked here on the server for
 * every request: the shared till login, managers, cashiers and staff phones are refused.
 */
const router = Router();

const officeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Wait a minute.', code: 'too_many' },
});

router.use(officeLimiter);
router.use(requirePermission('office.manage'));
router.use((req: Request, res: Response, next) => {
  // Staff phones (QR card links) never reach Office, even for an owner's own phone link.
  if ((req as unknown as { user?: { phoneLink?: unknown } }).user?.phoneLink) {
    res.status(403).json({ error: 'Office is not available on a staff phone link', code: 'phone_link' });
    return;
  }
  next();
});

function fail(res: Response, error: unknown): void {
  if (error instanceof OfficeError || error instanceof DepositError || error instanceof CardError || error instanceof BankCheckError || error instanceof MoneyError || error instanceof BooksError || error instanceof DepositAppError || error instanceof PayerError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof PurchasingError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code ?? 'purchasing' });
    return;
  }
  console.error('[Office]', error);
  res.status(500).json({ error: 'Something went wrong' });
}

router.get('/me', (req: Request, res: Response) => {
  const user = (req as unknown as { user?: { name?: string; role?: string } }).user;
  res.json({ ok: true, role: user?.role ?? null, today: officeToday() });
});

router.get('/day', (req: Request, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
    res.json(officeDay(date));
  } catch (error) {
    fail(res, error);
  }
});

function who(req: Request): { id: string | null; name: string } {
  const user = (req as unknown as { user?: { userId?: string | number; email?: string } }).user;
  const id = user?.userId != null ? String(user.userId) : null;
  const row = id ? getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name?: string } | undefined : undefined;
  return { id, name: row?.name || user?.email || 'Owner' };
}

/** Office → Cashiers: each person's shifts, drawer over/short and QR not received for a month. */
// Office → Partners: profit split, partner loans, asking partners for money (owner only, like all Office).
const partnersBy = (req: Request) => {
  const id = String((req as unknown as { user?: { userId?: string | number } }).user?.userId ?? '');
  return (getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(id) as { name?: string } | undefined)?.name ?? 'Owner';
};
const partnersFail = (res: Response, e: unknown) => { if (e instanceof PartnersError) { res.status(e.statusCode).json({ error: e.message }); return; } fail(res, e); };
router.get('/partners', (_req: Request, res: Response) => { try { res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/loans', (req: Request, res: Response) => { try { addPartnerLoan(req.body ?? {}, partnersBy(req), officeToday()); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/loans/:id/remove', (req: Request, res: Response) => { try { removePartnerLoan(Number(req.params.id)); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/calls', (req: Request, res: Response) => { try { askPartners(req.body ?? {}, partnersBy(req), officeToday()); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/reserve', (req: Request, res: Response) => { try { setReserve(req.body?.pct); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/months/:month/approve', (req: Request, res: Response) => { try { approveMonth(String(req.params.month), partnersBy(req), officeToday(), { costsChecked: req.body?.costsChecked === true }); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });
router.post('/partners/months/:month/undo', (req: Request, res: Response) => { try { undoMonth(String(req.params.month)); res.json(partnersPage(officeToday())); } catch (e) { partnersFail(res, e); } });

// Office → Reports → Sales: ?from=YYYY-MM-DD&to=YYYY-MM-DD&compare=previous|last_year|none
router.get('/sales-report', (req: Request, res: Response) => {
  try {
    res.json(salesReport({ from: req.query.from, to: req.query.to, compare: req.query.compare }));
  } catch (error) {
    if (error instanceof SalesReportError) { res.status(error.statusCode).json({ error: error.message }); return; }
    fail(res, error);
  }
});

router.get('/cashiers', (req: Request, res: Response) => {
  try {
    const today = officeToday();
    const month = typeof req.query.month === 'string' ? req.query.month : today.slice(0, 7);
    res.json(cashierPerformance(month, today));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/cashiers/shift/:id', (req: Request, res: Response) => {
  try {
    res.json(shiftDetail(Number(req.params.id), String(req.query.date || '')));
  } catch (error) {
    if (error instanceof ShiftDetailError) { res.status(error.statusCode).json({ error: error.message }); return; }
    fail(res, error);
  }
});

router.get('/week', (req: Request, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
    res.json(officeWeek(date));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/explain', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(explainLine({ date: body.date, key: body.key, reason: body.reason, note: body.note, withLinks: body.withLinks }, who(req)));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/explain/same-guest', (req: Request, res: Response) => {
  try {
    const body = req.body ?? {};
    res.json(confirmSameGuest({ date: body.date, ticketKey: body.ticketKey, bankKey: body.bankKey }, who(req)));
  } catch (e) { fail(res, e); }
});

router.post('/explain/:id/undo', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OfficeError(400, 'bad_id', 'Choose an explanation.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) || null : null;
    if (!undoExplanation(id, who(req), note)) throw new OfficeError(404, 'not_found', 'That explanation was already undone.');
    const date = typeof body.date === 'string' ? body.date : officeToday();
    res.json(officeDay(date));
  } catch (error) {
    fail(res, error);
  }
});

function sendReceipt(res: Response, photo: { mime: string; bytes: Buffer }): void {
  res.setHeader('Content-Type', photo.mime);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(photo.bytes);
}

// Known payers and money accounts (QR stands).
function accountsPage() {
  return { payers: listPayers(), kinds: PAYER_KINDS, ...accounts() };
}

router.get('/accounts', (_req: Request, res: Response) => {
  try {
    res.json(accountsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/payers', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    addPayer({ bankName: body.bankName, who: body.who, kind: body.kind }, who(req).name);
    res.json(accountsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/payers/:id/remove', (req: Request, res: Response) => {
  try {
    removePayer(Number(req.params.id));
    res.json(accountsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/accounts/name', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    setAccountName(body.stand, body.name);
    res.json(accountsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.get('/deposits', (_req: Request, res: Response) => {
  try {
    res.json(depositsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/deposits', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    saveDeposit({
      bank: body.bank, on: body.on, usdCents: body.usdCents, khrRiel: body.khrRiel,
      sessionIds: body.sessionIds, photo: body.photo, note: body.note,
    }, who(req));
    res.json(depositsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/deposits/start', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    setDepositsStart(body.date ?? null);
    res.json(depositsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/deposits/:id/undo', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OfficeError(400, 'bad_id', 'Choose a deposit.');
    const body = (req.body ?? {}) as Record<string, unknown>;
    undoDeposit(id, who(req), typeof body.note === 'string' ? body.note.trim().slice(0, 500) || null : null);
    res.json(depositsPage());
  } catch (error) {
    fail(res, error);
  }
});

router.get('/deposits/:id/receipt', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OfficeError(400, 'bad_id', 'Choose a deposit.');
    const index = Number(req.query.i ?? 0);
    sendReceipt(res, receiptPhoto(id, Number.isInteger(index) && index >= 0 && index < 10 ? index : 0));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/card', (_req: Request, res: Response) => {
  try {
    res.json(cardPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/card/settings', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.senders !== undefined) setCardPayoutSenders(body.senders);
    if (body.feePercent !== undefined) setCardFeePercent(body.feePercent);
    res.json(cardPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/card/confirm', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    confirmPayout({ depositId: body.depositId, from: body.from, to: body.to, note: body.note }, who(req));
    res.json(cardPage());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/card/:id/undo', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new OfficeError(400, 'bad_id', 'Choose a confirmation.');
    undoPayout(id, who(req));
    res.json(cardPage());
  } catch (error) {
    fail(res, error);
  }
});

router.get('/money', (req: Request, res: Response) => {
  try {
    const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
    res.json({ day: moneyOutDay(date), owed: owedBills(officeToday()), spending: spending(date) });
  } catch (error) {
    fail(res, error);
  }
});

// Office pays an owed bill by QR from the bank app: the screenshot is the proof (a reference is optional).
// Cash from the till is paid on the phone (Purchasing), where the cashier types their PIN.
router.post('/owed/:id/paid', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { fail(res, new OfficeError(400, 'bad_id', 'Choose a bill.')); return; }
  const me = who(req);
  if (!me.id) { fail(res, new OfficeError(401, 'no_user', 'Sign in again.')); return; }
  payBill(getDatabase(), id, { method: 'qr', reference: req.body?.reference, photo: req.body?.photo }, me.id)
    .then(() => {
      const date = typeof req.query.date === 'string' ? req.query.date : officeToday();
      res.json({ day: moneyOutDay(date), owed: owedBills(officeToday()), spending: spending(date) });
    })
    .catch((error) => fail(res, error));
});

function booksPage(date: string) {
  return { day: booksDay(date), settings: booksSettings(), groups: menuGroups(), accounts: OFFICE_ACCOUNTS };
}

router.get('/books', (req: Request, res: Response) => {
  try {
    res.json(booksPage(typeof req.query.date === 'string' ? req.query.date : officeToday()));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/books/month', (req: Request, res: Response) => {
  try {
    const today = officeToday();
    res.json(booksMonth(typeof req.query.date === 'string' ? req.query.date : today, today));
  } catch (error) {
    fail(res, error);
  }
});

router.post('/books/settings', (req: Request, res: Response) => {
  try {
    saveBooksSettings(req.body);
    res.json(booksPage(typeof req.query.date === 'string' ? req.query.date : officeToday()));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/reports/pl', (req: Request, res: Response) => {
  try {
    const today = officeToday();
    res.json(profitAndLoss(typeof req.query.date === 'string' ? req.query.date : today, today));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/tax', (req: Request, res: Response) => {
  try {
    const today = officeToday();
    res.json(taxMonth(typeof req.query.date === 'string' ? req.query.date : today, today));
  } catch (error) {
    fail(res, error);
  }
});

/** "YYYY-MM-DD" (a real date), checked without a pattern so nothing typed into the address can slow it down. */
function isDayText(value: string): boolean {
  if (value.length !== 10 || value[4] !== '-' || value[7] !== '-') return false;
  for (const i of [0, 1, 2, 3, 5, 6, 8, 9]) { const c = value.charCodeAt(i); if (c < 48 || c > 57) return false; }
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}

router.get('/bankrec', (req: Request, res: Response) => {
  try {
    const today = officeToday();
    const asked = req.query.date;
    const date = typeof asked === 'string' && isDayText(asked) ? asked : today;
    const from = `${date.slice(0, 8)}01`;
    const end = new Date(`${from}T12:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1); end.setUTCDate(0);
    const last = end.toISOString().slice(0, 10);
    res.json(bankReconciliation(from, last < today ? last : today));
  } catch (error) {
    fail(res, error);
  }
});

router.get('/deposit-phones', (_req: Request, res: Response) => {
  try {
    res.json({ people: allowedPeople(), phones: listPhones(), minutes: CODE_MINUTES });
  } catch (error) {
    fail(res, error);
  }
});

// A one-time code (10 minutes) for one person's phone: shown as a QR, a link to send and a code to type.
router.post('/deposit-phones/code', async (req: Request, res: Response) => {
  try {
    const made = createCode((req.body ?? {}).userId, who(req).name);
    const origin = `${req.protocol}://${req.get('host')}`;
    const link = `${origin}/deposit#e=${made.code}`;
    const qr = await QRCode.toDataURL(link, { margin: 1, width: 320 });
    res.json({ code: `${made.code.slice(0, 4)}-${made.code.slice(4)}`, link, qr, expiresMs: made.expiresMs, name: made.name });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/deposit-phones/:id/remove', (req: Request, res: Response) => {
  try {
    removePhone(req.params.id);
    res.json({ people: allowedPeople(), phones: listPhones(), minutes: CODE_MINUTES });
  } catch (error) {
    fail(res, error);
  }
});

router.get('/receivables', (_req: Request, res: Response) => {
  try {
    res.json(receivables());
  } catch (error) {
    fail(res, error);
  }
});

/** Sign-ins: email-and-password sign-ins, phone-app PINs, wrong register PINs, anything from an unusual address. */
router.get('/signins', (req: Request, res: Response) => {
  try {
    res.json(listSignIns(getDatabase(), Number(req.query.days) || 30));
  } catch (error) {
    fail(res, error);
  }
});

export const officeRoutes = router;
