import { storePath } from '@internal/archive';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { ERROR_LOG_CAP, LOG_CODES, callLine, commitLine, describeAnswer, scanCalls } from './call-history.js';
import type { CallCode, CallLine } from './call-history.js';
import { appendWithin, createEmptyFile, inspectLeaf, renameLeaf, withUmask } from './fsguard.js';
import type { FileGuard } from './guarded-file.js';
import { archive } from './ports.js';
import type { ArchivePort } from './ports.js';

export { ERROR_LOG_CAP };

const PRIVATE_UMASK = 0o077;
const MAX_LENGTH = 0x7fffffff;
const DIR = join(NAMES.dataDir, NAMES.curationDir);

/** The names of the fields a refusal can point at. A name is never a value. */
export const SAFE_FIELDS = Object.freeze([
  'title', 'line', 'body', 'why', 'reason', 'itemId', 'citations', 'deltas', 'stdout', 'schema',
] as const);
const FIELDS: ReadonlySet<unknown> = new Set<unknown>(SAFE_FIELDS);

export type ErrorLogArchive = Pick<ArchivePort, 'guardPath' | 'scanSecrets'>;
export interface ErrorLogOptions {
  readonly archive?: ErrorLogArchive;
}

function count(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/** Build the one allowed line shape from named fields. Any other key of the input is dropped. */
function encode(input: unknown): Result<Buffer> {
  if (typeof input !== 'object' || input === null) return err('BAD_INPUT');
  const { code, field, length, sessionId, seq } = input as Record<string, unknown>;
  if (!LOG_CODES.has(code)) return err('BAD_INPUT');
  if (field !== undefined && !FIELDS.has(field)) return err('BAD_INPUT');
  if (length !== undefined && !count(length, MAX_LENGTH)) return err('BAD_INPUT');
  if (seq !== undefined && !count(seq, Number.MAX_SAFE_INTEGER)) return err('BAD_INPUT');
  const session = sessionId === undefined ? ok(undefined) : parseSessionId(sessionId);
  if (!session.ok) return err('BAD_INPUT');
  return ok(Buffer.from(JSON.stringify({ code, field, length, sessionId: session.value, seq })));
}

function guardedLeaf(p: ProjectRef, guard: FileGuard, relative: string): Result<BigIntStats | undefined> {
  const guarded = guard.guardPath(p, relative, 'write');
  return guarded.ok ? inspectLeaf(storePath(p, relative), 'file') : guarded;
}

function append(path: string, existing: BigIntStats, line: Buffer): Result<'appended' | 'full'> {
  return appendWithin(path, existing, line, ERROR_LOG_CAP, 'line');
}

function startLog(path: string, line: Buffer): Result<void> {
  const created = createEmptyFile(path);
  if (!created.ok) return created;
  const written = append(path, created.value, line);
  return written.ok ? ok(undefined) : written;
}

/**
 * Append one line of codes and safe metadata to the curation error log, and rotate at the cap.
 * The project trust and every path guard run first. A line that the secret scan flags, or that
 * the scan cannot check, is dropped. The log never holds event text, field values or stdout.
 */
export function logCurationError(p: ProjectRef, input: unknown, options: ErrorLogOptions = {}): Result<void> {
  const guard = options.archive ?? archive;
  const encoded = encode(input);
  if (!encoded.ok) return encoded;
  return appendRotating(p, guard, NAMES.errorLog, encoded.value, guard.scanSecrets);
}

function appendRotating(
  p: ProjectRef, guard: FileGuard, name: string, bytes: Buffer, scanSecrets?: ErrorLogArchive['scanSecrets'],
): Result<void> {
  const logName = join(DIR, name);
  const rotatedName = `${logName}.1`;
  return withUmask(PRIVATE_UMASK, () => {
    const dirGuard = guard.guardPath(p, DIR, 'write');
    if (!dirGuard.ok) return dirGuard;
    const dir = inspectLeaf(storePath(p, DIR), 'directory');
    if (!dir.ok) return dir;
    if (dir.value === undefined) return err('NOT_FOUND');
    const log = guardedLeaf(p, guard, logName);
    if (!log.ok) return log;
    const rotated = guardedLeaf(p, guard, rotatedName);
    if (!rotated.ok) return rotated;

    if (scanSecrets !== undefined) {
      const scan = scanSecrets(bytes.toString('utf8'));
      if (!scan.ok || scan.value.hits.length > 0) return ok(undefined);
    }

    const line = Buffer.concat([bytes, Buffer.from('\n')]);
    const path = storePath(p, logName);
    if (log.value === undefined) return startLog(path, line);
    const written = append(path, log.value, line);
    if (!written.ok) return written;
    if (written.value === 'appended') return ok(undefined);
    const moved = renameLeaf(path, log.value, storePath(p, rotatedName));
    return moved.ok ? startLog(path, line) : moved;
  });
}

/** Write one line of fixed fields and fixed check names. None can contain model text. */
export function logCuratorCall(p: ProjectRef, line: CallLine, guard: FileGuard): Result<void> {
  const record = callLine(line);
  if (record === undefined) return err('BAD_INPUT');
  return appendRotating(p, guard, NAMES.curatorCallLog, Buffer.from(JSON.stringify(record)));
}

/** Write the second line of a call: the notes that the commit left out of its answer, and its code. */
export function logCuratorCommit(
  p: ProjectRef, line: Pick<CallLine, 'at' | 'code' | 'leftOut' | 'reasons'>, guard: FileGuard,
): Result<void> {
  const record = commitLine({ ...line, step: 'commit' });
  if (record === undefined) return err('BAD_INPUT');
  return appendRotating(p, guard, NAMES.curatorCallLog, Buffer.from(JSON.stringify(record)));
}

interface CallDay {
  readonly day: string;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly unknownInput: number;
  readonly unknownOutput: number;
}

export interface CallSummary {
  readonly curator: CallCode;
  /** Why the latest answer was refused, or how many notes it left out, in plain words. Null when neither happened. */
  readonly lastAnswer: string | null;
  readonly days: readonly CallDay[];
  /** The lines of the two files that are no call and no commit. */
  readonly damagedLogLines: number;
}

/** Read the validated lines from the two bounded private files, and count the damaged ones. */
export function readCuratorCalls(p: ProjectRef, guard: FileGuard): Result<CallSummary> {
  const days = new Map<string, CallDay>();
  let damagedLogLines = 0;
  const latest = scanCalls(p, guard, record => {
    const day = record.at.slice(0, 10);
    const total = days.get(day);
    days.set(day, {
      day, calls: (total?.calls ?? 0) + 1,
      inputTokens: (total?.inputTokens ?? 0) + (record.inputTokens ?? 0),
      outputTokens: (total?.outputTokens ?? 0) + (record.outputTokens ?? 0),
      unknownInput: (total?.unknownInput ?? 0) + Number(record.inputTokens === null),
      unknownOutput: (total?.unknownOutput ?? 0) + Number(record.outputTokens === null),
    });
  }, { damaged: () => { damagedLogLines += 1; } });
  if (!latest.ok) return latest;
  const last = latest.value;
  return ok({
    curator: last?.code ?? 'ok', lastAnswer: (last === undefined ? undefined : describeAnswer(last)) ?? null,
    days: [...days.keys()].sort().flatMap(day => days.get(day) ?? []),
    damagedLogLines,
  });
}
