import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { curationErr } from '../core/errors.js';
import type { ShellResult } from '../core/errors.js';
import { parseMatchRequest } from '../core/purge.js';
import type { MatchRequest } from '../core/purge.js';
import { parseItemId } from '../core/schema.js';
import { closeStore, deadlineIn, hasLeftoverJournal, openStoreReadOnly, withTx } from './db.js';
import type { ReadTx, StoreDeadline } from './db.js';
import type { ArchivePort } from './ports.js';
import type { StagePort } from './ports.js';
import { damaged, text } from './rows.js';

export interface MatchDeps {
  readonly archive: Pick<ArchivePort, 'guardPath'>;
  readonly stages: StagePort;
  /** A test seam. The default is the worker file that sits next to this module. */
  readonly workerUrl?: URL;
}

export interface MatchResult {
  // The contract type has mutable arrays, so the result has them too.
  hits: { itemId: string }[];
  /** False means that some text was not scanned. The caller must report not clean and exit nonzero. */
  complete: boolean;
}

// Under Vitest this module runs from its `.ts` source and Node strips the types of the worker file.
// After the build both files are `.js`. The worker file has no import of a local module. Its name differs from the
// archive match worker, because the cli bundle puts both workers in the folder of its chunks.
const WORKER_FILE = import.meta.url.endsWith('.ts') ? './curation-match-worker.ts' : './curation-match-worker.js';
const DEFAULT_WORKER = new URL(WORKER_FILE, import.meta.url);
const WORKER_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 });
const PAGE_ROWS = 100;
const MAX_PAGES_PER_TABLE = 100;
const MAX_STAGE_TEXTS = 1_000;
const STAGE_BATCH = 100;

/** A regex worker that the caller drives one batch at a time and waits for without leaving the call. */
interface RegexWorker {
  /** The indexes of the matching texts. Fails when the worker misses the wait or answers badly. */
  test(texts: readonly string[], waitMs: number): ShellResult<readonly number[]>;
  close(): void;
}

function readReply(value: unknown, size: number): ShellResult<readonly number[]> {
  if (typeof value !== 'object' || value === null || !('hits' in value) || !Array.isArray(value.hits)) return err('INTERNAL');
  const hits: readonly unknown[] = value.hits;
  const valid = hits.every(hit => typeof hit === 'number' && Number.isSafeInteger(hit) && hit >= 0 && hit < size);
  return valid ? ok(hits as readonly number[]) : err('INTERNAL');
}

/**
 * Start the worker thread. The wait is synchronous: the caller posts a batch, then blocks in `Atomics.wait`
 * on a shared word until the worker posts its reply and sets the word, or until the time is up. A regex
 * that never returns therefore costs one deadline, and the worker is terminated.
 */
function startWorker(url: URL, request: MatchRequest): ShellResult<RegexWorker> {
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { port1, port2 } = new MessageChannel();
  let worker: Worker;
  try {
    worker = new Worker(url, {
      workerData: { signal, port: port2, source: request.source, flags: request.flags },
      transferList: [port2],
      env: {},
      resourceLimits: WORKER_LIMITS,
    });
  } catch {
    port1.close();
    port2.close();
    return err('IO_ERROR');
  }
  worker.unref();
  // A fault in the worker shows as a missed reply. It is never an uncaught event of this process.
  worker.on('error', () => undefined);
  return ok({
    test(texts, waitMs) {
      const budget = Math.floor(waitMs);
      if (!(budget >= 1)) return err('IO_ERROR');
      Atomics.store(signal, 0, 0);
      port1.postMessage({ texts });
      if (Atomics.wait(signal, 0, 0, budget) === 'timed-out') return err('IO_ERROR');
      return readReply(receiveMessageOnPort(port1)?.message, texts.length);
    },
    close() {
      port1.close();
      void worker.terminate();
    },
  });
}

interface Table {
  readonly sql: string;
  readonly fields: readonly string[];
  readonly start: string | number;
}

// Each query returns the owning item id as `owner`, the paging key as `key` and the text columns.
// The id of an item is its key; a history or graveyard copy has its own key and names its item.
const TABLES: readonly Table[] = Object.freeze([
  { sql: 'SELECT id AS owner, id AS key, title, line, body, why FROM items WHERE id > ? ORDER BY id LIMIT ?',
    fields: ['title', 'line', 'body', 'why'], start: '' },
  { sql: 'SELECT item_id AS owner, id AS key, title, line, body, why FROM history WHERE id > ? ORDER BY id LIMIT ?',
    fields: ['title', 'line', 'body', 'why'], start: 0 },
  { sql: `SELECT item_id AS owner, id AS key, title, line, body, why, reason FROM graveyard
    WHERE id > ? ORDER BY id LIMIT ?`, fields: ['title', 'line', 'body', 'why', 'reason'], start: 0 },
  { sql: 'SELECT item_id AS owner, id AS key, note FROM outbox WHERE id > ? ORDER BY id LIMIT ?',
    fields: ['note'], start: 0 },
]);

function addHits(hits: Set<string>, owners: readonly string[], indexes: readonly number[]): void {
  for (const index of indexes) {
    const owner = owners[index];
    if (owner !== undefined) hits.add(owner);
  }
}

