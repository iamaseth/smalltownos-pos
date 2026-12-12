/**
 * BackStreet Office — bank reconciliation (owner only). Read only.
 *
 * Starts from the bank: every message the bank sent for the period, and what it was —
 * a QR sale (matched to its ticket), a card payout, a cash deposit, or something explained.
 * What is left is "not explained yet". Then the other way round: money the POS says should
 * reach the bank but has not yet (QR with no money, envelopes in the safe, card days not paid out).
 */
import { getDatabase, parseDbTimestamp } from '../db';
import { tenantTimezone } from '../routes/cash-closures';
import { bankCheck, exchangeRate } from './bank-check';
import { cardPage } from './office-card';
import { depositsPage } from './office-deposits';
import { explanationsFor, REASONS } from './office-explain';

type Db = ReturnType<typeof getDatabase>;

export type BankLineKind = 'qr' | 'qr_rung_other' | 'card' | 'card_unconfirmed' | 'cash_deposit' | 'explained' | 'unexplained';

export interface BankRecLine {
  key: string;            // b:<depositId>, for explanations
  date: string;           // business date
  time: string;           // local HH:MM
  amount: number; currency: string; usd: number;
  kind: BankLineKind;
  /** What it was, in plain words: table and order for a QR sale, the days for a card payout... */
  detail: string;
  reason?: string;
}

