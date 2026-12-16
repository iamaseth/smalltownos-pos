/**
 * BackStreet Office — Known payers and money accounts.
 *
 * Known payers: a short owner-only list of business-side people (partners, owners, the cashier who
 * sends envelope cash by phone, the card company…). The bank check normally drops every payer name
 * while reading a message. A sender on this list is the one exception: the message is linked to the
 * list entry (its id, never the name), so Sales check can label it ("Owner or partner money ·
 * Thida") instead of asking the owner to explain it. Guests' names are still never kept.
 *
 * Accounts: each ACLEDA message names the QR stand it was paid at. The owner gives each stand a
 * name (night QR, day QR); Office shows per stand how far the uploaded messages go.
 */
import { getDatabase } from '../db';

type Db = ReturnType<typeof getDatabase>;

export class PayerError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

/** What a known payer's money usually is. Codes are bank explanation reasons (office-explain). */
export const PAYER_KINDS: { code: string; label: string }[] = [
  { code: 'owner_money', label: 'Owner or partner money' },
  { code: 'own_transfer', label: 'Moved from our other account' },
  { code: 'envelope_cash', label: 'Envelope cash sent by phone' },
  { code: 'card_payout', label: 'Card payout' },
  { code: 'supplier_refund', label: 'Supplier refund' },
  { code: 'other', label: 'Other' },
];

export interface KnownPayer {
  id: number;
  /** The name as the bank writes it (typed by the owner). */
  bankName: string;
  /** Who it is, in the owner's words (Thida · partner). */
  who: string;
  kind: string;
  kindLabel: string;
  /** Bank messages from this payer saved so far. */
  seen: number;
}

const ready = new WeakSet<object>();

