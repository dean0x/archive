import { curationErr } from '../core/errors.js';
import type { Row } from './db.js';

/** A stored value that fails its own parse means that the file is not an intact store of this version. */
export const damaged = () => curationErr('CURATION_STORE_FOREIGN');

/** Typed reads of one column. A value of another type reads as `undefined`, so a damaged store is never trusted. */
export function int(row: Row, key: string): number | undefined {
  const value = row[key];
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** `null` is a valid stored value. `undefined` means that the column holds something else. */
export function optionalInt(row: Row, key: string): number | null | undefined {
  return row[key] === null ? null : int(row, key);
}

export function text(row: Row, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' ? value : undefined;
}

export function optionalText(row: Row, key: string): string | null | undefined {
  return row[key] === null ? null : text(row, key);
}

export function flag(row: Row, key: string): boolean | undefined {
  const value = row[key];
  return value === 0 || value === 1 ? value === 1 : undefined;
}
