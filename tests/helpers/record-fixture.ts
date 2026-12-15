import { dirname, join } from 'node:path';
import { err, parseEvent, parseHeader, parseState, parseTombstone } from '@internal/contract';
import type { ArchiveState, ProjectRef, Result, SessionHeader } from '@internal/contract';
import { appendPrivate, atomicWrite, makePrivateDir } from '../../packages/archive/src/fsx.js';
import { guardPath } from '../../packages/archive/src/guards.js';
import { SESSIONS_PATH, STATE_PATH, TOMBSTONES_PATH, pathsForHeader } from '../../packages/archive/src/store/paths.js';

export function fixtureState(overrides: Partial<ArchiveState> = {}): ArchiveState {
  return {
    published: 0, index_gen: 1, gen_record: 0, gen_feedback: 0, strings_redaction_floor: 0,
    hmac_key: 'a'.repeat(64), last_expiry_at: null, backfill: {}, overflow: null, ...overrides,
  };
}

export function sessionFixture(p: ProjectRef, session_id: string, capture_seq: number, event_count = 0) {
  const at = '2026-12-14T00:00:00Z';
  return {
    v: 1, type: 'session', session_id, project_id: p.projectId, cwd_rel: '.', git_branch: null,
    head_start: null, head_end: null, started_at: at, ended_at: null, last_event_at: at,
    title: '', event_count, capture_seq, cc_version: null,
    redaction: { rules: 'fixture', version: 1 }, redaction_floor: 1, status: 'open', forked_from: null,
  };
}

function fixtureHeader(p: ProjectRef, input: unknown): Result<SessionHeader> {
  const header = parseHeader(input);
  if (!header.ok) return header;
  return header.value.project_id === p.projectId ? header : err('BAD_INPUT');
}

function persist(
  p: ProjectRef, relPath: string, record: object, write: (path: string, bytes: string) => Result<void>,
): Result<void> {
  const guard = guardPath(p, relPath, 'write');
  if (!guard.ok) return guard;
  try {
    return write(join(p.root, relPath), `${JSON.stringify(record)}\n`);
  } catch {
    return err('IO_ERROR');
  }
}

/** The fixture can write initial and published headers in separate steps. */
export function writeFixtureHeader(p: ProjectRef, input: unknown): Result<void> {
  const header = fixtureHeader(p, input);
  if (!header.ok) return header;
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return paths;
  const { dir } = paths.value;
  for (const relPath of [SESSIONS_PATH, dirname(dir), dir]) {
    const guard = guardPath(p, relPath, 'write');
    if (!guard.ok) return guard;
    const created = makePrivateDir(join(p.root, relPath));
    if (!created.ok) return created;
  }
  return persist(p, paths.value.header, header.value, atomicWrite);
}

export function writeFixtureState(p: ProjectRef, input: unknown): Result<void> {
  const state = parseState(input);
  return state.ok ? persist(p, STATE_PATH, state.value, atomicWrite) : state;
}

/** Append to a complete fixture log. This helper does not repair a tail. */
export function appendFixtureEvent(p: ProjectRef, header: unknown, input: unknown): Result<void> {
  const event = parseEvent(input);
  if (!event.ok) return event;
  const session = fixtureHeader(p, header);
  if (!session.ok) return session;
  const paths = pathsForHeader(session.value);
  return paths.ok ? persist(p, paths.value.events, event.value, appendPrivate) : paths;
}

/** Append to a complete fixture log. This helper does not repair a tail. */
export function appendFixtureTombstone(p: ProjectRef, input: unknown): Result<void> {
  const tombstone = parseTombstone(input);
  return tombstone.ok ? persist(p, TOMBSTONES_PATH, tombstone.value, appendPrivate) : tombstone;
}
