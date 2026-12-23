import { storePath } from '@internal/archive';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { BigIntStats } from 'node:fs';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import {
  createEmptyFile, inspectLeaf, makeDirectory, newFileMatches, openFileIdentities, pauseMs, readLeadingBytes,
  removeCreatedEmptyFile, sameFile, withUmask,
} from './fsguard.js';
import { archive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';

/** The one journal mode of the store. A new store sets it; every later open verifies it. */
export const JOURNAL_MODE = 'delete';
export const SCHEMA_VERSION = 1;
// The ASCII bytes of "MCUR" mark the file as a curation store.
export const APPLICATION_ID = 0x4d435552;
export const STORE_FILE = 'curation.db';

const PRIVATE_UMASK = 0o077;
const MAX_BUSY_MS = 600_000;
/** The curation folder, relative to the project root. */
export const STORE_DIR = join(NAMES.dataDir, NAMES.curationDir);
const SIDECARS = [NAMES.walSuffix, NAMES.shmSuffix, NAMES.journalSuffix] as const;

// STRICT tables with cheap CHECK limits. Retained history and graveyard copies own their source rows,
// so deleting an item never removes the source links of a copy that still holds its text.
const ID_CHECK = 'length(item_id) BETWEEN 14 AND 77';
const SESSION_CHECK = 'length(session_id) = 36';
const TYPES = `('decision', 'pitfall', 'lesson')`;
const STATES = `('candidate', 'active', 'deprecated', 'retired', 'promoted')`;
const FEEDBACK = `('item_applied', 'item_contradicted')`;
const FIELDS = `
  title TEXT NOT NULL CHECK (length(title) <= 80),
  line TEXT NOT NULL CHECK (length(line) <= 110),
  body TEXT NOT NULL CHECK (length(body) <= 1000),
  why TEXT NOT NULL CHECK (length(why) <= 300)`;
const SOURCE = `
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  gone INTEGER NOT NULL DEFAULT 0 CHECK (gone IN (0, 1))`;

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  project TEXT NOT NULL CHECK (length(project) = 36),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  debt INTEGER NOT NULL DEFAULT 0 CHECK (debt IN (0, 1))
) STRICT`,
  `CREATE TABLE config (
  key TEXT PRIMARY KEY NOT NULL CHECK (length(key) BETWEEN 1 AND 64),
  value TEXT NOT NULL CHECK (length(value) <= 1024)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE items (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 14 AND 77),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),
  state TEXT NOT NULL CHECK (state IN ${STATES}),${FIELDS},
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  active_since_ms INTEGER CHECK (active_since_ms IS NULL OR active_since_ms >= 0),
  last_used_ms INTEGER CHECK (last_used_ms IS NULL OR last_used_ms >= 0),
  updated_ms INTEGER NOT NULL CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE INDEX items_by_state ON items (state, type)`,
  `CREATE TABLE item_sources (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (item_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE history (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  version INTEGER NOT NULL CHECK (version >= 1),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),${FIELDS},
  saved_ms INTEGER NOT NULL CHECK (saved_ms >= 0),
  UNIQUE (item_id, version)
) STRICT`,
  `CREATE TABLE history_sources (
  history_id INTEGER NOT NULL REFERENCES history (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (history_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE signals (
  item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  kind TEXT NOT NULL CHECK (kind IN ('applied', 'contradicted')),
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE graveyard (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  type TEXT NOT NULL CHECK (type IN ${TYPES}),${FIELDS},
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 200),
  removed_ms INTEGER NOT NULL CHECK (removed_ms >= 0)
) STRICT`,
  `CREATE TABLE graveyard_sources (
  graveyard_id INTEGER NOT NULL REFERENCES graveyard (id) ON DELETE CASCADE,${SOURCE},
  PRIMARY KEY (graveyard_id, session_id, seq)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE notices (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  skill_path TEXT NOT NULL,
  source_ids TEXT NOT NULL,
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT`,
  // An operation row holds identifiers and metadata only: no item text and no citations.
  `CREATE TABLE ops (
  id INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL CHECK (at_ms >= 0),
  op TEXT NOT NULL CHECK (length(op) BETWEEN 1 AND 32),
  item_id TEXT CHECK (item_id IS NULL OR ${ID_CHECK}),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ${STATES}),
  to_state TEXT CHECK (to_state IS NULL OR to_state IN ${STATES}),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT`,
  `CREATE TABLE cursors (
  name TEXT PRIMARY KEY NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  position INTEGER NOT NULL CHECK (position >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE session_scan (
  session_id TEXT PRIMARY KEY NOT NULL CHECK (${SESSION_CHECK}),
  scan_seq INTEGER NOT NULL DEFAULT 0 CHECK (scan_seq >= 0),
  deliver_seq INTEGER NOT NULL DEFAULT 0 CHECK (deliver_seq >= 0),
  user_events INTEGER NOT NULL DEFAULT 0 CHECK (user_events >= 0),
  updated_ms INTEGER NOT NULL DEFAULT 0 CHECK (updated_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE header_scan (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
  upper INTEGER CHECK (upper IS NULL OR upper >= 0)
) STRICT`,
  `CREATE TABLE budgets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  spawn_stamp_ms INTEGER NOT NULL DEFAULT 0 CHECK (spawn_stamp_ms >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  failure_key TEXT CHECK (failure_key IS NULL OR length(failure_key) <= 128),
  backoff_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (backoff_until_ms >= 0),
  maintenance_ms INTEGER CHECK (maintenance_ms IS NULL OR maintenance_ms >= 0),
  last_review_ms INTEGER CHECK (last_review_ms IS NULL OR last_review_ms >= 0),
  review_due INTEGER NOT NULL DEFAULT 0 CHECK (review_due IN (0, 1))
) STRICT`,
  `CREATE TABLE slots (
  id INTEGER PRIMARY KEY,
  reserved_ms INTEGER NOT NULL CHECK (reserved_ms >= 0),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'used', 'freed'))
) STRICT`,
  `CREATE INDEX slots_by_time ON slots (reserved_ms)`,
  `CREATE TABLE parked_batches (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
  to_seq INTEGER NOT NULL CHECK (to_seq >= from_seq),
  code TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 40),
  parked_ms INTEGER NOT NULL CHECK (parked_ms >= 0)
) STRICT`,
  `CREATE TABLE claims (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  pid INTEGER NOT NULL CHECK (pid > 0),
  claimed_ms INTEGER NOT NULL CHECK (claimed_ms >= 0),
  heartbeat_ms INTEGER NOT NULL CHECK (heartbeat_ms >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT`,
  `CREATE TABLE pending_purges (
  token TEXT NOT NULL CHECK (length(token) BETWEEN 16 AND 64),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  PRIMARY KEY (token, session_id)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE signal_keys (
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  kind TEXT NOT NULL CHECK (kind IN ${FEEDBACK}),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  PRIMARY KEY (item_id, session_id, kind)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ${FEEDBACK}),
  item_id TEXT NOT NULL CHECK (${ID_CHECK}),
  session_id TEXT NOT NULL CHECK (${SESSION_CHECK}),
  citation TEXT CHECK (citation IS NULL OR length(citation) <= 64),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT`,
  // One row for each checkout whose devflow config the switch changed or is about to change. The row holds the
  // device and inode of the checkout folder and of its .devflow folder. The config pair is the file that the next
  // step expects: the prior file while the state is intent, the file that the switch wrote once it is applied.
  // A finished restore deletes the row.
  `CREATE TABLE devflow_undo (
  root TEXT PRIMARY KEY NOT NULL CHECK (length(root) BETWEEN 1 AND 4096),
  state TEXT NOT NULL CHECK (state IN ('intent', 'applied')),
  root_dev TEXT NOT NULL,
  root_ino TEXT NOT NULL,
  dir_dev TEXT NOT NULL,
  dir_ino TEXT NOT NULL,
  config_dev TEXT,
  config_ino TEXT,
  config_created INTEGER NOT NULL DEFAULT 0 CHECK (config_created IN (0, 1)),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE promotion_intents (
  item_id TEXT PRIMARY KEY NOT NULL CHECK (${ID_CHECK}),
  slug TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 63),
  folder_dev TEXT NOT NULL,
  folder_ino TEXT NOT NULL,
  item_revision INTEGER NOT NULL CHECK (item_revision >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  content_sha TEXT NOT NULL CHECK (length(content_sha) = 64),
  created_ms INTEGER NOT NULL CHECK (created_ms >= 0)
) STRICT, WITHOUT ROWID`,
];
export const SCHEMA_SQL = SCHEMA_STATEMENTS.join(';\n');

const SAFETY_PRAGMAS: readonly string[] = [
  'PRAGMA synchronous = FULL', 'PRAGMA foreign_keys = ON', 'PRAGMA secure_delete = ON',
  'PRAGMA temp_store = MEMORY',
];

/**
 * The time that is left for one operation. Each lock step reads it again and waits for at most that time,
 * or zero. SQLite sums its planned sleeps and reads no clock, so a wait can end one sleep step after the
 * limit (measured about 45 to 80 ms). A write transaction has two lock steps: BEGIN IMMEDIATE and COMMIT.
 */
export interface StoreDeadline {
  remainingMs(): number;
}

export type StoreArchive = Pick<ArchivePort, 'guardPath'>;

export type WriteGate = <T>(run: () => ShellResult<T>) => ShellResult<T>;

export interface StoreOptions {
  readonly writeGate?: WriteGate;
  readonly deadline: StoreDeadline;
  /** The archive guard. Tests can script it; production uses the bound public export. */
  readonly archive?: StoreArchive;
  /** The stage files that a writer cleans up when it settles purge debt. The default has none. */
  readonly stages?: StagePort;
}

/** The ports that a store keeps for the purge-debt settle step of every writer. */
export interface StorePorts {
  readonly archive: StoreArchive;
  readonly stages: StagePort;
}

export interface Store extends StorePorts {
  readonly mode: 'read' | 'write';
  readonly project: ProjectRef;
  readonly path: string;
}

type Handle = { readonly db: DatabaseSync; open: boolean; writeGate?: WriteGate };
const handles = new WeakMap<Store, Handle>();

export function deadlineIn(durationMs: number, now: () => number = () => performance.now()): StoreDeadline {
  const end = now() + (Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0);
  return { remainingMs: () => Math.max(0, end - now()) };
}

function busyMs(deadline: StoreDeadline): number {
  const remaining = deadline.remainingMs();
  return Number.isFinite(remaining) ? Math.min(MAX_BUSY_MS, Math.max(0, Math.floor(remaining))) : 0;
}

/**
 * Set the busy timeout of one connection to the time that is left. SQLite starts every statement with a new
 * count, so each statement that takes a lock needs this call first. Callers run it inside their own try block.
 */
function limitWait(db: DatabaseSync, deadline: StoreDeadline): void {
  db.exec(`PRAGMA busy_timeout = ${busyMs(deadline)}`);
}

// SQLite result codes. An extended code holds its primary code in the low byte.
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_CONSTRAINT = 19;
const SQLITE_NOTADB = 26;
// A hot rollback journal that a read-only connection cannot recover.
const SQLITE_READONLY_ROLLBACK = 776;
const PRIMARY_CODE_MASK = 0xff;

function sqliteFailure(cause: unknown): ShellResult<never> {
  const code = typeof cause === 'object' && cause !== null && 'errcode' in cause && typeof cause.errcode === 'number'
    ? cause.errcode : undefined;
  if (code === SQLITE_READONLY_ROLLBACK) return curationErr('CURATION_STORE_JOURNAL');
  switch (code === undefined ? undefined : code & PRIMARY_CODE_MASK) {
    case SQLITE_BUSY: case SQLITE_LOCKED: return err('LOCK_BUSY');
    case SQLITE_CONSTRAINT: return curationErr('CURATION_SCHEMA');
    case SQLITE_CORRUPT: case SQLITE_NOTADB: return curationErr('CURATION_STORE_FOREIGN');
    default: return err('IO_ERROR');
  }
}

function discard(db: DatabaseSync): void {
  try { db.close(); } catch { /* the caller already reports the failure */ }
}

type StoreFiles = {
  readonly dirExists: boolean;
  readonly db: BigIntStats | undefined;
  // A -wal or -shm file never belongs to a store in rollback mode.
  readonly walOrShm: boolean;
  readonly journal: boolean;
};

// A committer in another process deletes the -journal file while this process looks at it. The file then shows
// link count 0 or vanishes between the checks. Only that sidecar is checked again, a fixed number of times.
const JOURNAL_TRIES = 5;
const JOURNAL_PAUSE_MS = 5;

function checkSidecar(
  p: ProjectRef, guard: StoreArchive, mode: 'read' | 'write', rel: string, deadline: StoreDeadline,
): ShellResult<BigIntStats | undefined> {
  const once = (): ShellResult<BigIntStats | undefined> => {
    const guarded = guard.guardPath(p, rel, mode);
    return guarded.ok ? inspectLeaf(storePath(p, rel), 'file') : guarded;
  };
  const retry = rel.endsWith(NAMES.journalSuffix);
  let checked = once();
  for (let attempt = 1; retry && attempt < JOURNAL_TRIES && !checked.ok; attempt += 1) {
    // The pause uses only the time that the deadline has left.
    const pause = Math.min(JOURNAL_PAUSE_MS, busyMs(deadline));
    if (checked.error.code !== 'UNTRUSTED_FILE' || pause <= 0) break;
    pauseMs(pause);
    checked = once();
  }
  return checked;
}

/**
 * Guard order: project trust and the curation directory, then the database, -wal, -shm and -journal.
 * A creator in another process can make the database and its -journal after the database was read and before
 * the sidecars were read. So a sidecar with no database makes one more read of the database.
 */
function guardStore(
  p: ProjectRef, guard: StoreArchive, mode: 'read' | 'write', deadline: StoreDeadline,
): ShellResult<StoreFiles> {
  const dirGuard = guard.guardPath(p, STORE_DIR, mode);
  if (!dirGuard.ok) return dirGuard;
  const dir = inspectLeaf(storePath(p, STORE_DIR), 'directory');
  if (!dir.ok) return dir;
  if (dir.value === undefined) return ok({ dirExists: false, db: undefined, walOrShm: false, journal: false });
  let db: BigIntStats | undefined;
  let walOrShm = false;
  let journal = false;
  for (const suffix of ['', ...SIDECARS]) {
    const rel = join(STORE_DIR, `${STORE_FILE}${suffix}`);
    const leaf = checkSidecar(p, guard, mode, rel, deadline);
    if (!leaf.ok) return leaf;
    if (suffix === '') db = leaf.value;
    else if (suffix === NAMES.journalSuffix) journal = leaf.value !== undefined;
    else walOrShm = walOrShm || leaf.value !== undefined;
  }
  if (db === undefined && (walOrShm || journal)) {
    const again = checkSidecar(p, guard, mode, join(STORE_DIR, STORE_FILE), deadline);
    if (!again.ok) return again;
    db = again.value;
  }
  return ok({ dirExists: true, db, walOrShm, journal });
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const HEADER_BYTES = 100;
// Header bytes 18 and 19 are 1 for a rollback-journal file and 2 for a write-ahead-log file.
const ROLLBACK_FORMAT = 1;

/** Read the header bytes before SQLite opens the file, so a foreign file in another mode is never opened. */
function checkHeader(path: string, expected: BigIntStats): ShellResult<void> {
  const head = readLeadingBytes(path, expected, HEADER_BYTES);
  if (!head.ok) return head;
  const bytes = head.value;
  const known = bytes.length === HEADER_BYTES && bytes.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC) &&
    bytes[18] === ROLLBACK_FORMAT && bytes[19] === ROLLBACK_FORMAT &&
    bytes.readUInt32BE(60) === SCHEMA_VERSION && bytes.readUInt32BE(68) === APPLICATION_ID;
  return known ? ok(undefined) : curationErr('CURATION_STORE_FOREIGN');
}

type SchemaEntry = readonly [type: string, name: string, table: string, sql: string | null];

function readSchema(db: DatabaseSync): readonly SchemaEntry[] {
  return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()
    .map(row => [String(row.type), String(row.name), String(row.tbl_name), row.sql === null ? null : String(row.sql)]);
}

let expectedSchemaCache: readonly SchemaEntry[] | undefined;

/** The exact objects that the schema statements produce, read back the way a store is read. */
function expectedSchema(): readonly SchemaEntry[] {
  if (expectedSchemaCache === undefined) {
    const memory = new DatabaseSync(':memory:');
    try {
      memory.exec(SCHEMA_SQL);
      expectedSchemaCache = readSchema(memory);
    } finally {
      memory.close();
    }
  }
  return expectedSchemaCache;
}

function isKnownStore(db: DatabaseSync, p: ProjectRef, expected: string): boolean {
  // Any object that the expected schema lacks, including views and triggers, makes the lists differ.
  if (JSON.stringify(readSchema(db)) !== expected) return false;
  const identity = db.prepare('SELECT project FROM identity').all();
  return db.prepare('PRAGMA user_version').get()?.user_version === SCHEMA_VERSION &&
    db.prepare('PRAGMA application_id').get()?.application_id === APPLICATION_ID &&
    db.prepare('PRAGMA journal_mode').get()?.journal_mode === JOURNAL_MODE &&
    identity.length === 1 && identity[0]?.project === p.projectId;
}

/**
 * Read-only checks of the schema, version, application id, journal mode and project identity. All reads run
 * in one deferred transaction: one lock step, one wait of the remaining deadline and one snapshot.
 * The transaction always ends, with a rollback when a read fails.
 */
function verifyStore(db: DatabaseSync, p: ProjectRef, deadline: StoreDeadline): ShellResult<void> {
  let begun = false;
  try {
    // The expected schema comes from a memory database, so it is built before the read lock is taken.
    const expected = JSON.stringify(expectedSchema());
    limitWait(db, deadline);
    db.exec('BEGIN');
    begun = true;
    const known = isKnownStore(db, p, expected);
    db.exec('COMMIT');
    begun = false;
    return known ? ok(undefined) : curationErr('CURATION_STORE_FOREIGN');
  } catch (cause) {
    return sqliteFailure(cause);
  } finally {
    if (begun) {
      try { db.exec('ROLLBACK'); } catch { /* the original failure is the one to report */ }
    }
  }
}

/** Open a connection and prove that it holds the inspected file. The path guards run before this call. */
function connect(path: string, expected: BigIntStats, readOnly: boolean, deadline: StoreDeadline): ShellResult<DatabaseSync> {
  const before = openFileIdentities();
  if (!before.ok) return before;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly, timeout: busyMs(deadline), allowExtension: false });
  } catch (cause) {
    return sqliteFailure(cause);
  }
  const held = newFileMatches(before.value, expected);
  if (!held.ok) {
    discard(db);
    return held;
  }
  try {
    // A per-connection setting; it never changes the file.
    db.exec('PRAGMA trusted_schema = OFF');
  } catch (cause) {
    discard(db);
    return sqliteFailure(cause);
  }
  return ok(db);
}

function applySafetyPragmas(db: DatabaseSync): ShellResult<void> {
  try {
    for (const pragma of SAFETY_PRAGMAS) db.exec(pragma);
    return ok(undefined);
  } catch (cause) {
    return sqliteFailure(cause);
  }
}

function portsOf(options: StoreOptions): StorePorts {
  return { archive: options.archive ?? archive, stages: options.stages ?? noStages };
}

function register(p: ProjectRef, path: string, mode: 'read' | 'write', db: DatabaseSync, ports: StorePorts): Store {
  const store: Store = Object.freeze({ mode, project: p, path, ...ports });
  handles.set(store, { db, open: true });
  return store;
}

function initialize(p: ProjectRef, path: string, expected: BigIntStats, options: StoreOptions): ShellResult<Store> {
  const connected = connect(path, expected, false, options.deadline);
  if (!connected.ok) return connected;
  const db = connected.value;
  let begun = false;
  try {
    // The journal mode is set here only. Later opens verify it.
    if (db.prepare(`PRAGMA journal_mode = ${JOURNAL_MODE}`).get()?.journal_mode !== JOURNAL_MODE) {
      discard(db);
      return curationErr('CURATION_STORE_FOREIGN');
    }
    // The open set the timeout earlier. The exclusive lock waits only for the time that is left now.
    limitWait(db, options.deadline);
    db.exec('BEGIN EXCLUSIVE');
    begun = true;
    const current = inspectLeaf(path, 'file');
    if (!current.ok || !sameFile(current.value, expected) || current.value?.size !== 0n) {
      db.exec('ROLLBACK');
      discard(db);
      return err('NOT_ACTIVE');
    }
    db.exec(SCHEMA_SQL);
    db.prepare('INSERT INTO identity (id, project, enabled, generation, revision) VALUES (1, ?, 1, 1, 0)')
      .run(p.projectId);
    db.exec('INSERT INTO budgets (id) VALUES (1)');
    db.exec('INSERT INTO header_scan (id) VALUES (1)');
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    limitWait(db, options.deadline);
    db.exec('COMMIT');
    begun = false;
    const pragmas = applySafetyPragmas(db);
    if (!pragmas.ok) {
      discard(db);
      return pragmas;
    }
    return ok(register(p, path, 'write', db, portsOf(options)));
  } catch (cause) {
    if (begun) {
      try { db.exec('ROLLBACK'); } catch { /* closing the connection rolls back */ }
    }
    discard(db);
    return sqliteFailure(cause);
  }
}

/**
 * Create a new store. The database file is created exclusively, so a second creator refuses and
 * never adopts the file. An empty file that this call did not create is never a new store.
 */
export function createStore(p: ProjectRef, options: StoreOptions): ShellResult<Store> {
  const guard = options.archive ?? archive;
  return withUmask(PRIVATE_UMASK, () => {
    let files = guardStore(p, guard, 'write', options.deadline);
    if (!files.ok) return files;
    if (!files.value.dirExists) {
      const made = makeDirectory(storePath(p, STORE_DIR));
      if (!made.ok) return made;
      files = guardStore(p, guard, 'write', options.deadline);
      if (!files.ok) return files;
    }
    if (files.value.db !== undefined) return curationErr('CURATION_STORE_EXISTS');
    if (files.value.walOrShm || files.value.journal) return curationErr('CURATION_STORE_FOREIGN');
    const path = storePath(p, join(STORE_DIR, STORE_FILE));
    const created = createEmptyFile(path);
    if (!created.ok) return created.error.code === 'CONCURRENT_CHANGE' ? curationErr('CURATION_STORE_EXISTS') : created;
    const initialized = initialize(p, path, created.value, options);
    if (!initialized.ok) discardCreated(p, guard, created.value, options.deadline);
    return initialized;
  });
}

/**
 * After a failed initialization, remove the file that this call created, so that a later create can run.
 * The file goes only when the guards still show the same empty private file and no sidecar. Any other
 * file stays, and so does the original error.
 */
function discardCreated(p: ProjectRef, guard: StoreArchive, created: BigIntStats, deadline: StoreDeadline): void {
  const files = guardStore(p, guard, 'write', deadline);
  if (!files.ok || files.value.walOrShm || files.value.journal) return;
  if (!sameFile(files.value.db, created) || files.value.db?.size !== 0n) return;
  removeCreatedEmptyFile(storePath(p, join(STORE_DIR, STORE_FILE)), created);
}

/**
 * Verify an existing store through a read-only connection first. SQLite cannot recover a hot rollback
 * journal on that connection, so a store with a pending recovery is refused before any change.
 */
function openExisting(p: ProjectRef, options: StoreOptions, mode: 'read' | 'write'): ShellResult<Store> {
  const guard = options.archive ?? archive;
  return withUmask(PRIVATE_UMASK, () => {
    const files = guardStore(p, guard, mode, options.deadline);
    if (!files.ok) return files;
    if (files.value.walOrShm) return curationErr('CURATION_STORE_FOREIGN');
    if (files.value.db === undefined) return err('NOT_FOUND');
    const path = storePath(p, join(STORE_DIR, STORE_FILE));
    const header = checkHeader(path, files.value.db);
    if (!header.ok) return header;

    const reader = connect(path, files.value.db, true, options.deadline);
    if (!reader.ok) return reader;
    const verified = verifyStore(reader.value, p, options.deadline);
    if (!verified.ok) {
      discard(reader.value);
      return verified;
    }
    if (mode === 'read') return settle(p, path, 'read', reader.value, options);
    discard(reader.value);
    const writer = connect(path, files.value.db, false, options.deadline);
    if (!writer.ok) return writer;
    const again = verifyStore(writer.value, p, options.deadline);
    if (!again.ok) {
      discard(writer.value);
      return again;
    }
    return settle(p, path, 'write', writer.value, options);
  });
}

function settle(
  p: ProjectRef, path: string, mode: 'read' | 'write', db: DatabaseSync, options: StoreOptions,
): ShellResult<Store> {
  const pragmas = applySafetyPragmas(db);
  if (!pragmas.ok) {
    discard(db);
    return pragmas;
  }
  const store = register(p, path, mode, db, portsOf(options));
  const handle = handles.get(store);
  if (handle !== undefined && options.writeGate !== undefined) handle.writeGate = options.writeGate;
  return ok(store);
}

/** Open an existing store for reading and writing after the schema, version, identity and mode checks. */
export function openStore(p: ProjectRef, options: StoreOptions): ShellResult<Store> {
  return openExisting(p, options, 'write');
}

/** Open an existing store on a read-only connection. The open creates and changes no file. */
export function openStoreReadOnly(p: ProjectRef, options: StoreOptions): ShellResult<Store> {
  return openExisting(p, options, 'read');
}

/**
 * Whether a `-journal` file is left next to an absent database. Such a file holds page content of a store
 * that is gone. The check runs the same guards as an open and creates and changes no file.
 */
export function hasLeftoverJournal(p: ProjectRef, options: StoreOptions): ShellResult<boolean> {
  const files = guardStore(p, options.archive ?? archive, 'read', options.deadline);
  return files.ok ? ok(files.value.journal) : files;
}

export function closeStore(store: Store): Result<void> {
  const handle = handles.get(store);
  if (handle === undefined) return err('BAD_INPUT');
  if (!handle.open) return ok(undefined);
  handle.open = false;
  try {
    handle.db.close();
    return ok(undefined);
  } catch {
    return err('IO_ERROR');
  }
}

export type Row = Readonly<Record<string, SQLOutputValue>>;
export type Param = SQLInputValue;

export interface ReadTx {
  get(sql: string, ...params: readonly Param[]): Row | undefined;
  all(sql: string, ...params: readonly Param[]): readonly Row[];
}

export interface WriteTx extends ReadTx {
  run(sql: string, ...params: readonly Param[]): { readonly changes: number };
  exec(sql: string): void;
}

export interface ReadTxOptions {
  readonly mode: 'read';
  readonly deadline: StoreDeadline;
}

export interface WriteTxOptions {
  readonly mode: 'write';
  readonly deadline: StoreDeadline;
  /** `keep` commits without raising the store revision. Claim and spawn bookkeeping use it: they change no item or purge state. */
  readonly revision?: 'raise' | 'keep';
}

function transactionFailure(cause: unknown): ShellResult<never> {
  // SQLite errors carry a result code. Any other throw came from the callback.
  const sqlite = typeof cause === 'object' && cause !== null && 'errcode' in cause && typeof cause.errcode === 'number';
  return sqlite ? sqliteFailure(cause) : err('INTERNAL');
}

function totalChanges(db: DatabaseSync): number {
  return Number(db.prepare('SELECT total_changes() AS n').get()?.n);
}

// A read transaction type hides run and exec. SQLite also refuses a write while the transaction is a read.
function makeTx(db: DatabaseSync): WriteTx {
  return Object.freeze({
    get: (sql: string, ...params: readonly Param[]) => db.prepare(sql).get(...params),
    all: (sql: string, ...params: readonly Param[]) => db.prepare(sql).all(...params),
    run: (sql: string, ...params: readonly Param[]) => ({ changes: Number(db.prepare(sql).run(...params).changes) }),
    exec: (sql: string) => { db.exec(sql); },
  });
}

function runTx<T>(
  db: DatabaseSync, readOnlyConnection: boolean, options: ReadTxOptions | WriteTxOptions,
  run: (tx: WriteTx) => ShellResult<T>,
): ShellResult<T> {
  const write = options.mode === 'write';
  const raiseRevision = options.mode === 'write' && options.revision !== 'keep';
  let begun = false;
  let queryOnly = false;
  try {
    limitWait(db, options.deadline);
    if (!write && !readOnlyConnection) {
      db.exec('PRAGMA query_only = ON');
      queryOnly = true;
    }
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    begun = true;
    const before = write ? totalChanges(db) : 0;
    const outcome = run(makeTx(db));
    if (!outcome.ok) return outcome;
    if (raiseRevision && totalChanges(db) > before) {
      db.exec('UPDATE identity SET revision = revision + 1 WHERE id = 1');
    }
    // The commit needs the exclusive lock: a second lock step, with only the time that is left.
    limitWait(db, options.deadline);
    db.exec('COMMIT');
    begun = false;
    return outcome;
  } catch (cause) {
    return transactionFailure(cause);
  } finally {
    // A failed result, a throw and a failed commit all leave the transaction open: undo it.
    if (begun) {
      try { db.exec('ROLLBACK'); } catch { /* the original failure is the one to report */ }
    }
    if (queryOnly) {
      try { db.exec('PRAGMA query_only = OFF'); } catch { /* a closed connection has no setting */ }
    }
  }
}

/**
 * Run one transaction. A write uses BEGIN IMMEDIATE and a read uses a deferred BEGIN. The transaction
 * rolls back on a failed result, a thrown error and a commit error, so a partial refusal never commits.
 * A write that changed rows raises the store revision once, unless it asks to keep the revision.
 * Each lock step (BEGIN IMMEDIATE and COMMIT for a write) waits only for the time that is left. SQLite can end
 * a wait up to one of its sleep steps after the limit (measured about 45 to 80 ms), so a write can take that
 * long past its deadline at each of its two lock steps.
 */
export function withTx<T>(store: Store, options: ReadTxOptions, run: (tx: ReadTx) => ShellResult<T>): ShellResult<T>;
export function withTx<T>(store: Store, options: WriteTxOptions, run: (tx: WriteTx) => ShellResult<T>): ShellResult<T>;
export function withTx<T>(
  store: Store, options: ReadTxOptions | WriteTxOptions, run: (tx: WriteTx) => ShellResult<T>,
): ShellResult<T> {
  const handle = handles.get(store);
  if (handle === undefined || !handle.open) return err('BAD_INPUT');
  if (options.mode === 'write' && store.mode !== 'write') return err('BAD_INPUT');
  const transaction = () => withUmask(PRIVATE_UMASK, () => runTx(handle.db, store.mode === 'read', options, run));
  return options.mode === 'write' && handle.writeGate !== undefined ? handle.writeGate(transaction) : transaction();
}
