import { mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState } from '../../../tests/helpers/record-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, listSessionFiles, scanAllHeaders, scanHeaders, writeHeader } from '../src/store/headers.js';
import { readTail } from '../src/store/jsonl.js';
import { sessionPaths } from '../src/store/paths.js';
import { readSource, writeSource } from '../src/store/sources.js';
import { publishCapture, raiseRecordGeneration, readState, readStateOrNew } from '../src/store/state.js';

const ID = 'f7347f14-76b7-40cb-91da-193301d6afe9';
const OTHER_SESSION = '0b7c2f1e-1d2a-4c3b-9e8f-5a6b7c8d9e0f';
const START = '2026-01-31T23:59:59.999Z';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

function event(seq: number, text = 'fixture'): ArchiveEvent {
  return {
    seq, ts: START, text, kind: 'user', agent: 'main', tool: null, tool_use_id: null,
    head: null, truncated: false, redactions: 0, source_uid: `${ID}:${seq - 1}`,
  };
}

function eventsPath(): string {
  return unwrap(sessionPaths(ID, 2026, 1)).events;
}

function placeEvents(lines: readonly string[], tail = ''): void {
  const paths = unwrap(sessionPaths(ID, 2026, 1));
  mkdirSync(join(p.root, paths.dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(p.root, paths.events), `${lines.map(line => `${line}\n`).join('')}${tail}`, { mode: 0o600 });
}

const lineOf = (seq: number, text?: string) => JSON.stringify(event(seq, text));

it('reads an empty tail for a missing or empty events file', () => {
  expect(readTail(p, eventsPath(), 0)).toEqual(ok({ lastSeq: 0, events: [] }));
  placeEvents([]);
  expect(readTail(p, eventsPath(), 0)).toEqual(ok({ lastSeq: 0, events: [] }));
});

it('reads the newest complete lines above the stop seq and ignores a partial last line', () => {
  placeEvents([1, 2, 3, 4].map(seq => lineOf(seq)), '{"seq":5');
  const tail = unwrap(readTail(p, eventsPath(), 2));
  expect(tail.lastSeq).toBe(4);
  expect(tail.events.map(e => e.seq)).toEqual([3, 4]);
  expect(unwrap(readTail(p, eventsPath(), 4))).toEqual({ lastSeq: 4, events: [] });
});

it('widens the read window for lines longer than one block', () => {
  const text = 'y'.repeat(7_000);
  placeEvents(Array.from({ length: 40 }, (_, i) => lineOf(i + 1, text)));
  const tail = unwrap(readTail(p, eventsPath(), 0));
  expect(tail.events).toHaveLength(40);
  expect(tail.events.map(e => e.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
});

it.each([
  ['a seq gap', [lineOf(1), lineOf(3)]],
  ['a line that is not an event', [lineOf(1), '{"seq":2}']],
  ['an empty line', [lineOf(1), '', lineOf(3)]],
])('fails closed on %s in the tail', (_name, lines) => {
  placeEvents(lines);
  expect(readTail(p, eventsPath(), 0)).toEqual(err('IO_ERROR'));
});

it('refuses a link in place of the events file', () => {
  placeEvents([lineOf(1)]);
  const target = join(p.root, eventsPath());
  rmSync(target);
  symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), target);
  expect(readTail(p, eventsPath(), 0)).toEqual(err('UNTRUSTED_FILE'));
});

it('writes a header with private modes and finds it again, initial headers included', () => {
  const initial = sessionFixture(p, ID, 0);
  unwrap(writeHeader(p, initial as never));
  const dir = join(p.root, unwrap(sessionPaths(ID, 2026, 12)).dir);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, `${ID}${NAMES.jsonSuffix}`)).mode & 0o777).toBe(0o600);
  expect(unwrap(findHeader(p, ID)).capture_seq).toBe(0);
  expect(unwrap(scanHeaders(p))).toEqual([]);
  expect(unwrap(scanAllHeaders(p)).map(h => h.session_id)).toEqual([ID]);
});

