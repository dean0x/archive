import { storePath } from '@internal/archive';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { CURATION_ERROR_CODES } from '../core/errors.js';
import { appendWithin, createEmptyFile, inspectLeaf, renameLeaf, withUmask } from './fsguard.js';
import { archive } from './ports.js';
import type { ArchivePort } from './ports.js';

export const ERROR_LOG_CAP = 256 * 1024;

const PRIVATE_UMASK = 0o077;
const MAX_LENGTH = 0x7fffffff;
const DIR = join(NAMES.dataDir, NAMES.curationDir);
const LOG = join(DIR, NAMES.errorLog);
const ROTATED = join(DIR, `${NAMES.errorLog}.1`);
const CODES: ReadonlySet<unknown> = new Set<unknown>([...ERROR_CODES, ...CURATION_ERROR_CODES]);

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

function guardedLeaf(p: ProjectRef, guard: ErrorLogArchive, relative: string): Result<BigIntStats | undefined> {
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
  return withUmask(PRIVATE_UMASK, () => {
    const dirGuard = guard.guardPath(p, DIR, 'write');
    if (!dirGuard.ok) return dirGuard;
    const dir = inspectLeaf(storePath(p, DIR), 'directory');
    if (!dir.ok) return dir;
    if (dir.value === undefined) return err('NOT_FOUND');
    const log = guardedLeaf(p, guard, LOG);
    if (!log.ok) return log;
    const rotated = guardedLeaf(p, guard, ROTATED);
    if (!rotated.ok) return rotated;

    const scan = guard.scanSecrets(encoded.value.toString('utf8'));
    if (!scan.ok || scan.value.hits.length > 0) return ok(undefined);

    const line = Buffer.concat([encoded.value, Buffer.from('\n')]);
    const path = storePath(p, LOG);
    if (log.value === undefined) return startLog(path, line);
    const written = append(path, log.value, line);
    if (!written.ok) return written;
    if (written.value === 'appended') return ok(undefined);
    const moved = renameLeaf(path, log.value, storePath(p, ROTATED));
    return moved.ok ? startLog(path, line) : moved;
  });
}
