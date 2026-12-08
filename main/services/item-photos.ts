import { now, withTxn, type getDatabase } from '../db';

/**
 * Photos for ingredients (supplies) and vendor products (catalogue items).
 *
 * Each photo is one small image stored as a data URI in `item_photos`, so it travels
 * with the database backup. The browser shrinks photos before sending them. Photos are
 * not secret (a pack of tissues, a bag of coffee), so the GET routes are public like
 * menu pictures: an <img> tag cannot send a login.
 */

type Db = ReturnType<typeof getDatabase>;
export type PhotoOwner = 'supply' | 'catalog';

/** About 300 KB of image after base64. The browser sends ~40–80 KB. */
export const MAX_PHOTO_CHARS = 400_000;
const PREFIXES = ['data:image/jpeg;base64,', 'data:image/png;base64,', 'data:image/webp;base64,'];

function isBase64Char(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '+' || ch === '/' || ch === '=';
}

/** { mime, base64 } for a JPEG/PNG/WebP data URI, or null. Plain string checks, no regex. */
function splitDataUri(value: string): { mime: string; base64: string } | null {
  const prefix = PREFIXES.find((p) => value.startsWith(p));
  if (!prefix) return null;
  const base64 = value.slice(prefix.length);
  if (!base64) return null;
  for (const ch of base64) if (!isBase64Char(ch)) return null;
  return { mime: prefix.slice(5, prefix.indexOf(';')), base64 };
}

export class PhotoError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PhotoError';
    this.statusCode = statusCode;
  }
}

export function cleanPhoto(data: unknown): string {
  const value = typeof data === 'string' ? data.trim() : '';
  if (!value) throw new PhotoError(400, 'Choose a photo');
  if (value.length > MAX_PHOTO_CHARS) throw new PhotoError(400, 'Photo is too large. Use a smaller photo.');
  if (!splitDataUri(value)) throw new PhotoError(400, 'Photo must be a JPEG, PNG or WebP image');
  return value;
}

