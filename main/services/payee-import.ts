/**
 * BackStreet Riverside: Payables → Who we pay → Import from a sheet.
 *
 * Takes the rows of the "Who we pay" sheet (Name, Type, What for, Name on bank transfer,
 * Bank account, Phone, How we pay, Usual amount, Seen, Check) and puts each one where it belongs:
 *   - Type "Supplier…" or "Supermarket" → a vendor in Purchasing (+ its bank name and account in Who we pay)
 *   - Type "Talent…" or "Photographer"  → an act in Events (shared acts list; paid from Talent pay)
 *   - anything else (water, garbage, internet, services…) → a line in Who we pay
 *
 * Rules (same spirit as the vendor and ingredient uploads):
 *   - Preview first; nothing is saved until the owner confirms.
 *   - A name that is already on the till (any case) is never made twice and never changed:
 *     it is listed as "already there", with what looks different, for the owner to fix by hand.
 *   - One bad row stops the whole import (nothing half-done).
 *   - Bank account and phone numbers read from photos are kept as text; "not shown" notes are dropped.
 *   - No links to ingredients and no vendor catalogue lines are made here.
 */
import { getDatabase } from '../db';
import { insertVendor } from '../routes/vendors';
import { savePayee, statementKey } from './payees';
import { actsDb, addAct } from './event-acts';

type Db = ReturnType<typeof getDatabase>;

export type ImportTarget = 'vendor' | 'payee' | 'act';

export interface ImportLine {
  row: number;
  name: string;
  target: ImportTarget;
  kind: string;
  phone: string | null;
  bankName: string | null;
  bankAccount: string | null;
  usualCents: number | null;
  notes: string | null;
}

export interface ImportResult {
  dry_run: boolean;
  to_create: ImportLine[];
  already_there: { row: number; name: string; target: ImportTarget; differences: string[] }[];
  skipped: { row: number; name: string; why: string }[];
  errors: { row: number; name: string; error: string }[];
  created: number;
}

export interface ImportRights { vendors: boolean; payables: boolean; events: boolean }

const MAX_ROWS = 300;

