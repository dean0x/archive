import { storePath } from '@internal/archive';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok, parseJson, parseSessionId } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result } from '@internal/contract';
import { isTokenCount } from '../core/envelope.js';
import type { TokenUsage } from '../core/envelope.js';
import { CURATION_ERROR_CODES } from '../core/errors.js';
import type { CurationErrorCode } from '../core/errors.js';
import { appendWithin, createEmptyFile, inspectLeaf, renameLeaf, withUmask } from './fsguard.js';
import { readGuarded } from './guarded-file.js';
import type { FileGuard } from './guarded-file.js';
import { archive } from './ports.js';
import type { ArchivePort } from './ports.js';

export const ERROR_LOG_CAP = 256 * 1024;

const PRIVATE_UMASK = 0o077;
const MAX_LENGTH = 0x7fffffff;
const DIR = join(NAMES.dataDir, NAMES.curationDir);
const CODES: ReadonlySet<unknown> = new Set<unknown>([...ERROR_CODES, ...CURATION_ERROR_CODES]);
const ROTATED_CALL_LOG = `${NAMES.curatorCallLog}.1`;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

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
  if (!CODES.has(code)) return err('BAD_INPUT');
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
  return appendWithin(path, existing, line, ERROR_LOG_CAP);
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

export type CallCode = 'ok' | ErrorCode | CurationErrorCode;

interface CallLine extends TokenUsage {
  readonly at: string;
  readonly code: CallCode;
}

function isCallCode(value: unknown): value is CallCode {
  return value === 'ok' || CODES.has(value);
}

function isCallTime(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function callLine(value: unknown): CallLine | undefined {
  if (typeof value !== 'object' || value === null || Object.keys(value).length !== 4) return undefined;
  const { at, inputTokens, outputTokens, code } = value as Record<string, unknown>;
  if (!isCallTime(at) || !isCallCode(code)) return undefined;
  if ((inputTokens !== null && !isTokenCount(inputTokens)) || (outputTokens !== null && !isTokenCount(outputTokens))) return undefined;
  return { at, inputTokens, outputTokens, code };
}

/** Write one line of fixed fields. None can contain model text. */
export function logCuratorCall(p: ProjectRef, line: CallLine, guard: FileGuard): Result<void> {
  const record = callLine(line);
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
  readonly days: readonly CallDay[];
}

/** Read only complete, validated lines from the two bounded private files. */
export function readCuratorCalls(p: ProjectRef, guard: FileGuard): Result<CallSummary> {
  const days = new Map<string, CallDay>();
  let latest: CallLine | undefined;
  for (const name of [ROTATED_CALL_LOG, NAMES.curatorCallLog]) {
    const read = readGuarded(p, name, ERROR_LOG_CAP, guard);
    if (!read.ok) return read;
    if (read.value === undefined) continue;
    const lines = read.value.bytes.toString('utf8').split('\n');
    for (const line of lines.slice(0, -1)) {
      const parsed = parseJson(line);
      const record = parsed.ok ? callLine(parsed.value) : undefined;
      if (record === undefined) continue;
      if (latest === undefined || latest.at <= record.at) latest = record;
      const day = record.at.slice(0, 10);
      const total = days.get(day);
      days.set(day, {
        day, calls: (total?.calls ?? 0) + 1,
        inputTokens: (total?.inputTokens ?? 0) + (record.inputTokens ?? 0),
        outputTokens: (total?.outputTokens ?? 0) + (record.outputTokens ?? 0),
        unknownInput: (total?.unknownInput ?? 0) + Number(record.inputTokens === null),
        unknownOutput: (total?.unknownOutput ?? 0) + Number(record.outputTokens === null),
      });
    }
  }
  return ok({ curator: latest?.code ?? 'ok', days: [...days.keys()].sort().flatMap(day => days.get(day) ?? []) });
}