function ownerExists(db: Db, owner: PhotoOwner, id: string): boolean {
  const table = owner === 'supply' ? 'supplies' : 'vendor_catalog_items';
  const extra = owner === 'supply' ? ' AND deleted_at IS NULL' : '';
  return Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id = ?${extra}`).get(id));
}

function write(db: Db, owner: PhotoOwner, id: string, data: string, userId: string | null): void {
  db.prepare(`
    INSERT INTO item_photos (owner_type, owner_id, data, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner_type, owner_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(owner, id, data, now(), userId);
}

function hasPhoto(db: Db, owner: PhotoOwner, id: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM item_photos WHERE owner_type = ? AND owner_id = ?').get(owner, id));
}

/** A vendor product's photo also becomes its linked ingredient's photo when that has none. */
function copyToLinkedSupply(db: Db, catalogItemId: string, data: string, userId: string | null): void {
  const row = db.prepare('SELECT supply_id FROM vendor_catalog_items WHERE id = ?').get(catalogItemId) as { supply_id: string | null } | undefined;
  if (row?.supply_id && !hasPhoto(db, 'supply', row.supply_id)) write(db, 'supply', row.supply_id, data, userId);
}

export function setPhoto(db: Db, owner: PhotoOwner, id: string, data: unknown, userId: string | null): { photo_v: string } {
  const photo = cleanPhoto(data);
  withTxn(() => {
    if (!ownerExists(db, owner, id)) throw new PhotoError(404, owner === 'supply' ? 'Ingredient not found' : 'Vendor product not found');
    write(db, owner, id, photo, userId);
    if (owner === 'catalog') copyToLinkedSupply(db, id, photo, userId);
  });
  return { photo_v: photoVersion(db, owner, id) as string };
}

export function removePhoto(db: Db, owner: PhotoOwner, id: string): void {
  db.prepare('DELETE FROM item_photos WHERE owner_type = ? AND owner_id = ?').run(owner, id);
}

/** Called when a vendor product is linked to an ingredient. */
export function shareCatalogPhotoWithSupply(db: Db, catalogItemId: string, supplyId: string): void {
  if (hasPhoto(db, 'supply', supplyId)) return;
  const row = db.prepare("SELECT data FROM item_photos WHERE owner_type = 'catalog' AND owner_id = ?").get(catalogItemId) as { data: string } | undefined;
  if (row) write(db, 'supply', supplyId, row.data, null);
}

export function readPhoto(db: Db, owner: PhotoOwner, id: string): { mime: string; bytes: Buffer; version: string } | null {
  const row = db.prepare('SELECT data, updated_at FROM item_photos WHERE owner_type = ? AND owner_id = ?').get(owner, id) as { data: string; updated_at: string } | undefined;
  if (!row) return null;
  const parts = splitDataUri(row.data);
  if (!parts) return null;
  return { mime: parts.mime, bytes: Buffer.from(parts.base64, 'base64'), version: row.updated_at };
}

function versionOf(updatedAt: string): string {
  return updatedAt.replace(/\D/g, '');
}

export function photoVersion(db: Db, owner: PhotoOwner, id: string): string | null {
  const row = db.prepare('SELECT updated_at FROM item_photos WHERE owner_type = ? AND owner_id = ?').get(owner, id) as { updated_at: string } | undefined;
  return row ? versionOf(row.updated_at) : null;
}

/** owner id → version, for adding a photo_v field to list rows (null = no photo). */
export function photoVersions(db: Db, owner: PhotoOwner): Map<string, string> {
  const rows = db.prepare('SELECT owner_id, updated_at FROM item_photos WHERE owner_type = ?').all(owner) as Array<{ owner_id: string; updated_at: string }>;
  return new Map(rows.map((row) => [row.owner_id, versionOf(row.updated_at)]));
}

export function photoUrl(owner: PhotoOwner, id: string, version: string | null | undefined): string | null {
  if (!version) return null;
  const base = owner === 'supply' ? `/api/supplies/${encodeURIComponent(id)}/photo` : `/api/vendors/catalog-photo/${encodeURIComponent(id)}`;
  return `${base}?v=${version}`;
}

export interface PhotoFile { name?: unknown; data?: unknown }

/**
 * Photos for one vendor's products, matched by file name: "8849300470845.jpg" matches the
 * product with that barcode, "EV01.png" the product with that vendor code.
 */
export function importVendorPhotos(db: Db, vendorId: string, files: unknown, userId: string | null): { matched: number; unmatched: string[] } {
  if (!Array.isArray(files) || files.length === 0) throw new PhotoError(400, 'Choose photos');
  if (files.length > 300) throw new PhotoError(400, 'At most 300 photos at a time');
  const items = db.prepare('SELECT id, code, barcode FROM vendor_catalog_items WHERE vendor_id = ?').all(vendorId) as Array<{ id: string; code: string | null; barcode: string | null }>;
  const byKey = new Map<string, string>();
  for (const item of items) {
    if (item.barcode) byKey.set(item.barcode.trim().toLowerCase(), item.id);
    if (item.code) byKey.set(item.code.trim().toLowerCase(), item.id);
  }
  let matched = 0;
  const unmatched: string[] = [];
  withTxn(() => {
    for (const raw of files as PhotoFile[]) {
      const fullName = String(raw?.name ?? '').slice(0, 200);
      const name = fullName.slice(Math.max(fullName.lastIndexOf('/'), fullName.lastIndexOf('\\')) + 1);
      const dot = name.lastIndexOf('.');
      const key = (dot > 0 ? name.slice(0, dot) : name).trim().toLowerCase();
      const itemId = byKey.get(key);
      if (!itemId) { unmatched.push(name.slice(0, 80) || '(no name)'); continue; }
      const photo = cleanPhoto(raw.data);
      write(db, 'catalog', itemId, photo, userId);
      copyToLinkedSupply(db, itemId, photo, userId);
      matched += 1;
    }
  });
  return { matched, unmatched };
}