function clean(v: unknown, max: number): string | null {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

/** Header cells as the sheet writes them → the field they hold. */
export function fieldOf(header: string): string | null {
  const h = header.toLowerCase().trim();
  if (h === 'name') return 'name';
  if (h === 'type') return 'type';
  if (h.startsWith('what for')) return 'what';
  if (h.startsWith('name on bank')) return 'bankName';
  if (h.startsWith('bank account')) return 'bankAccount';
  if (h.startsWith('phone')) return 'phone';
  if (h.startsWith('how we pay')) return 'how';
  if (h.startsWith('usual amount')) return 'usual';
  if (h === 'seen') return 'seen';
  if (h === 'check' || h.startsWith('check ')) return 'check';
  return null;
}

/** A table (first row = headers) → row objects keyed by field. Rows without a name are left out. */
export function rowsFromTable(table: unknown[][]): Record<string, string>[] {
  if (!Array.isArray(table) || table.length < 2) return [];
  const header = (table[0] || []).map((c) => fieldOf(String(c ?? '')));
  if (!header.includes('name')) throw Object.assign(new Error('The first row must have the column names (Name, Type, …).'), { statusCode: 400 });
  return table.slice(1).map((cells) => {
    const r: Record<string, string> = {};
    header.forEach((f, i) => { if (f) r[f] = String((cells as unknown[])[i] ?? '').trim(); });
    return r;
  }).filter((r) => (r.name || '').trim());
}

export function targetOf(type: string): ImportTarget {
  const t = type.toLowerCase();
  if (/^(supplier|supermarket)/.test(t)) return 'vendor';
  if (/talent|photograph|musician|\bdj\b|band|singer/.test(t)) return 'act';
  return 'payee';
}

export function payeeKind(type: string, name: string): string {
  const t = `${type} ${name}`.toLowerCase();
  if (/water/.test(t)) return 'water';
  if (/garbage|waste|rubbish/.test(t)) return 'garbage';
  if (/internet|wifi|wi-fi/.test(t)) return 'internet';
  if (/electric|edc/.test(t)) return 'electricity';
  if (/rent|landlord/.test(t)) return 'landlord';
  if (/accountant/.test(t)) return 'accountant';
  if (/phone|mobile/.test(t)) return 'phone';
  if (/software/.test(t)) return 'software';
  if (/service|repair|security/.test(t)) return 'service';
  return 'other';
}

/** "012 22 66 02 (Telegram)" → "012 22 66 02"; nothing when there are not enough digits. */
export function cleanPhone(v: unknown): string | null {
  const s = String(v ?? '').replace(/\(.*?\)/g, ' ').replace(/[^\d+\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  return (s.match(/\d/g) || []).length >= 6 ? s.slice(0, 30) : null;
}

/** "ABA 008 987 168 (name Long Vutha, handwritten)" → "ABA 008 987 168"; "Canadia Bank (account not shown)" → nothing. */
export function cleanAccount(v: unknown): string | null {
  const s = String(v ?? '').replace(/\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim();
  return (s.match(/\d/g) || []).length >= 6 ? s.slice(0, 40) : null;
}

/** "$150.00" or "150" → 15000 cents; ranges, words and riel give nothing (the owner sets it later). */
export function usualCents(v: unknown): number | null {
  const s = String(v ?? '').trim();
  const m = s.match(/^\$?\s*(\d{1,5}(?:\.\d{1,2})?)\s*$/);
  return m ? Math.round(Number(m[1]) * 100) : null;
}

function noteOf(r: Record<string, string>): string | null {
  const parts = [
    r.what && `For: ${r.what}`,
    r.how && `Paid by: ${r.how}`,
    r.usual && `Usual: ${r.usual}`,
    r.check && `To check: ${r.check}`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ').slice(0, 300) : null;
}

function differences(db: Db, line: ImportLine): string[] {
  const out: string[] = [];
  if (line.target === 'vendor') {
    const v = db.prepare('SELECT id, phone FROM vendors WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE').get(line.name) as { id: string; phone: string | null } | undefined;
    if (v && line.phone && (v.phone || '').replace(/\D/g, '') !== line.phone.replace(/\D/g, '')) out.push(`phone on the till: ${v.phone || 'none'}`);
    const extra = v ? db.prepare("SELECT their_account FROM payees WHERE vendor_id = ? AND removed_at IS NULL").get(v.id) as { their_account: string | null } | undefined : undefined;
    if (line.bankAccount && !extra?.their_account) out.push('no bank account on the till');
  } else if (line.target === 'payee') {
    const p = db.prepare('SELECT phone, their_account FROM payees WHERE vendor_id IS NULL AND removed_at IS NULL AND LOWER(name) = LOWER(?)').get(line.name) as { phone: string | null; their_account: string | null } | undefined;
    if (p && line.phone && (p.phone || '').replace(/\D/g, '') !== line.phone.replace(/\D/g, '')) out.push(`phone on the till: ${p.phone || 'none'}`);
    if (p && line.bankAccount && !p.their_account) out.push('no bank account on the till');
  } else {
    const a = db.prepare('SELECT usual_fee_cents FROM event_talent WHERE lower(name) = lower(?)').get(line.name) as { usual_fee_cents: number | null } | undefined;
    if (a && line.usualCents != null && a.usual_fee_cents !== line.usualCents) out.push(`usual price on the till: ${a.usual_fee_cents == null ? 'none' : `$${(a.usual_fee_cents / 100).toFixed(2)}`}`);
  }
  return out;
}

function alreadyThere(db: Db, line: ImportLine): boolean {
  if (line.target === 'vendor') return !!db.prepare('SELECT 1 FROM vendors WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE').get(line.name);
  if (line.target === 'payee') {
    payeesReady(db);
    return !!db.prepare('SELECT 1 FROM payees WHERE vendor_id IS NULL AND removed_at IS NULL AND LOWER(name) = LOWER(?)').get(line.name);
  }
  actsDb();
  return !!db.prepare('SELECT 1 FROM event_talent WHERE lower(name) = lower(?)').get(line.name);
}

function payeesReady(db: Db): void {
  // listPayees/savePayee create the table on first use; a read here must not fail before that.
  db.exec(`CREATE TABLE IF NOT EXISTS payees (
    id INTEGER PRIMARY KEY AUTOINCREMENT, vendor_id TEXT UNIQUE, name TEXT, kind TEXT NOT NULL DEFAULT 'other', contact_name TEXT, phone TEXT,
    telegram TEXT, address TEXT, notes TEXT, qr_photo TEXT, qr_label TEXT, their_account TEXT, our_account_no TEXT,
    statement_names TEXT NOT NULL DEFAULT '[]', pay_kind TEXT NOT NULL DEFAULT 'per_bill', fixed_cents INTEGER, due_day INTEGER,
    terms_days INTEGER, removed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by_name TEXT)`);
}

class DryRun extends Error {}

export function importWhoWePay(rows: Record<string, string>[], opts: { dryRun: boolean; actorName: string; rights: ImportRights }, db: Db = getDatabase()): ImportResult {
  if (!Array.isArray(rows) || rows.length === 0) throw Object.assign(new Error('The sheet has no rows.'), { statusCode: 400 });
  if (rows.length > MAX_ROWS) throw Object.assign(new Error(`Up to ${MAX_ROWS} rows at a time.`), { statusCode: 400 });
  payeesReady(db);
  const result: ImportResult = { dry_run: opts.dryRun, to_create: [], already_there: [], skipped: [], errors: [], created: 0 };
  const seen = new Set<string>();
  const lines: ImportLine[] = [];
  rows.forEach((r, i) => {
    const row = i + 2; // row 1 holds the column names
    const name = clean(r.name, 80) ?? '';
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) { result.errors.push({ row, name, error: 'this name is in the sheet twice' }); return; }
    seen.add(key);
    const type = clean(r.type, 60) ?? '';
    const target = targetOf(type);
    const line: ImportLine = {
      row, name, target, kind: target === 'payee' ? payeeKind(type, name) : target,
      phone: cleanPhone(r.phone), bankName: clean(r.bankName, 80), bankAccount: cleanAccount(r.bankAccount),
      usualCents: usualCents(r.usual), notes: noteOf(r),
    };
    const right = target === 'vendor' ? opts.rights.vendors : target === 'act' ? opts.rights.events : opts.rights.payables;
    if (!right) {
      result.skipped.push({ row, name, why: target === 'vendor' ? 'needs the Purchasing permission' : target === 'act' ? 'needs the Events permission' : 'needs the Payables permission' });
      return;
    }
    if (alreadyThere(db, line)) { result.already_there.push({ row, name, target, differences: differences(db, line) }); return; }
    lines.push(line);
  });
  // Bank names must be unique across Who we pay (they match bank statement lines later).
  const bankSeen = new Map<string, string>();
  for (const l of lines) {
    if (!l.bankName || l.target === 'act') continue;
    const k = statementKey(l.bankName);
    const other = bankSeen.get(k);
    if (other) { l.bankName = null; l.notes = [l.notes, `Same bank name as ${other}`].filter(Boolean).join(' · ').slice(0, 300); }
    else bankSeen.set(k, l.name);
  }

  // Try every row for real inside a transaction: the preview shows exactly what would fail.
  try {
    db.transaction(() => {
      for (const l of lines) {
        try {
          if (l.target === 'vendor') {
            const v = insertVendor({ name: l.name, phone: l.phone, notes: l.notes });
            if (opts.rights.payables && (l.bankName || l.bankAccount)) {
              savePayee(`v:${v.id}`, { statementNames: l.bankName ? [l.bankName] : [], theirAccount: l.bankAccount, notes: l.notes }, { name: opts.actorName }, db);
            }
          } else if (l.target === 'payee') {
            savePayee(null, { name: l.name, kind: l.kind, phone: l.phone, notes: l.notes, theirAccount: l.bankAccount, statementNames: l.bankName ? [l.bankName] : [], payKind: 'per_bill' }, { name: opts.actorName }, db);
          } else {
            const { id } = addAct({ name: l.name, usualFeeCents: l.usualCents ?? '' });
            const contact = [l.phone, l.bankName && `Bank name: ${l.bankName}`, l.bankAccount && `Account: ${l.bankAccount}`].filter(Boolean).join(' · ') || null;
            db.prepare('UPDATE event_talent SET contact = ?, note = ? WHERE id = ?').run(contact, l.notes, id);
          }
          result.to_create.push(l);
        } catch (e) {
          result.errors.push({ row: l.row, name: l.name, error: e instanceof Error ? e.message : 'could not be saved' });
        }
      }
      if (opts.dryRun || result.errors.length) throw new DryRun();
      result.created = result.to_create.length;
    })();
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  result.errors.sort((a, b) => a.row - b.row);
  if (!opts.dryRun && result.errors.length) {
    throw Object.assign(new Error(`${result.errors.length} row(s) have a problem; nothing was imported.`), { statusCode: 400, result });
  }
  return result;
}

/** The "Who we pay" sheet as an .xlsx file (base64) → a table. Uses the sheet called "Who we pay", else the first. */
export async function tableFromXlsx(base64: string): Promise<unknown[][]> {
  const buf = Buffer.from(String(base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
  if (!buf.length || buf.length > 5 * 1024 * 1024) throw Object.assign(new Error('Choose an Excel file under 5 MB.'), { statusCode: 400 });
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buf as unknown as ArrayBuffer); } catch { throw Object.assign(new Error('That file could not be read as Excel.'), { statusCode: 400 }); }
  const ws = wb.worksheets.find((w) => w.name.trim().toLowerCase() === 'who we pay') ?? wb.worksheets[0];
  if (!ws) return [];
  const out: unknown[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells: unknown[] = [];
    for (let c = 1; c <= Math.max(ws.columnCount, 12); c++) {
      const v = row.getCell(c).value as unknown;
      if (v && typeof v === 'object' && 'result' in (v as object)) cells.push((v as { result: unknown }).result);
      else if (v && typeof v === 'object' && 'text' in (v as object)) cells.push((v as { text: unknown }).text);
      else if (v instanceof Date) cells.push(v.toISOString().slice(0, 10));
      else cells.push(v ?? '');
    }
    out.push(cells);
  });
  return out;
}
