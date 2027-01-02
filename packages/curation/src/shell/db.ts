import { isManagedOnDisk, storePath } from '@internal/archive';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { BigIntStats } from 'node:fs';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { claimIsLive } from '../core/claim-lease.js';
import { SCHEMA_1, SCHEMA_2 } from './db-schema.js';
import { int } from './rows.js';
import {
  createEmptyFile, inspectLeaf, makeDirectory, newFileMatches, openFileIdentities, pauseMs, readFileEnds, readLeadingBytes,
  removeCreatedEmptyFile, sameFile, withUmask,
} from './fsguard.js';
import { archive, noStages } from './ports.js';
import type { ArchivePort, StagePort } from './ports.js';

/** The one journal mode of the store. A new store sets it; every later open verifies it. */
export const JOURNAL_MODE = 'delete';
export const SCHEMA_VERSION = 2;
const LEGACY_VERSION = 1;
type StoreVersion = typeof SCHEMA_VERSION | typeof LEGACY_VERSION;

function knownVersion(value: unknown): value is StoreVersion {
  return value === LEGACY_VERSION || value === SCHEMA_VERSION;
}
// The ASCII bytes of "MCUR" mark the file as a curation store.
export const APPLICATION_ID = 0x4d435552;
export const STORE_FILE = 'curation.db';

const PRIVATE_UMASK = 0o077;
const MAX_BUSY_MS = 600_000;
/** The curation folder, relative to the project root. */
export const STORE_DIR = join(NAMES.dataDir, NAMES.curationDir);
const SIDECARS = [NAMES.walSuffix, NAMES.shmSuffix, NAMES.journalSuffix] as const;

export const SCHEMA_SQL = SCHEMA_2.join(';\n');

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