it('refuses a header of another project or with a bad field before it writes', () => {
  expect(writeHeader(p, { ...sessionFixture(p, ID, 0), project_id: OTHER_ID } as never)).toEqual(err('BAD_INPUT'));
  expect(writeHeader(p, { ...sessionFixture(p, ID, 0), capture_seq: -1 } as never)).toEqual(err('BAD_INPUT'));
  expect(writeHeader(p, { ...sessionFixture(p, ID, 0), cwd_rel: 'x'.repeat(70_000) } as never)).toEqual(err('INPUT_TOO_LARGE'));
  expect(listSessionFiles(p)).toEqual(ok([]));
});

it('lists every file name of the month folders, headers or not', () => {
  unwrap(writeFixtureHeader(p, sessionFixture(p, ID, 1, 1)));
  const dir = join(p.root, unwrap(sessionPaths(ID, 2026, 12)).dir);
  writeFileSync(join(dir, `${OTHER_SESSION}${NAMES.jsonlSuffix}`), '', { mode: 0o600 });
  const names = unwrap(listSessionFiles(p));
  expect(names.map(f => [f.year, f.month, f.name]).sort()).toEqual([
    [2026, 12, `${OTHER_SESSION}${NAMES.jsonlSuffix}`], [2026, 12, `${ID}${NAMES.jsonSuffix}`],
  ]);
});

const source: SourceOffsets = {
  files: {
    main: {
      offset: 10, size: 20, mtime_ms: 1, fingerprint: 'a'.repeat(64), head_fingerprint: 'b'.repeat(64),
      tail_fingerprint: 'c'.repeat(64), last_seq: 3, open_tool_pairs: { toolu_1: true },
    },
  },
  unknown_entries: 1, oversize_entries: 0,
};

it('writes and reads the source offsets of a session, absent until written', () => {
  unwrap(writeFixtureHeader(p, sessionFixture(p, ID, 1, 1)));
  const paths = unwrap(sessionPaths(ID, 2026, 12));
  expect(readSource(p, paths)).toEqual(ok(undefined));
  unwrap(writeSource(p, paths, source));
  expect(readSource(p, paths)).toEqual(ok(source));
  expect(statSync(join(p.root, paths.source)).mode & 0o777).toBe(0o600);
  expect(writeSource(p, paths, { ...source, unknown_entries: -1 })).toEqual(err('BAD_INPUT'));
});

it('makes a new state with a random key and does not store it by itself', () => {
  const first = unwrap(readStateOrNew(p));
  const second = unwrap(readStateOrNew(p));
  expect(first.stored).toBe(false);
  expect(first.state.hmac_key).toMatch(/^[0-9a-f]{64}$/u);
  expect(first.state.hmac_key).not.toBe(second.state.hmac_key);
  expect(readState(p)).toEqual(err('NOT_FOUND'));
});

it('raises the record generation by one and creates the state when it is absent', () => {
  unwrap(raiseRecordGeneration(p));
  const created = unwrap(readState(p));
  expect([created.gen_record, created.published]).toEqual([1, 0]);
  unwrap(raiseRecordGeneration(p));
  expect(unwrap(readState(p))).toEqual({ ...created, gen_record: 2 });
});

it('raises the record generation by the count, above published too, and gives the new value', () => {
  unwrap(writeFixtureState(p, fixtureState({ published: 7, gen_record: 3 })));
  expect(raiseRecordGeneration(p, 2)).toEqual(ok(9));
  expect(raiseRecordGeneration(p)).toEqual(ok(10));
  expect(unwrap(readState(p))).toEqual(fixtureState({ published: 7, gen_record: 10 }));
});

it('refuses a count of raises that is not a whole number of at least 1', () => {
  for (const count of [0, -1, 1.5, Number.NaN]) expect(raiseRecordGeneration(p, count)).toEqual(err('BAD_INPUT'));
  expect(readState(p)).toEqual(err('NOT_FOUND'));
});

it('never lowers published and keeps the other fields', () => {
  unwrap(writeFixtureState(p, fixtureState({ published: 7, gen_record: 3 })));
  unwrap(publishCapture(p, 5));
  expect(unwrap(readState(p))).toEqual(fixtureState({ published: 7, gen_record: 3 }));
  unwrap(publishCapture(p, 8));
  expect(unwrap(readState(p))).toEqual(fixtureState({ published: 8, gen_record: 3 }));
});
