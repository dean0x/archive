import { join } from 'node:path';
import { NAMES, err, ok, parseHeader, parseSessionId } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader, SessionId } from '@internal/contract';
import { listPrivateDir } from '../fsx.js';
import { guardPath } from '../guards.js';
import { readJsonRecord } from './jsonl.js';
import { SESSIONS_PATH, pathsForHeader, sessionMonthPath, sessionPaths, sessionYearPath } from './paths.js';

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

function collectHeaders(p: ProjectRef, target?: SessionId): Result<readonly SessionHeader[]> {
  let remaining = MAX_SCAN_ENTRIES;
  function children(relPath: string): Result<readonly string[]> {
    const guard = guardPath(p, relPath, 'read');
    if (!guard.ok) return guard;
    const entries = listPrivateDir(join(p.root, relPath), remaining);
    if (!entries.ok) return entries.error.code === 'NOT_FOUND' ? ok([]) : entries;
    remaining -= entries.value.length;
    return entries;
  }

  const headers: SessionHeader[] = [];
  const ids = new Set<SessionId>();
  const cursors = new Set<number>();
  const scan = visitMonths(children, (year, month, file) => {
    if (!file.endsWith(NAMES.jsonSuffix)) return ok(undefined);
    const id = parseSessionId(file.slice(0, -NAMES.jsonSuffix.length));
    if (!id.ok || (target !== undefined && target !== id.value)) return ok(undefined);
    const header = readHeader(p, id.value, year, month);
    if (!header.ok) return header.error.code === 'NOT_FOUND' ? ok(undefined) : header;
    const { capture_seq } = header.value;
    if (ids.has(id.value) || (capture_seq > 0 && cursors.has(capture_seq))) return err('IO_ERROR');
    ids.add(id.value);
    if (capture_seq > 0) cursors.add(capture_seq);
    if (target !== undefined || capture_seq > 0) headers.push(header.value);
    return ok(undefined);
  });
  return scan.ok ? ok(headers) : scan;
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
