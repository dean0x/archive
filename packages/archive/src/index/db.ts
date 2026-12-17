import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { createPrivate, inspectPrivate } from '../fsx.js';
import { guardPath } from '../guards.js';
import type { GuardMode } from '../guards.js';
import { openDatabase } from '../sqlite.js';
import type { Database } from '../sqlite.js';
import { indexPath } from '../store/paths.js';
import { readState } from '../store/state.js';
import { initSchema, inspectSchema } from './schema.js';
import type { SchemaState } from './schema.js';

export type { Database, SqlValue, SqlRow, Statement } from '../sqlite.js';

/** A writer commit waits at most this long for a reader to finish. */
export const WRITE_WAIT_MS = 500;
/** A reader waits at most this long for a writer commit. A wait that runs out gives `LOCK_BUSY`. */
export const READ_WAIT_MS = 2_000;

const SIDECARS = [NAMES.journalSuffix, NAMES.walSuffix, NAMES.shmSuffix];

export interface OpenedIndex {
  readonly db: Database;
  /** `empty` only for a file that `create` was not asked to fill. */
  readonly state: SchemaState;
}

export interface OpenFileOptions {
  /** Make an absent file and give it the tables. Without it, an absent file gives `NOT_FOUND`. */
  readonly create: boolean;
  readonly readOnly: boolean;
  readonly waitMs: number;
}

/** The file and its journal, wal and shm names pass the guard before any open. A failure gives `UNTRUSTED_FILE`. */
export function guardIndexFiles(p: ProjectRef, relPath: string, mode: GuardMode): Result<void> {
  for (const name of [relPath, ...SIDECARS.map(suffix => relPath + suffix)]) {
    const safe = guardPath(p, name, mode);
    if (!safe.ok) return safe;
  }
  return ok(undefined);
}

function existingFile(p: ProjectRef, relPath: string, create: boolean) {
  const path = join(p.root, relPath);
  const found = inspectPrivate(path, 'file');
  if (!found.ok || found.value !== undefined) return found;
  if (!create) return err('NOT_FOUND');
  const made = createPrivate(path, '');
  if (!made.ok && made.error.code !== 'CONCURRENT_CHANGE') return made;
  const created = inspectPrivate(path, 'file');
  return created.ok && created.value === undefined ? err('NOT_ACTIVE') : created;
}

/**
 * Open an index file (a generation or a staging file). A file that fails a guard is never opened, repaired or
 * replaced. A file that is empty gets the tables when `create` is set.
 */
export function openIndexFile(p: ProjectRef, relPath: string, options: OpenFileOptions): Result<OpenedIndex> {
  const guard = guardIndexFiles(p, relPath, options.readOnly ? 'read' : 'write');
  if (!guard.ok) return guard;
  const file = existingFile(p, relPath, options.create);
  if (!file.ok) return file;
  if (file.value === undefined) return err('NOT_FOUND');
  const opened = openDatabase(join(p.root, relPath), file.value, { readOnly: options.readOnly, waitMs: options.waitMs });
  if (!opened.ok) return opened;
  const { value: db } = opened;
  let state = inspectSchema(db);
  if (state.ok && state.value === 'empty' && options.create) {
    const created = initSchema(db);
    state = created.ok ? ok('current') : created;
  }
  if (state.ok) return ok({ db, state: state.value });
  db.close();
  return state;
}

export interface CurrentIndex extends OpenedIndex {
  readonly generation: number;
}

/** Open the index that `state.json` names, for a writer under the main lock. */
export function openCurrentIndex(p: ProjectRef, options: { readonly create: boolean; readonly waitMs?: number }): Result<CurrentIndex> {
  const state = readState(p);
  if (!state.ok) return state;
  const relPath = indexPath(state.value.index_gen);
  if (!relPath.ok) return relPath;
  const opened = openIndexFile(p, relPath.value, {
    create: options.create, readOnly: false, waitMs: options.waitMs ?? WRITE_WAIT_MS,
  });
  return opened.ok ? ok({ ...opened.value, generation: state.value.index_gen }) : opened;
}

export interface ReaderOptions {
  readonly waitMs?: number;
  /** Called before each open of the file that `index_gen` names. A test replaces the generation here. */
  readonly beforeOpen?: (attempt: number) => void;
}

export interface IndexReader {
  readonly db: Database;
  readonly generation: number;
  close(): Result<void>;
}

const READER_ATTEMPTS = 2;

/**
 * Open the current index read only, for one request. The caller closes it when the request ends. If the file is
 * gone, a publish moved it: read `index_gen` once more and try once more. An absent index gives `NOT_FOUND`, a file
 * that failed a guard gives `UNTRUSTED_FILE` and a writer commit that outlasts the wait gives `LOCK_BUSY`.
 */
export function openReader(p: ProjectRef, options: ReaderOptions = {}): Result<IndexReader> {
  for (let attempt = 0; attempt < READER_ATTEMPTS; attempt += 1) {
    const state = readState(p);
    if (!state.ok) return state;
    const relPath = indexPath(state.value.index_gen);
    if (!relPath.ok) return relPath;
    options.beforeOpen?.(attempt);
    const opened = openIndexFile(p, relPath.value, { create: false, readOnly: true, waitMs: options.waitMs ?? READ_WAIT_MS });
    if (!opened.ok) {
      if (opened.error.code === 'NOT_FOUND' && attempt + 1 < READER_ATTEMPTS) continue;
      return opened;
    }
    const { db } = opened.value;
    if (opened.value.state !== 'current') {
      db.close();
      return err(opened.value.state === 'empty' ? 'NOT_FOUND' : 'IO_ERROR');
    }
    return ok({ db, generation: state.value.index_gen, close: () => db.close() });
  }
  return err('NOT_FOUND');
}
