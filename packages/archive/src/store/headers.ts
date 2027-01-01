import { dirname } from 'node:path';
import { NAMES, err, ok, parseHeader, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { atomicWrite, listPrivateDir, makePrivateDir } from '../fsx.js';
import type { FileSync, ReplaceFile } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { readJsonRecord } from './jsonl.js';
import { SESSIONS_PATH, pathsForHeader, sessionMonthPath, sessionPaths, sessionYearPath } from './paths.js';
import type { SessionPaths } from './paths.js';

const MAX_SCAN_ENTRIES = 100_000;
const MAX_HEADER_BYTES = 64 * 1024;
const YEAR = /^[0-9]{4}$/;
const MONTH = /^(0[1-9]|1[0-2])$/;

function readHeader(p: ProjectRef, id: SessionId, year: number, month: number): Result<SessionHeader> {
  const paths = sessionPaths(id, year, month);
  if (!paths.ok) return paths;
  const header = readJsonRecord(p, paths.value.header, MAX_HEADER_BYTES, parseHeader);
  if (!header.ok) return header;
  const expected = pathsForHeader(header.value);
  return expected.ok && expected.value.header === paths.value.header && header.value.project_id === p.projectId
    ? header : err('UNTRUSTED_FILE');
}

/** The header of a session whose start time the caller holds, read from its one file. No folder is listed. */
export function readStartedHeader(p: ProjectRef, id: SessionId, startedAt: string): Result<SessionHeader> {
  return readHeader(p, id, Number(startedAt.slice(0, 4)), Number(startedAt.slice(5, 7)));
}

type Children = (dir: string) => Result<readonly string[]>;

function visitMonths(children: Children, visit: (year: number, month: number, file: string) => Result<void>): Result<void> {
  const years = children(SESSIONS_PATH);
  if (!years.ok) return years;
  for (const year of years.value) {
    if (!YEAR.test(year)) continue;
    const yearPath = sessionYearPath(Number(year));
    if (!yearPath.ok) return yearPath;
    const months = children(yearPath.value);
    if (!months.ok) return months;
    for (const month of months.value) {
      if (!MONTH.test(month)) continue;
      const monthPath = sessionMonthPath(Number(year), Number(month));
      if (!monthPath.ok) return monthPath;
      const files = children(monthPath.value);
      if (!files.ok) return files;
      for (const file of files.value) {
        const result = visit(Number(year), Number(month), file);
        if (!result.ok) return result;
      }
    }
  }
  return ok(undefined);
}

/** One scan shares one budget of entries, so a large archive fails closed. */
function childLister(p: ProjectRef): Children {
  let remaining = MAX_SCAN_ENTRIES;
  return relPath => {
    const guard = guardPath(p, relPath, 'read');
    if (!guard.ok) return guard;
    const entries = listPrivateDir(storePath(p, relPath), remaining);
    if (!entries.ok) return entries.error.code === 'NOT_FOUND' ? ok([]) : entries;
    remaining -= entries.value.length;
    return entries;
  };
}

function collectHeaders(p: ProjectRef, target?: SessionId, initial = target !== undefined): Result<readonly SessionHeader[]> {
  const children = childLister(p);
  const headers: SessionHeader[] = [];
  const ids = new Set<SessionId>();
  // Two sessions can hold one `capture_seq`, as an earlier version could leave them. The repair moves one of them.
  const scan = visitMonths(children, (year, month, file) => {
    if (!file.endsWith(NAMES.jsonSuffix)) return ok(undefined);
    const id = parseSessionId(file.slice(0, -NAMES.jsonSuffix.length));
    if (!id.ok || (target !== undefined && target !== id.value)) return ok(undefined);
    const header = readHeader(p, id.value, year, month);
    if (!header.ok) return header.error.code === 'NOT_FOUND' ? ok(undefined) : header;
    if (ids.has(id.value)) return err('IO_ERROR');
    ids.add(id.value);
    if (initial || header.value.capture_seq > 0) headers.push(header.value);
    return ok(undefined);
  });
  return scan.ok ? ok(headers) : scan;
}

/** The numbers that two or more of these headers hold, as a version that did not reserve the numbers could leave. */
export function sharedNumbers(headers: readonly SessionHeader[]): ReadonlySet<number> {
  const held = new Set<number>();
  const shared = new Set<number>();
  for (const { capture_seq } of headers) (held.has(capture_seq) ? shared : held).add(capture_seq);
  return shared;
}

/** Return non-initial headers in filesystem order. Callers apply the published cursor. */
export function scanHeaders(p: ProjectRef): Result<readonly SessionHeader[]> {
  return collectHeaders(p);
}

/** Find a header by id, including an initial header. */
export function findHeader(p: ProjectRef, id: unknown): Result<SessionHeader> {
  const parsed = parseSessionId(id);
  if (!parsed.ok) return parsed;
  const headers = collectHeaders(p, parsed.value);
  if (!headers.ok) return headers;
  const header = headers.value[0];
  return header === undefined ? err('NOT_FOUND') : ok(header);
}

/**
 * Return every header, initial headers included. A writer under the main lock uses this, and so does a forget, which
 * must also see a session in its first write.
 */
export function scanAllHeaders(p: ProjectRef): Result<readonly SessionHeader[]> {
  return collectHeaders(p, undefined, true);
}

export interface SessionFile {
  readonly year: number;
  readonly month: number;
  readonly name: string;
}

/** List the names in the month folders. The names are not checked: a caller parses them before it uses one. */
export function listSessionFiles(p: ProjectRef): Result<readonly SessionFile[]> {
  const files: SessionFile[] = [];
  const scan = visitMonths(childLister(p), (year, month, name) => {
    files.push({ year, month, name });
    return ok(undefined);
  });
  return scan.ok ? ok(files) : scan;
}

function ensureSessionDir(p: ProjectRef, paths: SessionPaths): Result<void> {
  const year = dirname(paths.dir);
  for (const relPath of [SESSIONS_PATH, year, paths.dir]) {
    const guard = guardPath(p, relPath, 'write');
    if (!guard.ok) return guard;
    const made = makePrivateDir(storePath(p, relPath));
    if (!made.ok) return made;
  }
  return ok(undefined);
}

/** Replace a header by a temp file and a rename, under the main lock. The month folder is made when it is absent. */
export function writeHeader(
  p: ProjectRef, input: SessionHeader, sync: FileSync = 'flush', replace: ReplaceFile = atomicWrite,
): Result<void> {
  const header = parseHeader(input);
  if (!header.ok) return header;
  if (header.value.project_id !== p.projectId) return err('BAD_INPUT');
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  const bytes = `${JSON.stringify(header.value)}\n`;
  if (Buffer.byteLength(bytes) > MAX_HEADER_BYTES) return err('INPUT_TOO_LARGE');
  const dir = ensureSessionDir(p, paths.value);
  if (!dir.ok) return dir;
  const guard = guardPath(p, paths.value.header, 'write');
  if (!guard.ok) return guard;
  return replace(storePath(p, paths.value.header), bytes, undefined, sync === 'flush' ? true : sync);
}