function scanTable(tx: ReadTx, table: Table, worker: RegexWorker, deadline: StoreDeadline, hits: Set<string>): ShellResult<void> {
  let after: string | number = table.start;
  for (let page = 0; page < MAX_PAGES_PER_TABLE; page += 1) {
    const found = tx.all(table.sql, after, PAGE_ROWS);
    const owners: string[] = [];
    const texts: string[] = [];
    for (const row of found) {
      const owner = text(row, 'owner');
      if (owner === undefined) return damaged();
      for (const field of table.fields) {
        const value = text(row, field);
        if (value === undefined) return damaged();
        owners.push(owner);
        texts.push(value);
      }
    }
    if (texts.length > 0) {
      const matched = worker.test(texts, deadline.remainingMs());
      if (!matched.ok) return matched;
      addHits(hits, owners, matched.value);
    }
    const key = found.at(-1)?.key;
    if (found.length < PAGE_ROWS) return ok(undefined);
    if (typeof key !== 'string' && typeof key !== 'number') return damaged();
    after = key;
  }
  // More rows than the page bound allows: the rest was not scanned.
  return curationErr('CURATION_LIMIT');
}

function scanStages(stages: StagePort, p: ProjectRef, worker: RegexWorker, deadline: StoreDeadline, hits: Set<string>): ShellResult<void> {
  const read = stages.readText(p);
  if (!read.ok) return read;
  if (read.value.length > MAX_STAGE_TEXTS) return curationErr('CURATION_LIMIT');
  for (let from = 0; from < read.value.length; from += STAGE_BATCH) {
    const batch = read.value.slice(from, from + STAGE_BATCH);
    const owners: string[] = [];
    for (const { itemId } of batch) {
      const parsed = parseItemId(itemId);
      if (!parsed.ok) return parsed;
      owners.push(parsed.value);
    }
    const matched = worker.test(batch.map(entry => entry.text), deadline.remainingMs());
    if (!matched.ok) return matched;
    addHits(hits, owners, matched.value);
  }
  return ok(undefined);
}

function outcome(hits: ReadonlySet<string>, complete: boolean): Result<MatchResult> {
  return ok({ hits: [...hits].sort().map(itemId => ({ itemId })), complete });
}

/**
 * A project with no database can still hold stage text and a leftover `-journal` file. The stage scan runs.
 * The scan is complete only when it reads all stage text and no `-journal` file is left. A stage text that
 * matches is a hit, as on the path with a database, and does not change `complete`.
 */
function matchWithoutStore(
  p: ProjectRef, request: MatchRequest, deadline: StoreDeadline, deps: MatchDeps,
): Result<MatchResult> {
  const hits = new Set<string>();
  const journal = hasLeftoverJournal(p, { deadline, archive: deps.archive });
  const worker = startWorker(deps.workerUrl ?? DEFAULT_WORKER, request);
  if (!worker.ok) return outcome(hits, false);
  try {
    const staged = scanStages(deps.stages, p, worker.value, deadline, hits);
    return outcome(hits, staged.ok && journal.ok && !journal.value);
  } finally {
    worker.value.close();
  }
}

/**
 * Match a regex against the text of items, history versions, graveyard entries, outbox notes and guarded
 * stage files, under one deadline, and return item ids only. The regex runs in a bounded worker thread that is
 * terminated at the deadline. A bad regex, a bad deadline, a guard or store refusal, a worker error and an
 * expired deadline all return `complete: false` with the hits found so far: the caller reports not clean.
 * A project without a database still has its stage text scanned and its `-journal` file checked: the scan is
 * complete only when it read all stage text and no `-journal` file is left. Matching stage text is a hit.
 * The scan reads the database in one read transaction, whether or not the identity is enabled, and never
 * reads or changes a published skill.
 */
export function matchCopies(p: ProjectRef, regex: unknown, deadlineMs: unknown, deps: MatchDeps): Result<MatchResult> {
  const request = parseMatchRequest(regex, deadlineMs);
  if (!request.ok) return outcome(new Set(), false);
  const deadline = deadlineIn(request.value.budgetMs);
  const opened = openStoreReadOnly(p, { deadline, archive: deps.archive });
  if (!opened.ok) {
    return opened.error.code === 'NOT_FOUND' ? matchWithoutStore(p, request.value, deadline, deps) : outcome(new Set(), false);
  }
  const store = opened.value;
  const hits = new Set<string>();
  try {
    const worker = startWorker(deps.workerUrl ?? DEFAULT_WORKER, request.value);
    if (!worker.ok) return outcome(hits, false);
    try {
      const tables = withTx(store, { mode: 'read', deadline }, tx => {
        for (const table of TABLES) {
          const scanned = scanTable(tx, table, worker.value, deadline, hits);
          if (!scanned.ok) return scanned;
        }
        return ok(undefined);
      });
      const staged = tables.ok ? scanStages(deps.stages, p, worker.value, deadline, hits) : tables;
      return outcome(hits, staged.ok);
    } finally {
      worker.value.close();
    }
  } finally {
    closeStore(store);
  }
}
