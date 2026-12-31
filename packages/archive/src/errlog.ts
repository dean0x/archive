import { join } from 'node:path';
import { ERROR_CODES, NAMES, err, ok, parseJson, parseSessionId } from '@internal/contract';
import type { ErrorCode, ProjectRef, Result, SessionId } from '@internal/contract';
import { atomicWrite, readPrivate } from './fsx.js';
import { checkWriterFiles, guardPath, storePath } from './guards.js';
import { recheckProject } from './project.js';

export const ERROR_LOG_CAP = 64 * 1024;
const CODES: ReadonlySet<unknown> = new Set(ERROR_CODES);

export interface ErrorLogEntry {
  readonly code: ErrorCode;
  readonly sessionId: SessionId | undefined;
  readonly seq: number | undefined;
}

/** The lines of the log, oldest first. */
export type ErrorLogEntries = 'unreadable' | readonly ErrorLogEntry[];

export type ErrorLogReport = 'unreadable' | {
  readonly lines: number;
  readonly last: { readonly code: ErrorCode; readonly sessionId: SessionId | null } | null;
};

const knownCode = (code: unknown): code is ErrorCode => CODES.has(code);
const encode = (entry: ErrorLogEntry): Buffer => Buffer.from(`${JSON.stringify(entry)}\n`);

function parseEntry(input: unknown): Result<ErrorLogEntry> {
  try {
    if (typeof input !== 'object' || input === null || !('code' in input)) return err('BAD_INPUT');
    const { code } = input;
    if (!knownCode(code)) return err('BAD_INPUT');
    const id = 'sessionId' in input ? input.sessionId : undefined;
    const seq = 'seq' in input ? input.seq : undefined;
    const session = id === undefined ? ok(undefined) : parseSessionId(id);
    if (!session.ok || (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0))) {
      return err('BAD_INPUT');
    }
    return ok({ code, sessionId: session.value, seq });
  } catch {
    return err('BAD_INPUT');
  }
}

/** Accept only complete lines in the same format the writer emits. */
function knownLines(bytes: Buffer): ErrorLogEntries {
  const entries: ErrorLogEntry[] = [];
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0x0a, start);
    if (end < 0) return 'unreadable';
    const parsed = parseJson(bytes.toString('utf8', start, end));
    if (!parsed.ok) return 'unreadable';
    const entry = parseEntry(parsed.value);
    if (!entry.ok || !encode(entry.value).equals(bytes.subarray(start, end + 1))) return 'unreadable';
    entries.push(entry.value);
    start = end + 1;
  }
  return entries;
}

/** Read without repair. An absent log holds zero lines. */
export function readErrorEntries(p: ProjectRef): ErrorLogEntries {
  const relative = join(NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);
  if (!recheckProject(p).ok || !guardPath(p, relative, 'read').ok) return 'unreadable';
  const bytes = readPrivate(storePath(p, relative), ERROR_LOG_CAP);
  if (bytes.ok) return knownLines(bytes.value);
  return bytes.error.code === 'NOT_FOUND' ? [] : 'unreadable';
}

/** The count of the lines and the last one. A caller that already read the lines gives them, so the log is read once. */
export function readErrorLog(p: ProjectRef, entries: ErrorLogEntries = readErrorEntries(p)): ErrorLogReport {
  if (entries === 'unreadable') return entries;
  const last = entries.at(-1);
  return { lines: entries.length, last: last === undefined ? null : { code: last.code, sessionId: last.sessionId ?? null } };
}

export function logError(p: ProjectRef, input: unknown): Result<void> {
  return log(p, input, NAMES.archiveDir, true);
}

export function logHookError(p: ProjectRef, input: unknown, name: typeof NAMES.archiveDir | typeof NAMES.curationDir): Result<void> {
  return log(p, input, name, false);
}

function log(p: ProjectRef, input: unknown, name: string, sync: boolean): Result<void> {
  if (name !== NAMES.archiveDir && name !== NAMES.curationDir) return err('BAD_INPUT');
  const entry = parseEntry(input);
  if (!entry.ok) return entry;
  const line = encode(entry.value);
  const project = recheckProject(p);
  if (!project.ok) return project;
  const writers = checkWriterFiles(p);
  if (!writers.ok) return writers;
  const relative = join(NAMES.dataDir, name, NAMES.errorLog);
  const guarded = guardPath(p, relative, 'write');
  if (!guarded.ok) return guarded;
  const path = storePath(p, relative);
  const prior = readPrivate(path, ERROR_LOG_CAP);
  if (!prior.ok) {
    if (prior.error.code === 'INPUT_TOO_LARGE') return ok(undefined);
    return prior.error.code === 'NOT_FOUND' ? atomicWrite(path, line, undefined, sync) : prior;
  }
  const excess = prior.value.length + line.length - ERROR_LOG_CAP;
  if (knownLines(prior.value) === 'unreadable') return excess > 0 ? ok(undefined) : err('IO_ERROR');
  const start = excess > 0 ? prior.value.indexOf(0x0a, excess - 1) + 1 : 0;
  return atomicWrite(path, Buffer.concat([prior.value.subarray(start), line]), undefined, sync);
}