function ensureTable(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS office_known_payers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_key TEXT NOT NULL UNIQUE,
      bank_name TEXT NOT NULL,
      who TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_by_name TEXT,
      removed_at TEXT
    );
  `);
  ready.add(db);
}

/**
 * The same person is written several ways: "CHENDA KEO", "096***4547 Keo Chenda". The key drops
 * masked phone numbers and punctuation and sorts the words, so all of those give "CHENDA KEO".
 */
export function payerKey(name: string): string {
  return String(name || '')
    .toUpperCase()
    .replace(/[.,;:()"']/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/[\d*]/.test(w))
    .sort()
    .join(' ')
    .slice(0, 120);
}

/** Active payers by name key, for the bank reader. */
export function payerKeys(db: Db = getDatabase()): Map<string, { id: number; kind: string }> {
  ensureTable(db);
  const rows = db.prepare('SELECT id, name_key, kind FROM office_known_payers WHERE removed_at IS NULL').all() as { id: number; name_key: string; kind: string }[];
  return new Map(rows.map((r) => [r.name_key, { id: Number(r.id), kind: r.kind }]));
}

const kindLabel = (code: string) => PAYER_KINDS.find((k) => k.code === code)?.label ?? code;

export function listPayers(db: Db = getDatabase()): KnownPayer[] {
  ensureTable(db);
  const hasCol = (db.prepare("SELECT name FROM pragma_table_info('bank_deposits') WHERE name = 'known_id'").get() as { name?: string } | undefined)?.name;
  const rows = db.prepare(`
    SELECT p.id, p.bank_name, p.who, p.kind${hasCol ? ', (SELECT COUNT(*) FROM bank_deposits d WHERE d.known_id = p.id) AS seen' : ', 0 AS seen'}
    FROM office_known_payers p WHERE p.removed_at IS NULL ORDER BY p.who COLLATE NOCASE
  `).all() as { id: number; bank_name: string; who: string; kind: string; seen: number }[];
  return rows.map((r) => ({ id: Number(r.id), bankName: r.bank_name, who: r.who, kind: r.kind, kindLabel: kindLabel(r.kind), seen: Number(r.seen) }));
}

export function addPayer(input: { bankName?: unknown; who?: unknown; kind?: unknown }, byName: string, db: Db = getDatabase()): KnownPayer[] {
  ensureTable(db);
  const bankName = typeof input.bankName === 'string' ? input.bankName.trim().slice(0, 80) : '';
  const who = typeof input.who === 'string' ? input.who.trim().slice(0, 60) : '';
  const kind = typeof input.kind === 'string' ? input.kind : '';
  const key = payerKey(bankName);
  if (!key) throw new PayerError(400, 'bad_name', 'Type the name as the bank shows it.');
  if (!who) throw new PayerError(400, 'bad_who', 'Say who it is.');
  if (!PAYER_KINDS.some((k) => k.code === kind)) throw new PayerError(400, 'bad_kind', 'Choose what their money is.');
  if ((db.prepare('SELECT COUNT(*) AS n FROM office_known_payers WHERE removed_at IS NULL').get() as { n: number }).n >= 50) {
    throw new PayerError(400, 'too_many', 'The list is for business people only: up to 50.');
  }
  const existing = db.prepare('SELECT id, removed_at FROM office_known_payers WHERE name_key = ?').get(key) as { id: number; removed_at: string | null } | undefined;
  if (existing && !existing.removed_at) throw new PayerError(409, 'already', 'That name is already on the list.');
  if (existing) {
    db.prepare(`UPDATE office_known_payers SET bank_name = ?, who = ?, kind = ?, removed_at = NULL, created_at = datetime('now'), created_by_name = ? WHERE id = ?`)
      .run(bankName, who, kind, byName, existing.id);
  } else {
    db.prepare('INSERT INTO office_known_payers (name_key, bank_name, who, kind, created_by_name) VALUES (?, ?, ?, ?, ?)').run(key, bankName, who, kind, byName);
  }
  return listPayers(db);
}

export function removePayer(id: number, db: Db = getDatabase()): KnownPayer[] {
  ensureTable(db);
  const n = db.prepare(`UPDATE office_known_payers SET removed_at = datetime('now') WHERE id = ? AND removed_at IS NULL`).run(id).changes;
  if (!n) throw new PayerError(404, 'not_found', 'That payer is not on the list.');
  return listPayers(db);
}

/** For Sales check: the known payer behind each bank message id (active payers only). */
export function payersForDeposits(ids: number[], db: Db = getDatabase()): Map<number, { who: string; kind: string; kindLabel: string }> {
  ensureTable(db);
  const out = new Map<number, { who: string; kind: string; kindLabel: string }>();
  const clean = ids.filter((n) => Number.isInteger(n) && n > 0);
  const hasCol = (db.prepare("SELECT name FROM pragma_table_info('bank_deposits') WHERE name = 'known_id'").get() as { name?: string } | undefined)?.name;
  if (!clean.length || !hasCol) return out;
  const rows = db.prepare(`
    SELECT d.id, p.who, p.kind FROM bank_deposits d JOIN office_known_payers p ON p.id = d.known_id AND p.removed_at IS NULL
    WHERE d.id IN (${clean.map(() => '?').join(',')})
  `).all(...clean) as { id: number; who: string; kind: string }[];
  for (const r of rows) out.set(Number(r.id), { who: r.who, kind: r.kind, kindLabel: kindLabel(r.kind) });
  return out;
}

// ── Accounts (QR stands) ──────────────────────────────────────────────────

/** BackStreet Riverside's two ACLEDA QR stands, until the owner names them himself in Office. */
const DEFAULT_STAND_NAMES: Record<string, string> = {
  '0001047124': 'Evening shift QR · ACLEDA …6863-12',
  '0001074034': 'Day shift QR · ACLEDA …6863-23',
};

const ACCOUNT_NAMES_KEY = 'office_account_names';

function accountNames(db: Db): Record<string, string> {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(ACCOUNT_NAMES_KEY) as { value?: string } | undefined;
  try {
    const v = JSON.parse(row?.value || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {};
  } catch {
    return {};
  }
}

export interface MoneyAccount {
  stand: string;
  name: string;
  messages: number;
  /** UTC timestamps of the first and last saved message. */
  first: string | null;
  last: string | null;
}

export function accounts(db: Db = getDatabase()): { stands: MoneyAccount[]; withoutStand: number; aba: { deposits: number; last: string | null } } {
  const names = accountNames(db);
  const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bank_deposits'").get();
  const hasCol = hasTable && (db.prepare("SELECT name FROM pragma_table_info('bank_deposits') WHERE name = 'stand'").get() as { name?: string } | undefined)?.name;
  const rows = hasCol ? db.prepare(`
    SELECT stand, COUNT(*) AS n, MIN(paid_at) AS first, MAX(paid_at) AS last FROM bank_deposits
    WHERE stand IS NOT NULL AND stand <> '' GROUP BY stand ORDER BY MIN(paid_at)
  `).all() as { stand: string; n: number; first: string; last: string }[] : [];
  const withoutStand = hasTable
    ? Number((db.prepare(`SELECT COUNT(*) AS n FROM bank_deposits${hasCol ? " WHERE stand IS NULL OR stand = ''" : ''}`).get() as { n: number }).n)
    : 0;
  const hasDeposits = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'office_deposits'").get();
  const aba = hasDeposits
    ? db.prepare(`SELECT COUNT(*) AS n, MAX(deposited_on) AS last FROM office_deposits WHERE undone_at IS NULL AND bank = 'ABA'`).get() as { n: number; last: string | null }
    : { n: 0, last: null };
  return {
    stands: rows.map((r) => ({ stand: r.stand, name: names[r.stand] || DEFAULT_STAND_NAMES[r.stand] || '', messages: Number(r.n), first: r.first, last: r.last })),
    withoutStand,
    aba: { deposits: Number(aba.n), last: aba.last },
  };
}

export function setAccountName(stand: unknown, name: unknown, db: Db = getDatabase()): void {
  if (typeof stand !== 'string' || !/^\d{4,12}$/.test(stand)) throw new PayerError(400, 'bad_stand', 'Unknown QR stand.');
  const clean = typeof name === 'string' ? name.trim().slice(0, 40) : '';
  const names = accountNames(db);
  if (clean) names[stand] = clean; else delete names[stand];
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(ACCOUNT_NAMES_KEY, JSON.stringify(names));
}