export interface UpgradeContext {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function blocksUpgrade(p: ProjectRef, context: UpgradeContext): Result<boolean> {
  const managed = isManagedOnDisk(p, 'record');
  return managed.ok ? ok(managed.value && (context.env ?? process.env)[NAMES.consentFileEnv] === undefined) : managed;
}

export interface StoreOptions extends UpgradeContext {
  readonly deadline: StoreDeadline;
  readonly now?: () => number;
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
  readonly version: StoreVersion;
  readonly project: ProjectRef;
  readonly path: string;
}

type Handle = { readonly db: DatabaseSync; open: boolean };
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
  readonly journal: BigIntStats | undefined;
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
  if (dir.value === undefined) return ok({ dirExists: false, db: undefined, walOrShm: false, journal: undefined });
  let db: BigIntStats | undefined;
  let walOrShm = false;
  let journal: BigIntStats | undefined;
  for (const suffix of ['', ...SIDECARS]) {
    const rel = join(STORE_DIR, `${STORE_FILE}${suffix}`);
    const leaf = checkSidecar(p, guard, mode, rel, deadline);
    if (!leaf.ok) return leaf;
    if (suffix === '') db = leaf.value;
    else if (suffix === NAMES.journalSuffix) journal = leaf.value;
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

/** Read the header bytes before SQLite opens the file, so a foreign file in another mode is never opened. Gives the page size. */
function checkHeader(path: string, expected: BigIntStats): ShellResult<number> {
  const head = readLeadingBytes(path, expected, HEADER_BYTES);
  if (!head.ok) return head;
  const bytes = head.value;
  const known = bytes.length === HEADER_BYTES && bytes.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC) &&
    bytes[18] === ROLLBACK_FORMAT && bytes[19] === ROLLBACK_FORMAT &&
    knownVersion(bytes.readUInt32BE(60)) && bytes.readUInt32BE(68) === APPLICATION_ID;
  if (!known) return curationErr('CURATION_STORE_FOREIGN');
  const pageSize = bytes.readUInt16BE(16);
  // SQLite writes 1 for the largest page, which has no place in two bytes.
  return ok(pageSize === 1 ? 65_536 : pageSize);
}

type SchemaEntry = readonly [type: string, name: string, table: string, sql: string | null];

function readSchema(db: DatabaseSync): readonly SchemaEntry[] {
  return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all()
    .map(row => [String(row.type), String(row.name), String(row.tbl_name), row.sql === null ? null : String(row.sql)]);
}

const schemaCache = new Map<StoreVersion, readonly SchemaEntry[]>();

/** The exact objects that the schema statements produce, read back the way a store is read. */
function expectedSchema(version: StoreVersion): readonly SchemaEntry[] {
  const cached = schemaCache.get(version);
  if (cached !== undefined) return cached;
  const memory = new DatabaseSync(':memory:');
  try {
    memory.exec(version === SCHEMA_VERSION ? SCHEMA_SQL : SCHEMA_1.join(';\n'));
    const schema = readSchema(memory);
    schemaCache.set(version, schema);
    return schema;
  } finally {
    memory.close();
  }
}

function isKnownStore(db: DatabaseSync, p: ProjectRef, version: StoreVersion): boolean {
  // Any object that the expected schema lacks, including views and triggers, makes the lists differ.
  if (JSON.stringify(readSchema(db)) !== JSON.stringify(expectedSchema(version))) return false;
  const identity = db.prepare('SELECT project FROM identity').all();
  return db.prepare('PRAGMA user_version').get()?.user_version === version &&
    db.prepare('PRAGMA application_id').get()?.application_id === APPLICATION_ID &&
    db.prepare('PRAGMA journal_mode').get()?.journal_mode === JOURNAL_MODE &&
    identity.length === 1 && identity[0]?.project === p.projectId;
}

/**
 * Read-only checks of the schema, version, application id, journal mode and project identity. All reads run
 * in one deferred transaction: one lock step, one wait of the remaining deadline and one snapshot.
 * The transaction always ends, with a rollback when a read fails.
 */
function verifyStore(db: DatabaseSync, p: ProjectRef, deadline: StoreDeadline): ShellResult<StoreVersion> {
  let begun = false;
  try {
    limitWait(db, deadline);
    db.exec('BEGIN');
    begun = true;
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    const known = knownVersion(version) && isKnownStore(db, p, version);
    db.exec('COMMIT');
    begun = false;
    return known ? ok(version) : curationErr('CURATION_STORE_FOREIGN');
  } catch (cause) {
    return sqliteFailure(cause);
  } finally {
    if (begun) {
      try { db.exec('ROLLBACK'); } catch { /* the original failure is the one to report */ }
    }
  }
}

// Each rebuild uses the exact CREATE statement of a fresh store. The original table is renamed, not copied
// to a backup. The child tables refer to the final names and are never changed.
const REBUILDS = [
  ['identity', '*'],
  ['items', `*, CASE WHEN state != 'active' THEN 'none' WHEN pinned = 1 THEN 'kept' ELSE 'ready' END, NULL, 0`],
  ['history', '*'],
  ['graveyard', '*, NULL'],
  ['session_scan', '*, 0, CASE WHEN user_events > 0 THEN updated_ms END'],
  ['budgets', `*, 0, CASE WHEN EXISTS (SELECT 1 FROM items WHERE state = 'active') THEN coalesce(last_review_ms, ?) END, 0`],
] as const;

function tableCounts(db: DatabaseSync, schema: readonly SchemaEntry[]): readonly unknown[] {
  return schema.filter(([type]) => type === 'table').map(([, name]) =>
    db.prepare(`SELECT count(*) AS n FROM ${name}`).get()?.n);
}

const SOURCE_KEYS = [
  ['item_sources', 'item_id'], ['history_sources', 'history_id'], ['graveyard_sources', 'graveyard_id'],
] as const;

function sourceDigest(db: DatabaseSync): string {
  const hash = createHash('sha256');
  for (const [table, key] of SOURCE_KEYS) {
    hash.update(table);
    const rows = db.prepare(`SELECT hex(${key}), hex(session_id), CAST(seq AS TEXT), gone
      FROM ${table} ORDER BY ${key}, session_id, seq`);
    for (const row of rows.iterate()) hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}

function checkMigrationClaim(db: DatabaseSync, nowMs: number): ShellResult<void> {
  const claim = db.prepare('SELECT generation, heartbeat_ms FROM claims WHERE id = 1').get();
  if (claim === undefined) return ok(undefined);
  const ownerGeneration = int(claim, 'generation');
  const heartbeatMs = int(claim, 'heartbeat_ms');
  const generation = int(db.prepare('SELECT generation FROM identity').get() ?? {}, 'generation');
  if (ownerGeneration === undefined || heartbeatMs === undefined || generation === undefined) {
    return curationErr('CURATION_STORE_FOREIGN');
  }
  return claimIsLive({ generation: ownerGeneration, heartbeatMs }, generation, nowMs)
    ? curationErr('CURATION_CLAIM_HELD') : ok(undefined);
}

function rebuildStore(db: DatabaseSync, nowMs: number): ShellResult<void> {
  for (const [table, select] of REBUILDS) {
    const create = SCHEMA_2.find(sql => sql.startsWith(`CREATE TABLE ${table} (`));
    if (create === undefined) return err('INTERNAL');
    db.exec(`ALTER TABLE ${table} RENAME TO upgrade_source`);
    db.exec(create);
    const copy = db.prepare(`INSERT INTO ${table} SELECT ${select} FROM upgrade_source`);
    if (table === 'budgets') copy.run(nowMs);
    else copy.run();
    db.exec('DROP TABLE upgrade_source');
  }
  for (const sql of SCHEMA_2) {
    if (sql.startsWith('CREATE INDEX items_by_state ') || sql.startsWith('CREATE TABLE attempts (')) db.exec(sql);
  }
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return ok(undefined);
}

function upgradeStore(db: DatabaseSync, p: ProjectRef, options: StoreOptions): ShellResult<void> {
  let begun = false;
  try {
    const tables = expectedSchema(LEGACY_VERSION);
    expectedSchema(SCHEMA_VERSION);
    // Set these outside the transaction. Rename must not change the child foreign key definitions.
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON');
    if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 0 ||
      db.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table !== 1 ||
      db.prepare('PRAGMA secure_delete').get()?.secure_delete !== 1) return err('IO_ERROR');
    limitWait(db, options.deadline);
    db.exec('BEGIN EXCLUSIVE');
    begun = true;
    if (isKnownStore(db, p, SCHEMA_VERSION)) return ok(undefined);
    if (!isKnownStore(db, p, LEGACY_VERSION)) return curationErr('CURATION_STORE_FOREIGN');
    const nowMs = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return err('BAD_INPUT');
    const lease = checkMigrationClaim(db, nowMs);
    if (!lease.ok) return lease;
    const identity = JSON.stringify(db.prepare('SELECT * FROM identity').get());
    const counts = JSON.stringify(tableCounts(db, tables));
    const sources = sourceDigest(db);
    const blocked = blocksUpgrade(p, options);
    if (!blocked.ok) return blocked;
    if (blocked.value) return err('UPGRADE_MANAGED');
    const rebuilt = rebuildStore(db, nowMs);
    if (!rebuilt.ok) return rebuilt;
    if (!isKnownStore(db, p, SCHEMA_VERSION) ||
      JSON.stringify(db.prepare('SELECT id, project, enabled, generation, store_revision AS revision, debt FROM identity').get()) !== identity ||
      JSON.stringify(tableCounts(db, tables)) !== counts || sourceDigest(db) !== sources ||
      db.prepare('SELECT count(*) AS n FROM attempts').get()?.n !== 0 ||
      db.prepare('PRAGMA foreign_key_check').get() !== undefined ||
      db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') return curationErr('CURATION_STORE_FOREIGN');
    limitWait(db, options.deadline);
    db.exec('COMMIT');
    begun = false;
    return ok(undefined);
  } catch (cause) {
    return sqliteFailure(cause);
  } finally {
    if (begun) {
      try { db.exec('ROLLBACK'); } catch { /* closing the connection rolls back */ }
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
  const held = newFileMatches(before.value, expected, () => busyMs(deadline));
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

function register(
  p: ProjectRef, path: string, mode: 'read' | 'write', db: DatabaseSync, ports: StorePorts, version: StoreVersion,
): Store {
  const store: Store = Object.freeze({ mode, project: p, path, version, ...ports });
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
    db.prepare('INSERT INTO identity (id, project, enabled, generation, store_revision) VALUES (1, ?, 1, 1, 0)')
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
    return ok(register(p, path, 'write', db, portsOf(options), SCHEMA_VERSION));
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

const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const JOURNAL_HEADER_BYTES = 28;

/** Each page record of a journal also holds a page number and a checksum. */
const JOURNAL_RECORD_EXTRA = 8;

/**
 * Refuse a journal that SQLite must not use on this store: a damaged header, the pages of another store, a part that
 * is missing, or the name of a second file at its end. The writers of this store never name a second file.
 */
function checkJournal(path: string, expected: BigIntStats, pageSize: number): ShellResult<void> {
  const ends = readFileEnds(path, expected, JOURNAL_HEADER_BYTES, JOURNAL_MAGIC.length);
  if (!ends.ok) return ends;
  const { head, tail, size } = ends.value;
  // A writer that stops before it syncs the header leaves zeros here. The store did not change yet.
  if (head.length === 0 || head[0] === 0) return ok(undefined);
  if (head.length !== JOURNAL_HEADER_BYTES || !head.subarray(0, JOURNAL_MAGIC.length).equals(JOURNAL_MAGIC)) {
    return curationErr('CURATION_STORE_JOURNAL');
  }
  const records = head.readUInt32BE(8);
  const sector = head.readUInt32BE(20);
  const complete = sector >= 512 && sector <= 65_536 && (sector & (sector - 1)) === 0 &&
    size >= BigInt(sector) + BigInt(records) * BigInt(pageSize + JOURNAL_RECORD_EXTRA);
  return complete && head.readUInt32BE(24) === pageSize && !tail.equals(JOURNAL_MAGIC)
    ? ok(undefined) : curationErr('CURATION_STORE_JOURNAL');
}

/**
 * The checks before SQLite recovers an interrupted write: the same store, its header and its journal. Another process
 * can recover the store first, or write again, so a journal that goes away is looked at again, a fixed number of times.
 */
function checkRecovery(
  p: ProjectRef, guard: StoreArchive, path: string, expected: BigIntStats, deadline: StoreDeadline,
): ShellResult<void> {
  let checked: ShellResult<void> = ok(undefined);
  for (let attempt = 0; attempt < JOURNAL_TRIES; attempt += 1) {
    const files = guardStore(p, guard, 'write', deadline);
    if (!files.ok) return files;
    if (files.value.walOrShm) return curationErr('CURATION_STORE_FOREIGN');
    if (!sameFile(files.value.db, expected)) return err('NOT_ACTIVE');
    const header = checkHeader(path, expected);
    if (!header.ok) return header;
    if (files.value.journal === undefined) return ok(undefined);
    checked = checkJournal(`${path}${NAMES.journalSuffix}`, files.value.journal, header.value);
    const pause = Math.min(JOURNAL_PAUSE_MS, busyMs(deadline));
    if (checked.ok || checked.error.code !== 'UNTRUSTED_FILE' || pause <= 0) return checked;
    pauseMs(pause);
  }
  return checked;
}

function openVerified(
  p: ProjectRef, path: string, expected: BigIntStats, mode: 'read' | 'write', deadline: StoreDeadline,
): ShellResult<{ readonly db: DatabaseSync; readonly version: StoreVersion }> {
  const connection = connect(path, expected, mode === 'read', deadline);
  if (!connection.ok) return connection;
  const db = connection.value;
  const verified = verifyStore(db, p, deadline);
  if (verified.ok) return ok({ db, version: verified.value });
  discard(db);
  return verified;
}

/**
 * Verify an existing store through a read-only connection first. SQLite cannot recover an interrupted write on that
 * connection, so a read refuses such a store and changes nothing. A write checks the journal, then SQLite recovers it.
 */
function openExisting(p: ProjectRef, options: StoreOptions, mode: 'read' | 'write'): ShellResult<Store> {
  const guard = options.archive ?? archive;
  return withUmask(PRIVATE_UMASK, () => {
    const files = guardStore(p, guard, mode, options.deadline);
    if (!files.ok) return files;
    if (files.value.walOrShm) return curationErr('CURATION_STORE_FOREIGN');
    const expected = files.value.db;
    if (expected === undefined) return err('NOT_FOUND');
    const path = storePath(p, join(STORE_DIR, STORE_FILE));
    const header = checkHeader(path, expected);
    if (!header.ok) return header;

    const reader = openVerified(p, path, expected, 'read', options.deadline);
    if (reader.ok) {
      if (mode === 'read') return settle(p, path, 'read', reader.value.db, options, reader.value.version);
      discard(reader.value.db);
    } else {
      if (mode === 'read' || reader.error.code !== 'CURATION_STORE_JOURNAL') return reader;
      const recoverable = checkRecovery(p, guard, path, expected, options.deadline);
      if (!recoverable.ok) return recoverable;
    }
    const writer = openVerified(p, path, expected, 'write', options.deadline);
    if (!writer.ok) return writer;
    const { db, version } = writer.value;
    if (version === LEGACY_VERSION) {
      const safe = applySafetyPragmas(db);
      const upgraded = safe.ok ? upgradeStore(db, p, options) : safe;
      if (!upgraded.ok) {
        discard(db);
        return upgraded;
      }
    }
    return settle(p, path, 'write', db, options, SCHEMA_VERSION);
  });
}

function settle(
  p: ProjectRef, path: string, mode: 'read' | 'write', db: DatabaseSync, options: StoreOptions, version: StoreVersion,
): ShellResult<Store> {
  const pragmas = applySafetyPragmas(db);
  if (!pragmas.ok) {
    discard(db);
    return pragmas;
  }
  return ok(register(p, path, mode, db, portsOf(options), version));
}

/** Open an existing store for reading and writing after the schema, version, identity and mode checks. */
export function openStore(p: ProjectRef, options: StoreOptions): ShellResult<Store> {
  return openExisting(p, options, 'write');
}

/** Open an existing store on a read-only connection. The open creates and changes no file. */
export function openStoreReadOnly(p: ProjectRef, options: StoreOptions): ShellResult<Store> {
  return openExisting(p, options, 'read');
}

/** The command that recovers the interrupted write of this store, if an open for writing can do it. Changes no file. */
export function recoveryCommand(p: ProjectRef, options: StoreOptions): string | undefined {
  const guard = options.archive ?? archive;
  const files = guardStore(p, guard, 'write', options.deadline);
  if (!files.ok || files.value.db === undefined) return undefined;
  const path = storePath(p, join(STORE_DIR, STORE_FILE));
  if (!checkRecovery(p, guard, path, files.value.db, options.deadline).ok) return undefined;
  // A managed project refuses `archive init`.
  const managed = isManagedOnDisk(p, 'record');
  return managed.ok && managed.value ? 'devflow archive --enable --project' : 'archive init';
}

/** Check the upgrade of a command that must change other files first. */
export function checkStoreUpgrade(p: ProjectRef, options: StoreOptions): ShellResult<void> {
  const blocked = blocksUpgrade(p, options);
  if (!blocked.ok) return blocked;
  if (!blocked.value) return ok(undefined);
  const opened = openStoreReadOnly(p, options);
  if (!opened.ok) {
    if (opened.error.code === 'NOT_FOUND' || opened.error.code === 'NO_ANCHOR') return ok(undefined);
    // The version is not known before the recovery, so this write belongs to DevFlow too.
    return opened.error.code === 'CURATION_STORE_JOURNAL' ? err('UPGRADE_MANAGED') : opened;
  }
  const closed = closeStore(opened.value);
  if (!closed.ok) return closed;
  return opened.value.version === LEGACY_VERSION ? err('UPGRADE_MANAGED') : ok(undefined);
}

/**
 * Whether a `-journal` file is left next to an absent database. Such a file holds page content of a store
 * that is gone. The check runs the same guards as an open and creates and changes no file.
 */
export function hasLeftoverJournal(p: ProjectRef, options: StoreOptions): ShellResult<boolean> {
  const files = guardStore(p, options.archive ?? archive, 'read', options.deadline);
  return files.ok ? ok(files.value.journal !== undefined) : files;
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
      db.exec('UPDATE identity SET store_revision = store_revision + 1 WHERE id = 1');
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
  return withUmask(PRIVATE_UMASK, () => runTx(handle.db, store.mode === 'read', options, run));
}