export interface BankRec {
  from: string; to: string; rate: number;
  coverage: { first: string | null; last: string | null; messages: number };
  arrived: { usd: number; count: number };
  explained: { usd: number; count: number };
  open: { usd: number; count: number };
  byKind: Record<BankLineKind, { usd: number; count: number }>;
  lines: BankRecLine[];
  onTheWay: {
    qrNoMoney: { usd: number; count: number };
    inSafe: { usd: number; khr: number; count: number };
    card: { usd: number; days: number };
  };
  aba: { usd: number; khr: number; count: number };
  reasons: { code: string; label: string }[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function clock(at: string, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parseDbTimestamp(at));
}

function localDate(at: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(parseDbTimestamp(at));
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function bankReconciliation(from: string, to: string, db: Db = getDatabase()): BankRec {
  const tz = tenantTimezone();
  const bc = bankCheck(from, to, db);
  const rate = bc.rate || exchangeRate(db);
  const lines: BankRecLine[] = [];

  // Cash deposits recorded in Office at ACLEDA, to recognise the bank line they made.
  // One bank line per receipt: a deposit made in parts shows up as several bank lines.
  const cashDeposits = db.prepare(`
    SELECT COALESCE(r.id, -d.id) AS id, d.deposited_on, COALESCE(r.usd_cents, d.usd_cents) AS usd_cents, COALESCE(r.khr_riel, d.khr_riel) AS khr_riel
    FROM office_deposits d LEFT JOIN office_deposit_receipts r ON r.deposit_id = d.id
    WHERE d.undone_at IS NULL AND d.bank = 'ACLEDA'
  `).all() as { id: number; deposited_on: string; usd_cents: number; khr_riel: number }[];
  const usedCash = new Set<number>();

  const explainedByDate = new Map<string, ReturnType<typeof explanationsFor>>();
  const explanations = (date: string) => {
    let m = explainedByDate.get(date);
    if (!m) { m = explanationsFor(date, db); explainedByDate.set(date, m); }
    return m;
  };

  let qrNoMoneyUsd = 0;
  let qrNoMoneyCount = 0;
  for (const day of bc.days) {
    for (const l of day.lines) {
      if (l.status === 'no_money') { qrNoMoneyUsd += l.posAmount ?? 0; qrNoMoneyCount += 1; continue; }
      if (l.bankAmount === undefined || l.depositId === undefined) continue;
      const amt = l.bankAmount;
      const usd = l.bankCurrency === 'KHR' ? l.bankAmount / rate : l.bankAmount;
      const base = { key: `b:${l.depositId}`, date: day.date, time: clock(l.time, tz), amount: l.bankAmount, currency: l.bankCurrency || 'USD', usd: r2(usd) };
      const where = [l.table, l.order].filter(Boolean).join(' · ');
      if (l.status === 'matched' || l.status === 'tip' || l.status === 'together') { lines.push({ ...base, kind: 'qr', detail: where }); continue; }
      if (l.status === 'wrong_method') { lines.push({ ...base, kind: 'qr_rung_other', detail: [where, l.method].filter(Boolean).join(' · ') }); continue; }
      // Money with no ticket: a cash deposit, an explanation, or still open.
      const cash = cashDeposits.find((d) => !usedCash.has(d.id)
        && (l.bankCurrency === 'KHR' ? d.khr_riel === Math.round(amt) && d.usd_cents === 0 : d.usd_cents === Math.round(amt * 100))
        && d.deposited_on >= addDays(day.date, -1) && d.deposited_on <= addDays(day.date, 1));
      if (cash) { usedCash.add(cash.id); lines.push({ ...base, kind: 'cash_deposit', detail: cash.deposited_on }); continue; }
      const e = explanations(day.date).get(base.key);
      if (e) { lines.push({ ...base, kind: 'explained', detail: e.note ?? '', reason: e.reason }); continue; }
      lines.push({ ...base, kind: 'unexplained', detail: '' });
    }
  }

  // Card payouts: separate bank messages from the card agent.
  const [startUtc, endUtc] = [`${addDays(from, -1)} 00:00:00`, `${addDays(to, 2)} 00:00:00`];
  const payouts = db.prepare(`
    SELECT d.id, d.paid_at, d.amount, d.currency, p.from_date, p.to_date
    FROM bank_deposits d
    LEFT JOIN office_card_payouts p ON p.deposit_id = d.id AND p.undone_at IS NULL
    WHERE d.kind = 'card_payout' AND d.paid_at >= ? AND d.paid_at < ?
    ORDER BY d.paid_at
  `).all(startUtc, endUtc) as { id: number; paid_at: string; amount: number; currency: string; from_date: string | null; to_date: string | null }[];
  for (const p of payouts) {
    const date = localDate(p.paid_at, tz);
    if (date < from || date > to) continue;
    const usd = p.currency === 'KHR' ? p.amount / rate : p.amount;
    lines.push({
      key: `b:${p.id}`, date, time: clock(p.paid_at, tz), amount: Number(p.amount), currency: p.currency, usd: r2(usd),
      kind: p.from_date ? 'card' : 'card_unconfirmed',
      detail: p.from_date ? (p.from_date === p.to_date ? p.from_date : `${p.from_date} – ${p.to_date}`) : '',
    });
  }
  lines.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  const byKind = Object.fromEntries((['qr', 'qr_rung_other', 'card', 'card_unconfirmed', 'cash_deposit', 'explained', 'unexplained'] as BankLineKind[])
    .map((k) => [k, { usd: 0, count: 0 }])) as BankRec['byKind'];
  for (const l of lines) { byKind[l.kind].usd = r2(byKind[l.kind].usd + l.usd); byKind[l.kind].count += 1; }
  const open = lines.filter((l) => l.kind === 'unexplained' || l.kind === 'card_unconfirmed');
  const sum = (ls: BankRecLine[]) => r2(ls.reduce((s, l) => s + l.usd, 0));

  // On its way: envelopes in the safe and card days not paid out (as of now), QR with no money (in the period).
  const dep = depositsPage(db);
  const card = cardPage(db);
  const aba = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(usd_cents), 0) AS usd, COALESCE(SUM(khr_riel), 0) AS khr FROM office_deposits WHERE undone_at IS NULL AND bank = 'ABA' AND deposited_on BETWEEN ? AND ?`)
    .get(from, to) as { n: number; usd: number; khr: number };
  return {
    from, to, rate,
    coverage: { first: bc.coverage.first, last: bc.coverage.last, messages: bc.coverage.deposits },
    arrived: { usd: sum(lines), count: lines.length },
    explained: { usd: r2(sum(lines) - sum(open)), count: lines.length - open.length },
    open: { usd: sum(open), count: open.length },
    byKind,
    lines,
    onTheWay: {
      qrNoMoney: { usd: r2(qrNoMoneyUsd), count: qrNoMoneyCount },
      inSafe: { usd: r2(dep.inSafe.reduce((s, e) => s + e.usdCents, 0) / 100), khr: dep.inSafe.reduce((s, e) => s + e.khrRiel, 0), count: dep.inSafe.length },
      card: { usd: r2(card.waiting.reduce((s, w) => s + w.salesCents, 0) / 100), days: card.waiting.length },
    },
    aba: { usd: Number(aba.usd) / 100, khr: Number(aba.khr), count: Number(aba.n) },
    reasons: REASONS.bank,
  };
}
