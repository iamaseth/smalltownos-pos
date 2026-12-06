/**
 * BackStreet: put back the whole database from a backup file the owner uploads (Settings → Data).
 * The online POS had no way to restore a downloaded backup, so moving the server (e.g. to another
 * region) had no tested way back. Steps:
 *   1. the file is checked: SQLite (or gzipped SQLite), has the POS tables, not from a newer version;
 *   2. a safety backup of the current data is saved first (flo-backup-…-pre-restore.db), so the
 *      restore itself can be undone;
 *   3. the restore uses the same code as the desktop app's restore (restoreBackup), which keeps
 *      current logins, PINs and revoked sessions as they are.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import {
  createBackup, getBackupDirectory, getCurrentSchemaVersion, getDatabase,
  restoreBackup, withDatabaseMaintenanceLock,
} from '../db';
import { clearInMemoryRevokedTokens, clearUserAuthCache } from '../middleware/security';
import { clearJWTSecretCache } from '../security/jwt-secret';
import { googleDrive } from './google-drive';

export const RESTORE_CONFIRM_WORD = 'RESTORE';
/** Uncompressed size we accept (the live database is ~25 MB; leave lots of room). */
const MAX_DATABASE_BYTES = 1024 * 1024 * 1024;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'binary');
const REQUIRED_TABLES = ['users', 'orders', 'order_items', 'bills', 'settings', 'products'];

export class RestoreUploadError extends Error {
  constructor(public statusCode: number, message: string) { super(message); }
}

/** Gunzips if needed and checks it is a SQLite file. */
export function databaseBytesFromUpload(upload: Buffer): Buffer {
  if (typeof upload === 'string' || Array.isArray(upload) || !Buffer.isBuffer(upload) || upload.length === 0) {
    throw new RestoreUploadError(400, 'Choose a backup file first.');
  }
  let bytes = upload;
  if (upload[0] === 0x1f && upload[1] === 0x8b) {
    try {
      bytes = zlib.gunzipSync(upload, { maxOutputLength: MAX_DATABASE_BYTES });
    } catch {
      throw new RestoreUploadError(400, 'The file could not be unpacked. Use a POS backup file (.db or .db.gz).');
    }
  }
  if (bytes.length < 512 || !bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new RestoreUploadError(400, 'That is not a POS backup file. Use a file named flo-backup-….db or .db.gz.');
  }
  return bytes;
}

/**
 * Opens the uploaded bytes as an in-memory database (nothing written to disk yet) and checks it has
 * the POS tables, the POS version stamp, and is not from a newer version than this POS.
 */
export function openAndCheckBackup(bytes: Buffer): { db: Database.Database; schemaVersion: number; orders: number } {
  let db: Database.Database;
  try {
    db = new Database(bytes);
  } catch {
    throw new RestoreUploadError(400, 'The backup file is damaged or not a POS database.');
  }
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name));
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) throw new RestoreUploadError(400, `This file is not a POS backup (missing: ${missing.join(', ')}).`);
    // POS backups (Settings → Backup, nightly) carry a version stamp; a plain copy of the file doesn't.
    const stamp = tables.has('_flo_meta')
      ? (db.prepare("SELECT value FROM _flo_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined)?.value
      : undefined;
    const schemaVersion = stamp != null && /^\d+$/.test(String(stamp)) ? Number(stamp) : null;
    if (schemaVersion == null) throw new RestoreUploadError(400, 'This file is not a POS backup (no version stamp). Use a backup made by the POS (Settings → Backup).');
    if (schemaVersion > getCurrentSchemaVersion()) {
      throw new RestoreUploadError(409, 'This backup is from a newer version of the POS. Update the POS first.');
    }
    const orders = (db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c;
    return { db, schemaVersion, orders };
  } catch (error) {
    db.close();
    if (error instanceof RestoreUploadError) throw error;
    throw new RestoreUploadError(400, 'The backup file is damaged or not a POS database.');
  }
}

export type RestoreUploadResult = { safety_backup: string; orders_in_backup: number; orders_now: number; mode: string; tables_restored: number };

export async function restoreFromUpload(upload: Buffer, signal?: AbortSignal): Promise<RestoreUploadResult> {
  const bytes = databaseBytesFromUpload(upload);
  const checked = openAndCheckBackup(bytes);
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-restore-upload-'));
  const stagingPath = path.join(stagingDir, 'upload.db');
  try {
    // SQLite writes the checked copy to a file for the restore (its own backup API, not the raw bytes).
    try {
      await checked.db.backup(stagingPath);
    } finally {
      checked.db.close();
    }

    // 2. Safety copy of what is there now, kept with the other backups (downloadable).
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safetyPath = path.join(getBackupDirectory(), `flo-backup-${stamp}-pre-restore.db`);
    await createBackup(safetyPath, signal);

    // 3. Restore (same path as the desktop app's restore).
    await googleDrive.prepareForDatabaseRestore();
    try {
      const sameSchema = checked.schemaVersion === getCurrentSchemaVersion();
      const result = await withDatabaseMaintenanceLock((maintenanceSignal) => restoreBackup(stagingPath, sameSchema, maintenanceSignal), signal);
      if (result.success) googleDrive.completeDatabaseRestore();
      clearUserAuthCache();
      clearInMemoryRevokedTokens();
      clearJWTSecretCache();
      if (!result.success) {
        throw new RestoreUploadError(422, `Restore failed: ${result.error || 'unknown error'}. A safety backup of your data was saved first (${path.basename(safetyPath)}).`);
      }
      const ordersNow = (getDatabase().prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c;
      return { safety_backup: path.basename(safetyPath), orders_in_backup: checked.orders, orders_now: ordersNow, mode: result.mode, tables_restored: result.tablesRestored };
    } finally {
      googleDrive.releaseDatabaseRestore();
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
