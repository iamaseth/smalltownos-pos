/**
 * BackStreet Riverside: load vendors from a file (Purchasing → Vendors → Import vendors).
 *
 * - Preview first (dry run), then confirm. Same rules as the ingredient upload:
 *   a vendor whose name is already there (any case) is never made twice and never changed;
 *   one bad row stops the whole import (nothing half-done).
 * - Vendor details go to the vendor (name, contact, phones, address, notes, payment terms).
 * - Payment extras go to Who we pay (bank names on transfers, their bank account, our account number with them), only
 *   when the person importing may manage payables; otherwise they are listed as skipped.
 * - Telegram here is a username only (@name); chat names belong in the notes.
 */
import { getDatabase, withTxn } from '../db';
import { insertVendor, normalizeTelegram, cleanTermsDays } from '../routes/vendors';
import { savePayee } from './payees';

type Db = ReturnType<typeof getDatabase>;

export interface VendorImportRow {
  name?: unknown; contact_name?: unknown; phone?: unknown; phone_2?: unknown; telegram?: unknown; address?: unknown;
  notes?: unknown; payment_terms_days?: unknown; bank_names?: unknown; our_account_no?: unknown; bank_account?: unknown;
}

export interface VendorImportResult {
  dry_run: boolean;
  to_create: { row: number; name: string; contact_name: string | null; phone: string | null; payment_terms_days: number | null; bank_names: string[]; our_account_no: string | null; bank_account: string | null }[];
  already_there: { row: number; name: string }[];
  errors: { row: number; name: string; error: string }[];
  payables_skipped: boolean;
  created: number;
}

const text = (v: unknown, max: number) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s ? s.slice(0, max) : null; };

export function importVendors(rows: VendorImportRow[], opts: { dryRun: boolean; canPayables: boolean; actorName: string }, db: Db = getDatabase()): VendorImportResult {
  if (!Array.isArray(rows) || rows.length === 0) throw Object.assign(new Error('The file has no vendors.'), { statusCode: 400 });
  if (rows.length > 200) throw Object.assign(new Error('Up to 200 vendors at a time.'), { statusCode: 400 });
  const result: VendorImportResult = { dry_run: opts.dryRun, to_create: [], already_there: [], errors: [], payables_skipped: false, created: 0 };
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const row = i + 2; // row 1 is the header
    const name = text(r.name, 200) ?? '';
    try {
      if (!name) throw new Error('name is empty');
      const key = name.toLowerCase();
      if (seen.has(key)) throw new Error('this vendor is in the file twice');
      seen.add(key);
      if (db.prepare('SELECT 1 FROM vendors WHERE deleted_at IS NULL AND name = ? COLLATE NOCASE').get(name)) {
        result.already_there.push({ row, name });
        return;
      }
      normalizeTelegram(r.telegram);
      const terms = cleanTermsDays(r.payment_terms_days);
      const bankNames = String(r.bank_names ?? '').split(/[;|\n]/).map((s) => text(s, 80)).filter((s): s is string => !!s);
      result.to_create.push({ row, name, contact_name: text(r.contact_name, 120), phone: text(r.phone, 60), payment_terms_days: terms, bank_names: bankNames, our_account_no: text(r.our_account_no, 40), bank_account: text(r.bank_account, 40) });
    } catch (e) {
      result.errors.push({ row, name, error: e instanceof Error ? e.message : 'invalid row' });
    }
  });
  const hasExtras = result.to_create.some((v) => v.bank_names.length || v.our_account_no || v.bank_account);
  result.payables_skipped = hasExtras && !opts.canPayables;
  if (opts.dryRun) return result;
  if (result.errors.length) throw Object.assign(new Error(`${result.errors.length} row(s) have errors; nothing was imported`), { statusCode: 400 });
  withTxn(() => {
    for (const v of result.to_create) {
      const src = rows[v.row - 2];
      const made = insertVendor({
        name: v.name, contact_name: src.contact_name, phone: src.phone, phone_2: src.phone_2, telegram: src.telegram,
        address: src.address, notes: src.notes, payment_terms_days: src.payment_terms_days,
      });
      if (opts.canPayables && (v.bank_names.length || v.our_account_no || v.bank_account)) {
        savePayee(`v:${made.id}`, { statementNames: v.bank_names, ourAccountNo: v.our_account_no, theirAccount: v.bank_account }, { name: opts.actorName }, db);
      }
      result.created += 1;
    }
  });
  return result;
}
